// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {IBurnableToken} from "./interfaces/IBurnableToken.sol";
import {IPoolManagerMinimal, PoolKey, SwapParams} from "./interfaces/IPoolManagerMinimal.sol";
import {IUnlockCallback} from "./interfaces/IUnlockCallback.sol";

/// @title BuybackBurner
/// @notice Holds the buyback's HYPE on Elysium, buys $TALON with it a little at a time and burns what it buys.
/// @dev No owner, no withdrawal and nothing to configure: HYPE that arrives here only leaves as a purchase.
///
///      Anyone can call `buy`. One call spends at most what moves the pool's price up by 1%, and the next
///      call has to wait 10 minutes. The pool charges 2% on the way in and 2% on the way out, so whoever
///      buys before the call and sells after it pays 4% to gain at most 1% (threat G1). That barrier is the
///      pool's fee, not this contract: below 0.5% a side it stops holding.
///
///      Read on Elysium at block 21,275,234, and asserted again by the fork tests:
///      - the pool pairs native HYPE (currency0) with $TALON (currency1), so buying is `zeroForOne`;
///      - the hook takes its fee out of the HYPE the swap specifies and the pool trades the rest, with no
///        fee of its own;
///      - the hook reverts a swap that stops at its price limit (`PartialFillRejected`). The limit alone
///        cannot size the purchase, so the amount is computed to end before it and the limit stays as the
///        hard stop: if the pool is thinner than it reports, the call reverts and nothing is spent;
///      - any contract can swap straight on the PoolManager, so no router is involved;
///      - anyone can add liquidity to the pool and take it back in the same transaction, paying no fee.
///        The liquidity in range is therefore not taken at its word: see `countedLiquidity`;
///      - the token's `burn` lowers the total supply.
contract BuybackBurner is IUnlockCallback {
    uint256 public constant BUY_INTERVAL = 10 minutes;

    /// @dev sqrt(1.01) with 18 decimals, rounded down. Dividing the pool's sqrt price by it gives the sqrt
    ///      price at which $TALON costs 1% more HYPE. The sqrt price is $TALON per HYPE, so it falls as
    ///      $TALON gets dearer.
    uint256 public constant SQRT_MAX_PRICE_RISE_WAD = 1_004_987_562_112_089_027;

    uint256 private constant WAD = 1e18;
    uint256 private constant Q96_BITS = 96;
    address private constant NATIVE_HYPE = address(0);

    /// @dev A 1% move in price spans 99.5 ticks, so with this spacing it crosses one tick boundary at most.
    int24 public constant MIN_TICK_SPACING = 100;

    /// @dev Uniswap v4's `StateLibrary`: `mapping(PoolId => Pool.State)` sits at slot 6 of the PoolManager.
    ///      A state opens with `slot0` (sqrt price in the lower 160 bits, then the tick in 24), has the
    ///      liquidity 3 slots on and the ticks' mapping 4 slots on. A tick's first word carries its
    ///      `liquidityNet` in the upper half.
    uint256 private constant POOLS_SLOT = 6;
    uint256 private constant LIQUIDITY_OFFSET = 3;
    uint256 private constant TICKS_OFFSET = 4;

    IPoolManagerMinimal public immutable POOL_MANAGER;
    IBurnableToken public immutable TOKEN;
    uint24 public immutable POOL_FEE;
    int24 public immutable TICK_SPACING;
    address public immutable HOOKS;
    bytes32 public immutable POOL_ID;
    bytes32 private immutable POOL_STATE_SLOT;

    /// @notice The most liquidity a purchase is sized on: the pool's own, as read before deployment.
    uint128 public immutable LIQUIDITY_CAP;

    /// @notice HYPE this contract paid for $TALON, and $TALON it bought and burned.
    /// @dev Added up from the change in this contract's own balances around each purchase, so HYPE or
    ///      $TALON sent here directly never shows up in them (threat G6).
    uint256 public totalHypeSpent;
    uint256 public totalTalonBurned;

    uint256 public lastBuyAt;

    event Bought(address indexed caller, uint256 hypeSpent, uint256 talonBurned);

    error PoolNotInitialized(bytes32 poolId);
    error TickSpacingTooNarrow(int24 tickSpacing);
    error LiquidityCapOutOfRange(uint128 liquidityCap, uint128 inRange);
    error TooSoon(uint256 nextBuyAt);
    error NothingToSpend();
    error NothingBought();
    error OnlyPoolManager();
    error UnexpectedSwapDelta(int128 hypeDelta, int128 talonDelta);

    /// @dev Nothing can be fixed after deployment, so a pool that does not exist on this manager is refused.
    ///      A wrong token, fee, tick spacing or hook gives another pool id, and that pool has no price.
    ///      `liquidityCap` is the pool's liquidity in range, read from a settled block rather than here: read
    ///      here, whoever lent depth around the deployment would set it. A cap above what the pool holds now
    ///      is a mistake and is refused. On Elysium it read 205600513195795932137885, all of it in one
    ///      position, at each of the seven blocks sampled from the launch to 21,305,920.
    constructor(
        IPoolManagerMinimal poolManager,
        IBurnableToken token,
        uint24 poolFee,
        int24 tickSpacing,
        // A v4 pool without a hook has `address(0)` here; a wrong hook fails the price check below.
        // forge-lint: disable-next-line(missing-zero-check)
        address hooks,
        uint128 liquidityCap
    ) {
        if (tickSpacing < MIN_TICK_SPACING) revert TickSpacingTooNarrow(tickSpacing);
        POOL_MANAGER = poolManager;
        TOKEN = token;
        POOL_FEE = poolFee;
        TICK_SPACING = tickSpacing;
        HOOKS = hooks;
        LIQUIDITY_CAP = liquidityCap;
        POOL_ID = keccak256(abi.encode(NATIVE_HYPE, token, poolFee, tickSpacing, hooks));
        POOL_STATE_SLOT = keccak256(abi.encode(POOL_ID, POOLS_SLOT));

        (uint160 sqrtPriceX96,, uint128 liquidity) = poolState();
        if (sqrtPriceX96 == 0) revert PoolNotInitialized(POOL_ID);
        if (liquidityCap == 0 || liquidityCap > liquidity) revert LiquidityCapOutOfRange(liquidityCap, liquidity);
    }

    /// @dev The bridge credits HYPE with a plain transfer and no data.
    receive() external payable {}

    /// @notice Buys $TALON with the HYPE held here, up to a 1% rise in the pool's price, and burns it.
    /// @dev What is left waits for the next call. A call that buys nothing reverts and does not start the wait.
    function buy() external returns (uint256 hypeSpent, uint256 talonBurned) {
        uint256 nextBuyAt = lastBuyAt + BUY_INTERVAL;
        // Ten minutes against a sequencer's drift of seconds: the wait can only be shaved, never skipped.
        // forge-lint: disable-next-line(block-timestamp)
        if (block.timestamp < nextBuyAt) revert TooSoon(nextBuyAt);
        // Set before any outside call, so a hook or token calling back in finds the wait already running.
        lastBuyAt = block.timestamp;

        uint256 hypeBefore = address(this).balance;
        uint256 talonBefore = TOKEN.balanceOf(address(this));
        // The callback returns nothing: what was paid and bought is measured on the balances, right below.
        // forge-lint: disable-next-line(unused-return)
        POOL_MANAGER.unlock("");
        hypeSpent = hypeBefore - address(this).balance;
        talonBurned = TOKEN.balanceOf(address(this)) - talonBefore;
        if (talonBurned == 0) revert NothingBought();

        TOKEN.burn(talonBurned);
        totalHypeSpent += hypeSpent;
        totalTalonBurned += talonBurned;
        emit Bought(msg.sender, hypeSpent, talonBurned);
    }

    /// @dev The PoolManager only calls back whoever called `unlock`, and this contract only does so in `buy`.
    function unlockCallback(bytes calldata) external returns (bytes memory) {
        if (msg.sender != address(POOL_MANAGER)) revert OnlyPoolManager();
        (uint160 sqrtPriceLimitX96, uint256 hypeToSpend) = nextBuy();
        if (hypeToSpend == 0) revert NothingToSpend();

        // Safe cast: no balance of HYPE comes near 2^255.
        // forge-lint: disable-next-line(unsafe-typecast)
        SwapParams memory params = SwapParams(true, -int256(hypeToSpend), sqrtPriceLimitX96);
        (uint256 hypeOwed, uint256 talonBought) = checkedDelta(POOL_MANAGER.swap(poolKey(), params, ""), hypeToSpend);
        POOL_MANAGER.settle{value: hypeOwed}();
        POOL_MANAGER.take(address(TOKEN), address(this), talonBought);
        return "";
    }

    /// @notice What `buy` would do now: the sqrt price it would stop at and the HYPE it would offer.
    /// @dev The amount is what takes the price to the limit on the liquidity that counts and with no fee.
    ///      The hook's fee comes out of it, so the price ends short of the limit and the swap fills whole.
    function nextBuy() public view returns (uint160 sqrtPriceLimitX96, uint256 hypeToSpend) {
        (uint160 sqrtPriceX96, int24 tick, uint128 liquidity) = poolState();
        sqrtPriceLimitX96 = priceLimit(sqrtPriceX96);
        uint256 liquidityX96 = countedLiquidity(tick, liquidity) << Q96_BITS;
        uint256 priceDrop = sqrtPriceX96 - sqrtPriceLimitX96;
        // Rounded down twice where the pool rounds up, so this is never more than the pool needs to get there.
        uint256 hypeToLimit = Math.mulDiv(liquidityX96, priceDrop, sqrtPriceX96) / sqrtPriceLimitX96;
        hypeToSpend = Math.min(address(this).balance, hypeToLimit);
    }

    /// @notice The sqrt price at which $TALON costs 1% more HYPE than at `sqrtPriceX96`.
    function priceLimit(uint160 sqrtPriceX96) public pure returns (uint160) {
        // Rounded up: a limit one unit too high keeps the rise under 1%, one too low would let it past.
        uint256 limit = Math.mulDiv(sqrtPriceX96, WAD, SQRT_MAX_PRICE_RISE_WAD, Math.Rounding.Ceil);
        // Safe cast: the limit is never above the price it was computed from.
        // forge-lint: disable-next-line(unsafe-typecast)
        return uint160(limit);
    }

    function poolKey() public view returns (PoolKey memory) {
        return PoolKey({
            currency0: NATIVE_HYPE, currency1: address(TOKEN), fee: POOL_FEE, tickSpacing: TICK_SPACING, hooks: HOOKS
        });
    }

    /// @notice The liquidity a purchase is sized on, out of what the pool has in range.
    /// @dev Anyone can add liquidity here for a single call, so two things are left out:
    ///      - a position that starts at the tick boundary under the price. It is in range now and gone
    ///        once the price crosses that boundary, and a swap sized on it would hit the limit and revert:
    ///        on the fork, 0.07 HYPE of such liquidity was enough to set that up;
    ///      - anything above the cap, which is the pool's own liquidity. Sized on lent depth, one purchase
    ///        would be as large as the lender wished, at whatever price he had first pushed the pool to:
    ///        on the fork that took 25 HYPE from the burner in one call and left the attacker 9 HYPE up.
    function countedLiquidity(int24 tick, uint128 liquidity) public view returns (uint256) {
        int128 startingBelow = liquidityNetAt(boundaryBelow(tick));
        // Safe cast: only reached when the value is positive.
        // forge-lint: disable-next-line(unsafe-typecast)
        uint256 pastBoundary = startingBelow > 0 ? liquidity - uint128(startingBelow) : liquidity;
        return Math.min(pastBoundary, LIQUIDITY_CAP);
    }

    /// @notice The tick boundary at or under `tick`: the only one a 1% purchase can cross.
    function boundaryBelow(int24 tick) public view returns (int24) {
        int24 compressed = tick / TICK_SPACING;
        // Solidity rounds toward zero; under zero the boundary below is one further down.
        if (tick < 0 && tick % TICK_SPACING != 0) --compressed;
        return compressed * TICK_SPACING;
    }

    /// @notice The pool's sqrt price ($TALON per HYPE, Q64.96), its tick and the liquidity in range.
    function poolState() public view returns (uint160 sqrtPriceX96, int24 tick, uint128 liquidity) {
        uint256 slot0 = uint256(POOL_MANAGER.extsload(POOL_STATE_SLOT));
        bytes32 liquiditySlot = bytes32(uint256(POOL_STATE_SLOT) + LIQUIDITY_OFFSET);
        // The casts cut each value out of its storage word, as v4's StateLibrary does.
        // forge-lint: disable-next-line(unsafe-typecast)
        sqrtPriceX96 = uint160(slot0);
        // forge-lint: disable-next-line(unsafe-typecast)
        tick = int24(uint24(slot0 >> 160));
        // forge-lint: disable-next-line(unsafe-typecast)
        liquidity = uint128(uint256(POOL_MANAGER.extsload(liquiditySlot)));
    }

    /// @dev Liquidity that comes into range as the price rises through `tick`, net of what leaves there.
    function liquidityNetAt(int24 tick) private view returns (int128) {
        bytes32 slot = keccak256(abi.encode(int256(tick), uint256(POOL_STATE_SLOT) + TICKS_OFFSET));
        // Safe cast: the shift leaves the upper half of the word, sign included.
        // forge-lint: disable-next-line(unsafe-typecast)
        return int128(int256(uint256(POOL_MANAGER.extsload(slot))) >> 128);
    }

    /// @dev The hook can change what a swap returns. Whatever it does, this contract only ever pays HYPE,
    ///      only ever receives $TALON, and never pays more than it offered.
    function checkedDelta(int256 swapDelta, uint256 hypeOffered)
        private
        pure
        returns (uint256 hypeOwed, uint256 talonBought)
    {
        // v4's BalanceDelta: HYPE in the upper half, $TALON in the lower one, both signed.
        int256 hypeDelta = swapDelta >> 128;
        // forge-lint: disable-next-line(unsafe-typecast)
        int128 talonDelta = int128(swapDelta);
        // Safe casts from here on: a half of the word fits in 128 bits, no HYPE amount comes near 2^255,
        // and the signs are checked before they are dropped.
        // forge-lint: disable-next-line(unsafe-typecast)
        if (hypeDelta > 0 || talonDelta < 0 || -hypeDelta > int256(hypeOffered)) {
            // forge-lint: disable-next-line(unsafe-typecast)
            revert UnexpectedSwapDelta(int128(hypeDelta), talonDelta);
        }
        // forge-lint: disable-next-line(unsafe-typecast)
        hypeOwed = uint256(-hypeDelta);
        // forge-lint: disable-next-line(unsafe-typecast)
        talonBought = uint256(int256(talonDelta));
    }
}
