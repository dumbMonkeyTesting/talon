// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Clones} from "@openzeppelin/contracts/proxy/Clones.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {SafeCast} from "@openzeppelin/contracts/utils/math/SafeCast.sol";
import {ReentrancyGuardTransient} from "@openzeppelin/contracts/utils/ReentrancyGuardTransient.sol";
import {RiskLib} from "../risk/RiskLib.sol";
import {RiskLedger} from "../risk/RiskLedger.sol";
import {CoreReader} from "../core/CoreReader.sol";
import {CoreActions} from "../core/CoreActions.sol";
import {EpochQueue} from "./EpochQueue.sol";
import {FeeLedger} from "./FeeLedger.sol";
import {BridgeLedger} from "./BridgeLedger.sol";
import {VaultConfig} from "./VaultConfig.sol";
import {UnwindOrders} from "./UnwindOrders.sol";

interface ICoreDepositWallet {
    function deposit(uint256 amount, uint32 destinationDex) external;
}

interface IDepositCap {
    function depositCap(address vault) external view returns (uint256);
}

interface IShareNames {
    function nameOf(address vault) external view returns (string memory);
    function symbolOf(address vault) external view returns (string memory);
}

/// @title TradingVault
/// @notice One vault: the shares, the queue of deposits and redemptions, and the trading account on
///         HyperCore, in a single contract created as a clone by the factory.
/// @dev The contract is its own account on HyperCore, so USDC sent back from there lands here and nowhere
///      else. Its configuration is part of its code. Nobody can pause it, upgrade it or move its money: the
///      manager can only send orders that pass the vault's own rules and end the vault for good, and
///      everything else is open to anyone and does what the contract itself calculates.
///
///      Net assets are counted from internal counters and from what HyperCore reports, never from the raw
///      USDC balance: USDC sent here by mistake or on purpose changes nothing.
contract TradingVault is ERC20, ReentrancyGuardTransient {
    using SafeERC20 for IERC20;
    using EpochQueue for EpochQueue.Queue;
    using FeeLedger for FeeLedger.Ledger;
    using BridgeLedger for BridgeLedger.Ledger;
    using RiskLedger for RiskLedger.Ledger;

    /// @dev Open: trading. ReduceOnly: the drawdown limit was hit, for good. Unwinding: the limit was hit in
    ///      a vault that reopens; positions are being closed. Closed: wound down, each share takes its part.
    enum Phase {
        Unset,
        Created,
        Open,
        ReduceOnly,
        Unwinding,
        Closed
    }

    uint256 internal constant VIRTUAL_SHARES = 1e6;
    uint256 internal constant FIRST_PRICE = FeeLedger.PRICE_SCALE / VIRTUAL_SHARES;
    uint256 internal constant MIN_REQUEST = 10e6;
    /// @dev About twice the gas a settlement costs (measured on mainnet, 2026-12-11). Whoever settles is
    ///      someone who needs the round settled; the tip only has to cover the call.
    uint256 internal constant SETTLE_TIP = 6_000;
    uint256 internal constant MAX_ORDERS = 16;

    /// @dev Longer than the time an order counts as on its way, so none is in flight when the price is set.
    uint256 internal constant ORDER_PAUSE = 10 seconds;
    uint256 internal constant UNPAID_GRACE = 24 hours;
    uint256 internal constant EXIT_WINDOW = 24 hours;
    uint256 internal constant UNWIND_SLICE_BPS = 500;
    uint256 internal constant UNWIND_INTERVAL = 1 minutes;

    uint256 internal constant MIN_ORDER_USD = CoreReader.SMALLEST_ORDER_USD;
    uint256 internal constant MIN_MOVE = 1e6;
    uint256 internal constant MIN_TO_CORE = 10e6;

    /// @dev Left in the spot balance so the fee HyperCore charges on the way back never empties it.
    uint256 internal constant SPOT_RESERVE = 5e7;

    /// @dev The most a closed vault with no position can be unable to bring back: the spot reserve of 0.50
    ///      USDC and, on each side, an amount just short of the smallest move.
    int256 internal constant CLOSED_DUST = 2_500_000;

    uint256 private constant BPS = 10_000;
    uint256 private constant CLOSE_BELOW_PERCENT = 1;
    uint256 private constant PLATFORM_SHARE_OF_EXIT_FEE = 5;
    uint256 private constant SPOT_UNITS_PER_USDC_UNIT = 100;
    uint32 private constant SPOT_DEX = type(uint32).max;

    IERC20 public immutable USDC;
    ICoreDepositWallet public immutable CORE_DEPOSIT;
    address public immutable FEE_ROUTER;
    address public immutable FACTORY;
    uint256 public immutable OPEN_AT;

    /// @notice The factory's six markets, packed by `CoreReader.pack`. The ones this vault may trade are
    ///         in `config().markets`.
    uint256 public immutable MARKETS;
    uint256 private constant ANY_MARKET = type(uint256).max;

    Phase public phase;
    /// @dev Not public: the vault has no room left for the getter, and a reopening shows in its events.
    bool private reopened;
    uint64 private createdBlock;
    uint64 public exitWindowEnd;
    uint64 private lastUnwindAt;
    /// @dev One bit for each market a forced close already went to in the round under way.
    uint8 private unwound;
    uint64 private lastCoreMoveAt;
    uint64 private spotAwaited;
    bool private spotFalls;
    uint64 private spotBeforeReturn;
    uint128 private orderCount;

    /// @notice USDC held here that belongs to the vault: everything except what waits in the queue.
    uint256 public cash;
    uint256 public totalOwed;
    uint256 public stakeShares;
    uint256 public lastPrice;
    uint256 public drawdownPeak;
    mapping(address creditor => uint256) public owed;

    EpochQueue.Queue private queue;
    FeeLedger.Ledger private fees;
    BridgeLedger.Ledger public bridge;
    RiskLedger.Ledger private risk;

    event Opened(uint256 firstSettlement);
    event PhaseChanged(Phase phase);
    event DepositRequested(address indexed owner, uint256 indexed round, uint256 assets);
    event DepositReturned(address indexed owner, uint256 indexed round, uint256 assets);
    event DepositClaimed(address indexed owner, uint256 indexed round, uint256 shares, uint256 refund);
    event RedeemRequested(address indexed owner, uint256 indexed round, uint256 shares);
    event RedeemClaimed(address indexed owner, uint256 indexed round, uint256 assets);
    event EpochSettled(uint256 indexed round, uint256 price, uint256 assets, uint256 deposited, uint256 redeemed);
    event InstantExit(address indexed owner, uint256 shares, uint256 assets, uint256 fee);
    event Collected(address indexed creditor, uint256 amount);

    error NotAllowed();
    error WrongPhase(Phase phase);
    error TooEarlyToOpen();
    error CoreAccountMissing();
    error BelowMinimum(uint256 amount);
    error TooManyOrders();
    error OrdersPaused();
    error OnlyReducing();
    error NotEnoughCash();
    error UnwindTooSoon();
    error UnwindNotArmed();
    error NothingToUnwind();
    error CoreNotEmpty();

    modifier whileRunning() {
        _requireRunning();
        _;
    }

    /// @dev The factory checks the addresses and the markets, each perp within 24 bits, before it deploys this.
    constructor(
        IERC20 usdc,
        ICoreDepositWallet coreDeposit,
        // forge-lint: disable-next-line(missing-zero-check)
        address feeRouter,
        uint256 openAt,
        CoreReader.Listing[6] memory listings
    ) ERC20("", "") {
        USDC = usdc;
        CORE_DEPOSIT = coreDeposit;
        FEE_ROUTER = feeRouter;
        FACTORY = msg.sender;
        OPEN_AT = openAt;
        MARKETS = CoreReader.pack(listings);
    }

    // ───────────────────────── Creation ─────────────────────────

    /// @notice Called once by the factory, in the transaction that creates the clone, with the manager's
    ///         own deposit already here.
    /// @dev The manager's shares stay with the vault while it trades: whoever runs it has money in it.
    function initialize(uint256 seedAssets) external {
        if (msg.sender != FACTORY || phase != Phase.Unset) revert NotAllowed();
        phase = Phase.Created;
        createdBlock = SafeCast.toUint64(block.number);
        cash = seedAssets;
        stakeShares = seedAssets * VIRTUAL_SHARES;
        _mint(address(this), stakeShares);
    }

    /// @notice Opens the vault once its account exists on HyperCore. Anyone may call.
    /// @dev HyperCore drops, without saying so, any action sent by an account that does not exist yet. So
    ///      opening is never part of the creating transaction, and the account mode is only set here, with
    ///      the account already there.
    function open() external nonReentrant {
        if (phase != Phase.Created) revert WrongPhase(phase);
        // forge-lint: disable-next-line(block-timestamp)
        if (block.number <= createdBlock || block.timestamp < OPEN_AT) revert TooEarlyToOpen();
        if (!CoreReader.coreUserExists(address(this))) revert CoreAccountMissing();
        phase = Phase.Open;
        lastPrice = FIRST_PRICE;
        drawdownPeak = FIRST_PRICE;
        queue.open(EpochQueue.nextBoundary(block.timestamp));
        fees.open(FIRST_PRICE);
        CoreActions.setStandardMode();
        emit Opened(queue.boundary);
    }

    // ───────────────────────── Deposits and redemptions ─────────────────────────

    /// @notice Puts USDC in the queue. It becomes shares at the price of the next settlement.
    function requestDeposit(uint256 assets) external nonReentrant returns (uint256 round) {
        if (phase != Phase.Open) revert WrongPhase(phase);
        if (assets < MIN_REQUEST) revert BelowMinimum(assets);
        round = queue.requestDeposit(msg.sender, assets);
        USDC.safeTransferFrom(msg.sender, address(this), assets);
        emit DepositRequested(msg.sender, round, assets);
    }

    /// @notice Takes a queued deposit back: until 30 minutes before its settlement, or at any time once the
    ///         vault is closed.
    function cancelDeposit(uint256 round) external nonReentrant returns (uint256 assets) {
        assets = phase == Phase.Closed ? queue.refundDeposit(msg.sender, round) : queue.cancelDeposit(msg.sender, round);
        USDC.safeTransfer(msg.sender, assets);
        emit DepositReturned(msg.sender, round, assets);
    }

    /// @notice Collects the shares of a settled deposit, and the USDC of the part that did not fit.
    function claimDeposit(uint256 round) external nonReentrant returns (uint256 shares, uint256 refund) {
        (shares, refund) = queue.claimDeposit(msg.sender, round);
        _transfer(address(this), msg.sender, shares);
        USDC.safeTransfer(msg.sender, refund);
        emit DepositClaimed(msg.sender, round, shares, refund);
    }

    /// @notice Puts shares in the queue. They become USDC at the price of each settlement that pays them.
    /// @dev A request under the minimum is only taken when it is everything the owner has, so nobody is
    ///      left with a balance too small to leave.
    function requestRedeem(uint256 shares) external nonReentrant whileRunning returns (uint256 round) {
        if (shares != balanceOf(msg.sender) && _valueOf(shares, lastPrice) < MIN_REQUEST) revert BelowMinimum(shares);
        round = queue.requestRedeem(msg.sender, shares);
        _transfer(msg.sender, address(this), shares);
        emit RedeemRequested(msg.sender, round, shares);
    }

    /// @notice Collects the USDC of a redemption, over at most `maxRounds` settlements.
    function claimRedeem(uint256 requestRound, uint256 maxRounds) external nonReentrant returns (uint256 assets) {
        (assets,) = queue.claimRedeem(msg.sender, requestRound, maxRounds);
        USDC.safeTransfer(msg.sender, assets);
        emit RedeemClaimed(msg.sender, requestRound, assets);
    }

    /// @notice In a closed vault, takes back the shares of a redemption that was never settled.
    function releaseRedeem(uint256 requestRound) external nonReentrant returns (uint256 shares) {
        if (phase != Phase.Closed) revert WrongPhase(phase);
        shares = queue.releaseRedeem(msg.sender, requestRound);
        _transfer(address(this), msg.sender, shares);
    }

    /// @notice Leaves now, for a fee, with the USDC the vault has at hand beyond what the queue needs.
    /// @dev Priced at the lower of the last settled price and the price right now, so neither a stale price
    ///      nor a pushed oracle pays the one who leaves. A fifth of the fee is the platform's; the rest
    ///      simply stays, for those who remain. The price right now has in it the held fee that would go
    ///      back: the part the leaving shares are paid comes out of that fee, not out of those who stay.
    function instantExit(uint256 shares, uint256 minAssets)
        external
        nonReentrant
        whileRunning
        returns (uint256 assets)
    {
        _requireBridgeSettled();
        int256 net = _net(_read());
        uint256 livePrice = _price(_worthOf(net));
        uint256 gross = _valueOf(shares, Math.min(livePrice, lastPrice));
        uint256 fee = _exitFee(gross);
        assets = gross - fee;
        if (assets < minAssets) revert BelowMinimum(assets);
        uint256 toPlatform = fee / PLATFORM_SHARE_OF_EXIT_FEE;
        _leave(net, shares);
        uint256 kept = _debts() + _valueOfUp(queue.escrowedShares, Math.max(livePrice, lastPrice));
        if (cash < kept + assets + toPlatform) revert NotEnoughCash();
        _burn(msg.sender, shares);
        cash -= assets;
        _owe(FEE_ROUTER, toPlatform);
        USDC.safeTransfer(msg.sender, assets);
        emit InstantExit(msg.sender, shares, assets, fee);
    }

    /// @notice In a closed vault with nothing left on HyperCore, burns shares for their part of the USDC.
    /// @dev Nothing left is not nothing at all. A position under the smallest order HyperCore takes may
    ///      never close, and holds its own margin there: each one is let go, with up to its size on top of
    ///      what no closed vault can bring back. That is a ceiling, not a licence: while a rebalance can
    ///      still bring a dollar back, whoever redeemed first would leave it to the others, so they wait.
    ///      A return given up for lost holds nobody either: its part was written off, and whoever is still
    ///      here when it lands takes it.
    function redeemClosed(uint256 shares) external nonReentrant returns (uint256 assets) {
        if (phase != Phase.Closed) revert WrongPhase(phase);
        _requireBridgeSettled();
        CoreReader.Account memory account = _read();
        uint256 left = account.dustNotionalUsd;
        // Safe cast: no more than eleven dollars in each of six markets.
        // forge-lint: disable-next-line(unsafe-typecast)
        if (left != account.openNotionalUsd || account.equityUsd > CLOSED_DUST + int256(left)) revert CoreNotEmpty();
        if (Math.max(_spareSpot(), _freeMargin(account)) >= MIN_MOVE) revert CoreNotEmpty();
        assets = Math.mulDiv(shares, Math.saturatingSub(cash, totalOwed), totalSupply());
        _burn(msg.sender, shares);
        cash -= assets;
        USDC.safeTransfer(msg.sender, assets);
        emit RedeemClaimed(msg.sender, queue.round, assets);
    }

    // ───────────────────────── Settlement ─────────────────────────

    /// @notice Sets the share price of the round that is due and works through its queue. Anyone may call,
    ///         from the scheduled time on; the first call does it all and is tipped.
    /// @dev Always in the same order: read, tip, fees, price, limits, queue, then move USDC between the
    ///      networks. Nobody is paid here: tip and fees become debts the vault pays when asked.
    function settleEpoch() external nonReentrant whileRunning {
        _requireBridgeSettled();
        CoreReader.Account memory account = _read();
        int256 net = _net(account);
        uint256 tip = Math.min(SETTLE_TIP, _worthOf(net));
        _owe(msg.sender, tip);
        if (account.equityUsd < 0) return _close();
        uint256 assets = _settleFees(net - SafeCast.toInt256(tip), tip);
        uint256 price = _price(assets);
        lastPrice = price;
        if (_beforeCosts(price) > drawdownPeak) drawdownPeak = _beforeCosts(price);
        _applyLimits(price);
        if (phase == Phase.Closed) return;
        _settleQueue(assets, price);
        _rebalance(account);
    }

    /// @notice Checks the drawdown limit against the price right now. Anyone may call, at any time.
    /// @dev The limit is not only looked at when an order comes in: liquidation on HyperCore takes the whole
    ///      account, so waiting for the manager's next order could be waiting too long.
    function checkDrawdown() external nonReentrant whileRunning {
        _requireBridgeSettled();
        CoreReader.Account memory account = _read();
        if (account.equityUsd < 0) return _close();
        _applyLimits(_price(_flooredNet(account)));
    }

    /// @notice Moves USDC between this contract and HyperCore, by the amount the contract itself works out:
    ///         here stays what is owed, what the queue is waiting for and the instant-exit buffer.
    /// @dev Not from one minute before the scheduled time of a settlement until it has run: a transfer
    ///      started then could still be on its way at that time and hold the settlement back, and the
    ///      settlement moves the USDC anyway.
    function rebalance() external nonReentrant {
        if (phase < Phase.Open) revert WrongPhase(phase);
        _syncBridge();
        // forge-lint: disable-next-line(block-timestamp)
        if (phase != Phase.Closed && block.timestamp + BridgeLedger.TIMEOUT >= queue.boundary) return;
        _rebalance(_read());
    }

    /// @notice Pays a debt of the vault to its creditor: the settlement tips and the fees already released.
    /// @dev Kept apart from settlement on purpose: a creditor that cannot be paid never stops a settlement.
    function collect(address creditor) external nonReentrant returns (uint256 paid) {
        paid = Math.min(owed[creditor], cash);
        owed[creditor] -= paid;
        totalOwed -= paid;
        cash -= paid;
        USDC.safeTransfer(creditor, paid);
        emit Collected(creditor, paid);
    }

    // ───────────────────────── Orders ─────────────────────────

    /// @notice The manager's orders, each one checked against the vault's rules. Once the vault is no longer
    ///         open, only the ones that reduce a position.
    /// @dev Positions are read once: HyperCore only executes after this transaction, and until then each
    ///      order already sent counts in full against the next ones. A vault that is closing its positions,
    ///      or has ended, still takes the manager's reducing orders: whoever runs it closes a position in
    ///      one order, where a forced close takes a slice a minute. While a transfer is overdue only
    ///      reducing orders go out too: the drawdown limit cannot be checked then, and what the vault is
    ///      worth is not known.
    function submitOrders(RiskLib.Order[] calldata orders) external nonReentrant {
        VaultConfig.Config memory terms = config();
        if (msg.sender != terms.manager) revert NotAllowed();
        if (phase < Phase.Open) revert WrongPhase(phase);
        if (orders.length > MAX_ORDERS) revert TooManyOrders();
        bool overdue = _syncBridge();
        CoreReader.Account memory account = _read();
        bool reducingOnly = overdue || _mustOnlyReduce(account, terms.rules.maxDrawdownBps);
        for (uint256 i; i < orders.length; ++i) {
            if (reducingOnly && !orders[i].reduceOnly) revert OnlyReducing();
            _place(terms.rules, terms.markets, account, orders[i]);
        }
    }

    /// @notice Closes a slice of the largest position. Anyone may call, once a minute, when a redemption has
    ///         gone unpaid for 24 hours, or while the vault is unwinding or closed.
    /// @dev For an unpaid redemption it closes no more than what is missing to pay it. Otherwise a slice is
    ///      5% of the vault.
    function forceUnwind() external nonReentrant {
        if (phase < Phase.Open) revert WrongPhase(phase);
        // forge-lint: disable-next-line(block-timestamp)
        if (block.timestamp < lastUnwindAt + UNWIND_INTERVAL) revert UnwindTooSoon();
        lastUnwindAt = SafeCast.toUint64(block.timestamp);
        bool overdue = _syncBridge();
        CoreReader.Account memory account = _read();
        uint256 slice = Math.min(_missing(account, overdue), _flooredNet(account) * UNWIND_SLICE_BPS / BPS);
        RiskLib.Rules memory rules = config().rules;
        _place(rules, ANY_MARKET, account, _closingOrder(account, rules.priceBandBps, Math.max(slice, MIN_ORDER_USD)));
    }

    /// @notice After the exit window of a vault that hit its limit, the manager reopens it, once.
    /// @dev The drawdown limit starts again from the price at this moment. The performance fee does not: it
    ///      is still only charged above the old peak.
    function reopen() external nonReentrant {
        if (msg.sender != config().manager) revert NotAllowed();
        // forge-lint: disable-next-line(block-timestamp)
        if (phase != Phase.Unwinding || block.timestamp < exitWindowEnd) revert WrongPhase(phase);
        _requireBridgeSettled();
        reopened = true;
        drawdownPeak = _beforeCosts(_price(_flooredNet(_read())));
        _setPhase(Phase.Open);
    }

    /// @notice The manager ends the vault, for good. Nobody comes in and no position is opened from here
    ///         on; once the positions are closed, each share takes its part of what is left.
    /// @dev Without this the manager's own shares only came back through a loss: at the drawdown limit, or
    ///      with the share under 1% of where it started.
    function close() external nonReentrant whileRunning {
        if (msg.sender != config().manager) revert NotAllowed();
        _requireBridgeSettled();
        // What a settlement at this value would give back goes back first: a fee on a gain that is gone
        // was never the platform's. Of what is still held the platform keeps its cut, and only the
        // manager's part goes back to the vault: a manager holding most of the shares would otherwise end
        // the vault to take through them more than the fee it gives up.
        _leave(_net(_read()), totalSupply() + VIRTUAL_SHARES);
        (, uint256 toPlatform) = FeeLedger.split(fees.heldTotal);
        _owe(FEE_ROUTER, toPlatform);
        _close();
    }

    /// @notice Hands the manager's own shares over once the vault no longer opens positions.
    function releaseStake() external nonReentrant {
        if (phase != Phase.ReduceOnly && phase != Phase.Closed) revert WrongPhase(phase);
        uint256 shares = stakeShares;
        stakeShares = 0;
        _transfer(address(this), config().manager, shares);
    }

    // ───────────────────────── Views ─────────────────────────

    function config() public view returns (VaultConfig.Config memory) {
        return abi.decode(Clones.fetchCloneArgs(address(this)), (VaultConfig.Config));
    }

    /// @dev The name and the ticker were given at creation and are kept by the factory, which has no way to
    ///      change them.
    function name() public view override returns (string memory) {
        _answerFromFactory(IShareNames.nameOf.selector);
    }

    function symbol() public view override returns (string memory) {
        _answerFromFactory(IShareNames.symbolOf.selector);
    }

    /// @dev Asks the factory about this vault and hands its answer back as it came. Decoding the text and
    ///      encoding it again would take the vault over the size a contract may have.
    function _answerFromFactory(bytes4 selector) private view {
        address factory = FACTORY;
        assembly ("memory-safe") {
            let free := mload(0x40)
            mstore(free, selector)
            mstore(add(free, 4), address())
            let ok := staticcall(gas(), factory, free, 36, 0, 0)
            returndatacopy(free, 0, returndatasize())
            if iszero(ok) { revert(free, returndatasize()) }
            return(free, returndatasize())
        }
    }

    function decimals() public pure override returns (uint8) {
        return 12;
    }

    /// @notice What the vault is worth right now, by the oracle.
    function totalAssets() external view returns (uint256) {
        return _flooredNet(_read());
    }

    /// @return round The round that is open.
    /// @return boundary When it settles.
    /// @return unpaidSince Since when a redemption has been waiting for USDC; zero if none is.
    /// @return escrowedShares Shares waiting to be redeemed.
    /// @return pendingDeposits USDC waiting to become shares.
    /// @return claimableAssets USDC already settled and waiting to be collected.
    function queueState()
        external
        view
        returns (
            uint256 round,
            uint256 boundary,
            uint256 unpaidSince,
            uint256 escrowedShares,
            uint256 pendingDeposits,
            uint256 claimableAssets
        )
    {
        round = queue.round;
        boundary = queue.boundary;
        unpaidSince = queue.unpaidSince;
        escrowedShares = queue.escrowedShares;
        pendingDeposits = queue.pendingDepositAssets;
        claimableAssets = queue.claimableAssets;
    }

    function depositOf(address owner, uint256 round)
        external
        view
        returns (uint256 queued, uint256 shares, uint256 refund)
    {
        queued = queue.depositOf[owner][round];
        (shares, refund) = queue.claimableDeposit(owner, round);
    }

    function redeemOf(address owner, uint256 requestRound) external view returns (uint256 assets, uint256 remaining) {
        return queue.claimableRedeem(owner, requestRound);
    }

    /// @notice Everything the vault has less everything it owes, with every held fee counted as owed.
    /// @dev Signed, and before the fees of the next settlement: `totalAssets` is what the shares are worth.
    function netAssets() external view returns (int256) {
        return _net(_read());
    }

    /// @return peak The share price above which the performance fee is charged.
    /// @return held Fees charged and still held back: they return to the vault if the price falls.
    /// @return costsPerShare What the settlement tips have taken from each share since the vault opened.
    function feeState() external view returns (uint256 peak, uint256 held, uint256 costsPerShare) {
        return (fees.peak, fees.heldTotal, fees.costsPerShare);
    }

    // ───────────────────────── Net assets ─────────────────────────

    function _read() private view returns (CoreReader.Account memory) {
        return CoreReader.readAccount(address(this), MARKETS);
    }

    function _flooredNet(CoreReader.Account memory account) private view returns (uint256) {
        return _worthOf(_net(account));
    }

    /// @dev Everything the vault has less everything it owes, every held fee counted as owed. Signed: a
    ///      negative account on HyperCore has to pull the total down, not vanish at zero on its own.
    function _net(CoreReader.Account memory account) private view returns (int256) {
        uint256 here = cash + _onTheWay();
        return SafeCast.toInt256(here) - SafeCast.toInt256(_debts()) + account.equityUsd;
    }

    /// @dev What the shares are worth: what a settlement at this value would leave after its fees, with
    ///      those that go back in and the one charged out. Floored at zero only there, at the very end.
    function _worthOf(int256 net) private view returns (uint256) {
        return fees.worthAfter(net, totalSupply(), VIRTUAL_SHARES, config().performanceFeeBps);
    }

    /// @dev USDC that is on neither side at this moment: a deposit sent and not yet shown by HyperCore, and
    ///      a return that HyperCore shows as gone and that has not been counted here yet. Told by what
    ///      HyperCore shows, never by the clock: a block can carry the timestamp of the one before it, and
    ///      a deposit dropped from here for being slow would take its whole amount out of the vault's worth
    ///      while it is only late. A transfer given up for lost is no longer pending, and not counted.
    function _onTheWay() private view returns (uint256 usdc) {
        BridgeLedger.Direction direction = bridge.direction;
        if (direction == BridgeLedger.Direction.None) return 0;
        uint256 spot = _spot();
        if (direction == BridgeLedger.Direction.ToEvm) return _goneFromCore(spot, bridge.amount);
        if (spot < bridge.baseline + bridge.amount) usdc = bridge.amount / SPOT_UNITS_PER_USDC_UNIT;
    }

    function _debts() private view returns (uint256) {
        return totalOwed + fees.heldTotal;
    }

    function _price(uint256 assets) private view returns (uint256) {
        return FeeLedger.priceOf(assets, totalSupply(), VIRTUAL_SHARES);
    }

    /// @dev The drawdown limit is about trading. The tips a vault pays to be settled are added back to the
    ///      price before it is kept as the peak, or a small vault that never placed an order would hit its
    ///      limit on tips alone.
    function _beforeCosts(uint256 price) private view returns (uint256) {
        return price + fees.costsPerShare;
    }

    function _valueOf(uint256 shares, uint256 price) private pure returns (uint256) {
        return Math.mulDiv(shares, price, FeeLedger.PRICE_SCALE);
    }

    function _valueOfUp(uint256 shares, uint256 price) private pure returns (uint256) {
        return Math.mulDiv(shares, price, FeeLedger.PRICE_SCALE, Math.Rounding.Ceil);
    }

    function _owe(address creditor, uint256 amount) private {
        owed[creditor] += amount;
        totalOwed += amount;
    }

    function _requireRunning() private view {
        if (phase < Phase.Open || phase == Phase.Closed) revert WrongPhase(phase);
    }

    // ───────────────────────── Settlement, step by step ─────────────────────────

    /// @dev Takes out of the held fees what `shares` carry away at this value: their part of what the next
    ///      settlement would give back.
    function _leave(int256 net, uint256 shares) private {
        fees.leave(FeeLedger.Terms(net, totalSupply(), VIRTUAL_SHARES, config().performanceFeeBps, 0, 0), shares);
    }

    function _settleFees(int256 assets, uint256 tip) private returns (uint256) {
        VaultConfig.Config memory terms = config();
        FeeLedger.Outcome memory outcome = fees.settle(
            FeeLedger.Terms({
                assets: assets,
                supply: totalSupply(),
                virtualShares: VIRTUAL_SHARES,
                rateBps: terms.performanceFeeBps,
                epoch: RiskLedger.epochOf(block.timestamp),
                costs: tip
            })
        );
        (uint256 toManager, uint256 toPlatform) = FeeLedger.split(outcome.released);
        _owe(terms.manager, toManager);
        _owe(FEE_ROUTER, toPlatform);
        return outcome.assets;
    }

    function _settleQueue(uint256 assets, uint256 price) private {
        uint256 debts = _debts();
        uint256 round = queue.round;
        EpochQueue.Outcome memory outcome = queue.settle(
            EpochQueue.Settlement({
                assets: assets,
                supply: totalSupply(),
                virtualShares: VIRTUAL_SHARES,
                depositRoom: _depositRoom(assets),
                freeAssets: cash > debts ? cash - debts : 0
            })
        );
        cash = cash + outcome.depositAccepted - outcome.redeemAssets;
        _mint(address(this), outcome.sharesMinted);
        _burn(address(this), outcome.sharesBurned);
        emit EpochSettled(round, price, assets, outcome.depositAccepted, outcome.redeemAssets);
    }

    /// @dev Only a vault that is trading takes new money, and only up to its ceiling.
    function _depositRoom(uint256 assets) private view returns (uint256) {
        if (phase != Phase.Open) return 0;
        uint256 cap = IDepositCap(FACTORY).depositCap(address(this));
        return cap > assets ? cap - assets : 0;
    }

    /// @dev A vault whose share is worth under 1% of where it started is over. Short of that, an open vault
    ///      that fell past its drawdown limit goes where its manager chose at creation.
    function _applyLimits(uint256 price) private {
        if (price * 100 < FIRST_PRICE * CLOSE_BELOW_PERCENT) return _close();
        VaultConfig.Config memory terms = config();
        if (phase != Phase.Open || !_isBreached(price, terms.rules.maxDrawdownBps)) return;
        if (!terms.reopens) return _setPhase(Phase.ReduceOnly);
        if (reopened) return _close();
        exitWindowEnd = SafeCast.toUint64(block.timestamp + EXIT_WINDOW);
        _setPhase(Phase.Unwinding);
    }

    /// @dev The fall is measured from the peak less every tip paid since, in the price of today. Adding
    ///      the tips to the price instead would let them cushion a real loss: a share that tips alone took
    ///      from 1.00 to 0.20 could then lose nine tenths of what is left and still read as above 0.80.
    function _isBreached(uint256 price, uint256 maxDrawdownBps) private view returns (bool) {
        uint256 peak = Math.saturatingSub(drawdownPeak, fees.costsPerShare);
        return RiskLib.isDrawdownBreached(price, peak, maxDrawdownBps);
    }

    /// @dev Fees still held back return to the vault: no fee is earned on a vault that ended.
    function _close() private {
        fees.forfeit();
        _setPhase(Phase.Closed);
    }

    function _setPhase(Phase next) private {
        phase = next;
        emit PhaseChanged(next);
    }

    // ───────────────────────── Orders, step by step ─────────────────────────

    /// @dev In a vault that is no longer open, past the drawdown limit, or with margin settings that are
    ///      not the ones the rules were written for, the only orders left are the ones that cut risk.
    function _mustOnlyReduce(CoreReader.Account memory account, uint256 maxDrawdownBps) private view returns (bool) {
        if (phase != Phase.Open || !account.marginIsDefault) return true;
        if (_unpaidTooLong() && cash + _spareSpot() < _due()) return true;
        return _isBreached(_price(_flooredNet(account)), maxDrawdownBps);
    }

    /// @dev From here on anyone may close positions to pay who is waiting, and the manager adds to none
    ///      until what is due is out of the margin, here or in the spot balance, where no order reaches it
    ///      (threat A10). Not for as long as anything is unpaid: whoever asks for more than is at hand
    ///      right before every settlement would keep a vault with all its money within reach from trading.
    function _unpaidTooLong() private view returns (bool) {
        uint256 since = queue.unpaidSince;
        // forge-lint: disable-next-line(block-timestamp)
        return since != 0 && block.timestamp >= since + UNPAID_GRACE;
    }

    /// @dev No order goes out from ten seconds before a settlement until it has run, so the price of the
    ///      round is never set with an order on its way. A closed vault settles no more, and is not held.
    ///      The limits are measured on what belongs to the shares that stay, and on no more than what is
    ///      on HyperCore and staying there. Shares in line to leave are paid at the next settlement, USDC
    ///      that is here can leave at once, and a return just sent still shows in the account there: a
    ///      position sized on any of them would leave those who stay above the ceiling once it is gone.
    function _place(
        RiskLib.Rules memory rules,
        uint256 allowed,
        CoreReader.Account memory account,
        RiskLib.Order memory order
    ) private {
        // forge-lint: disable-next-line(block-timestamp)
        if (phase != Phase.Closed && block.timestamp + ORDER_PAUSE >= queue.boundary) revert OrdersPaused();
        uint256 supply = totalSupply();
        uint256 staying = Math.mulDiv(_flooredNet(account), supply - queue.escrowedShares, supply + VIRTUAL_SHARES);
        uint256 onCore = RiskLib.flooredEquityUsd(account.equityUsd - SafeCast.toInt256(_leavingCore()));
        RiskLedger.Reading memory reading = RiskLedger.Reading({
            equityUsd: SafeCast.toInt256(Math.min(staying, onCore)),
            openNotionalUsd: account.openNotionalUsd,
            market: _market(account, allowed, order.perp)
        });
        risk.admit(rules, reading, order);
        CoreActions.placeIocOrder(order, ++orderCount);
    }

    /// @dev A market outside the factory's six, or outside the ones this vault chose (bit `i` of `allowed`),
    ///      comes back unlisted, and the rules refuse it. A forced close takes any market.
    function _market(CoreReader.Account memory account, uint256 allowed, uint32 perp)
        private
        view
        returns (RiskLib.Market memory)
    {
        for (uint256 i; i < CoreReader.MARKET_COUNT; ++i) {
            CoreReader.Listing memory listing = CoreReader.listingAt(MARKETS, i);
            if (listing.perp != perp || (allowed >> i) & 1 == 0) continue;
            uint64 px = account.oraclePx[i] == 0 ? CoreReader.oraclePx(perp) : account.oraclePx[i];
            return RiskLib.Market(true, perp, listing.szDecimals, px, account.szi[i]);
        }
        return RiskLib.Market(false, perp, 0, 0, 0);
    }

    /// @dev How much is missing to pay what is due, in a vault that is still trading: zero is no reason to
    ///      close anything. An unwinding or closed vault closes everything, slice by slice. USDC on its
    ///      way is not missing: for a block it is on neither side, and nothing is closed for it. A transfer
    ///      that is overdue is: whoever waits must not depend on money that did not show up in time.
    function _missing(CoreReader.Account memory account, bool overdue) private view returns (uint256) {
        if (phase > Phase.ReduceOnly) return type(uint256).max;
        if (!_unpaidTooLong()) revert UnwindNotArmed();
        uint256 due = _due();
        uint256 fromCore = Math.min(_freeOnCore(account), _spareSpot() + _freeMargin(account));
        uint256 reachable = cash + (overdue ? 0 : _onTheWay()) + fromCore;
        if (reachable >= due) revert NothingToUnwind();
        return due - reachable;
    }

    function _due() private view returns (uint256) {
        return _debts() + _valueOfUp(queue.unpaidShares, lastPrice);
    }

    /// @dev Sized on the position as HyperCore shows it. Reduce-only orders the manager sent a moment ago
    ///      are not taken off it, and stop counting: one priced where it never fills, sent again every
    ///      few seconds, would otherwise keep every forced close away. Two reduce-only orders at once
    ///      close no more than the position.
    ///
    ///      The largest position, among the markets no forced close went to yet in this round; once
    ///      every position has had its turn, a new round starts. A market whose book is outside the price
    ///      band fills nothing, and always going back to the largest would leave every other position
    ///      standing behind it.
    function _closingOrder(CoreReader.Account memory account, uint256 bandBps, uint256 sliceUsd)
        private
        returns (RiskLib.Order memory)
    {
        uint256 visited = unwound;
        (uint256 largest, uint256 largestUsd, uint256 fresh, uint256 freshUsd) = (0, 0, 0, 0);
        for (uint256 i; i < CoreReader.MARKET_COUNT; ++i) {
            uint256 usd = RiskLib.positionNotionalUsd(account.szi[i], account.oraclePx[i]);
            if (usd > largestUsd) (largest, largestUsd) = (i, usd);
            if ((visited >> i) & 1 == 0 && usd > freshUsd) (fresh, freshUsd) = (i, usd);
        }
        if (largestUsd == 0) revert NothingToUnwind();
        if (freshUsd != 0) largest = fresh;
        else visited = 0;
        // Safe cast: one bit for each of six markets.
        // forge-lint: disable-next-line(unsafe-typecast)
        unwound = uint8(visited | (1 << largest));
        CoreReader.Listing memory listing = CoreReader.listingAt(MARKETS, largest);
        delete risk.pendingReduce[listing.perp];
        return UnwindOrders.closing(
            listing.perp, listing.szDecimals, account.szi[largest], account.oraclePx[largest], bandBps, sliceUsd
        );
    }

    // ───────────────────────── Between the networks ─────────────────────────

    /// @dev Prices and limits are never worked out with USDC on its way: it is on neither side, for a
    ///      moment or, when HyperCore is slow, for as long as it takes to show up or be given up for lost.
    function _requireBridgeSettled() private {
        _syncBridge();
        if (bridge.direction != BridgeLedger.Direction.None) revert BridgeLedger.TransferPending();
    }

    /// @dev A return is confirmed by USDC showing up here beyond everything the counters know about, so a
    ///      deposit or a payment made meanwhile neither fakes nor hides it.
    ///
    ///      How long a transfer is waited for is told by what HyperCore shows. A deposit left here in the
    ///      transaction that sent it. A return left once the spot balance there is down by a dollar, the
    ///      smallest move: less than that is a fee, and whoever wanted a return on its way to pass for
    ///      unsent would have to put back all of it but that dollar.
    function _syncBridge() private returns (bool overdue) {
        bool toCore = bridge.direction == BridgeLedger.Direction.ToCore;
        uint256 spot = _spot();
        uint256 gone = _goneFromCore(spot, bridge.amount);
        (BridgeLedger.Status status, uint256 amount) =
            bridge.resolve(toCore ? spot : _unaccounted(), toCore || gone >= MIN_MOVE);
        overdue = status == BridgeLedger.Status.Overdue;
        if (!toCore && status == BridgeLedger.Status.Arrived) {
            // USDC showing up here is taken for the return, and credited. HyperCore has the last word on
            // whether it was: the part it still shows in the account never left, so that much of what
            // showed up was an older return, and the books are set right for both.
            cash += amount;
            bridge.coverUnsent(amount - gone);
        }
        if (bridge.writtenOff != 0) cash += bridge.absorbLate(_unaccounted());
    }

    /// @dev How much of a return of `amount` the spot balance on HyperCore shows as gone. Measured, not
    ///      all or nothing: a cent sent to the account there must not make a whole return look unsent.
    function _goneFromCore(uint256 spot, uint256 amount) private view returns (uint256) {
        uint256 before = spotBeforeReturn;
        return spot < before ? Math.min(amount, (before - spot) / SPOT_UNITS_PER_USDC_UNIT) : 0;
    }

    /// @dev The part of a return on its way that HyperCore has not taken out of the account yet.
    function _leavingCore() private view returns (uint256) {
        if (bridge.direction != BridgeLedger.Direction.ToEvm) return 0;
        uint256 amount = bridge.amount;
        return amount - _goneFromCore(_spot(), amount);
    }

    function _unaccounted() private view returns (uint256) {
        uint256 accounted = cash + queue.pendingDepositAssets + queue.claimableAssets;
        uint256 balance = USDC.balanceOf(address(this));
        return balance > accounted ? balance - accounted : 0;
    }

    /// @dev One step per call, sized from a fresh reading, and never two moves that touch the same balance
    ///      on HyperCore before the first has been applied there. Being short here by less than can be
    ///      brought back is no reason to leave the spot balance out of the margin.
    function _rebalance(CoreReader.Account memory account) private {
        if (bridge.direction != BridgeLedger.Direction.None || _coreMovePending()) return;
        uint256 wanted = _cashWanted(account);
        if (cash < wanted && _pull(wanted - cash, account)) return;
        uint256 excess = Math.saturatingSub(cash, wanted);
        if (phase == Phase.Open && excess >= MIN_TO_CORE && CoreReader.coreUserExists(address(this))) {
            return _push(excess);
        }
        uint256 spare = _spareSpot();
        if (spare < MIN_MOVE) return;
        _awaitSpot(_spot() - spare * SPOT_UNITS_PER_USDC_UNIT, true);
        CoreActions.moveUsdToPerp(SafeCast.toUint64(spare));
    }

    /// @dev A move between margin and spot counts as applied when the spot balance shows it, or after the
    ///      time any transfer is given. Until then nothing else is sized. A return worked out from a
    ///      balance that a move is about to empty is dropped by HyperCore, and the balance going down
    ///      would make it look sent: it would be waited for until it is given up for lost.
    function _coreMovePending() private view returns (bool) {
        // forge-lint: disable-next-line(block-timestamp)
        if (block.timestamp >= lastCoreMoveAt + BridgeLedger.TIMEOUT) return false;
        uint256 spot = _spot();
        return spotFalls ? spot > spotAwaited : spot < spotAwaited;
    }

    function _awaitSpot(uint256 spot, bool falls) private {
        lastCoreMoveAt = SafeCast.toUint64(block.timestamp);
        spotAwaited = SafeCast.toUint64(spot);
        spotFalls = falls;
    }

    /// @dev A vault that no longer trades wants everything here, for whoever is leaving. The buffer is a
    ///      part of what stays, as the limits on the orders are: it is money that can leave at once, after
    ///      a position was sized, and counted on the whole vault it could be most of what stays.
    function _cashWanted(CoreReader.Account memory account) private view returns (uint256) {
        if (phase > Phase.ReduceOnly) return type(uint256).max;
        uint256 queued = _valueOfUp(queue.escrowedShares, lastPrice);
        uint256 staying = Math.saturatingSub(_flooredNet(account), queued);
        return _debts() + queued + staying * config().exitBufferBps / BPS;
    }

    /// @dev One move at a time, so the spot balance tells without doubt whether a return left, and each
    ///      sized from what HyperCore shows at this moment, because an action for more than is there
    ///      fails there without a word. The larger part goes first: what the spot balance has comes now,
    ///      unless more than that is still to come out of the margin. A dollar sent to the spot balance
    ///      by someone else then rides along with the rest, and is not all that each call brings.
    function _pull(uint256 need, CoreReader.Account memory account) private returns (bool moved) {
        uint256 fromSpot = Math.min(Math.min(need, _spareSpot()), _freeOnCore(account));
        uint256 fromMargin = Math.min(need - fromSpot, _freeMargin(account));
        if (Math.max(fromSpot, fromMargin) < MIN_MOVE) return false;
        if (fromMargin > fromSpot) {
            _awaitSpot(_spot() + fromMargin * SPOT_UNITS_PER_USDC_UNIT, false);
            CoreActions.moveUsdToSpot(SafeCast.toUint64(fromMargin));
            return true;
        }
        spotBeforeReturn = _spot();
        // The move that filled the spot balance has been applied, and the return now takes the balance
        // below what that move was awaited at: left standing, it would read as not applied for a minute.
        lastCoreMoveAt = 0;
        bridge.start(BridgeLedger.Direction.ToEvm, fromSpot, _unaccounted());
        CoreActions.sendUsdcToEvm(SafeCast.toUint64(fromSpot * SPOT_UNITS_PER_USDC_UNIT));
        return true;
    }

    /// @dev A deposit wallet that refuses must not stop a settlement: the USDC stays here, counted as before.
    ///      The books change only once the wallet has taken it. Every way into this contract that moves
    ///      money is closed while this runs, so the order is no opening.
    function _push(uint256 amount) private {
        uint256 baseline = _spot();
        USDC.forceApprove(address(CORE_DEPOSIT), amount);
        // forge-lint: disable-next-line(reentrancy-no-eth)
        try CORE_DEPOSIT.deposit(amount, SPOT_DEX) {
            cash -= amount;
            bridge.start(BridgeLedger.Direction.ToCore, amount * SPOT_UNITS_PER_USDC_UNIT, baseline);
        } catch {
            USDC.forceApprove(address(CORE_DEPOSIT), 0);
        }
    }

    function _spot() private view returns (uint64) {
        return CoreReader.spotUsdc(address(this));
    }

    function _spareSpot() private view returns (uint256) {
        uint256 spot = _spot();
        return spot > SPOT_RESERVE ? (spot - SPOT_RESERVE) / SPOT_UNITS_PER_USDC_UNIT : 0;
    }

    /// @dev What the margin can give, with HyperCore's own limit too.
    function _freeMargin(CoreReader.Account memory account) private view returns (uint256) {
        uint256 free = Math.saturatingSub(_freeOnCore(account), _spot() / SPOT_UNITS_PER_USDC_UNIT);
        return Math.min(free, CoreReader.withdrawable(address(this)));
    }

    /// @dev Nothing leaves HyperCore, margin or spot balance, below what the positions need at the vault's
    ///      own leverage ceiling: paying those who leave must not push those who stay past it. Orders on
    ///      their way count as positions, or money would leave in the block of an order sized on it.
    ///      A closed vault keeps nothing back for a position under the smallest order: it may never close,
    ///      and at a low ceiling it would hold more than a closed vault may leave behind.
    function _freeOnCore(CoreReader.Account memory account) private view returns (uint256) {
        uint256 exposure = account.openNotionalUsd + risk.pendingNotionalUsd();
        if (phase == Phase.Closed) exposure -= account.dustNotionalUsd;
        uint256 needed = Math.mulDiv(exposure, BPS, config().rules.maxLeverageBps, Math.Rounding.Ceil);
        return RiskLib.flooredEquityUsd(account.equityUsd - SafeCast.toInt256(needed));
    }

    /// @dev No fee for as long as a vault that hit its limit is closing its positions. Not only for the
    ///      24 hours before it may reopen: the USDC comes back as positions are closed, and nobody is paid
    ///      to close them, so a deadline would charge whoever waited for money that had not arrived.
    function _exitFee(uint256 gross) private view returns (uint256) {
        if (phase == Phase.Unwinding) return 0;
        return Math.mulDiv(gross, config().exitFeeBps, BPS, Math.Rounding.Ceil);
    }
}
