// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {SafeCast} from "@openzeppelin/contracts/utils/math/SafeCast.sol";

interface ICoreWriter {
    function sendRawAction(bytes calldata data) external;
}

interface ICoreDepositWallet {
    function deposit(uint256 amount, uint32 destinationDex) external;
}

/// @dev The Elysium bridge inbox on HyperEVM (Arbitrum Orbit, native-token inbox). `depositEth` is left out
///      on purpose: it credits a contract's deposit to an alias of the contract, which nobody controls.
interface IInbox {
    function createRetryableTicket(
        address to,
        uint256 l2CallValue,
        uint256 maxSubmissionCost,
        address excessFeeRefundAddress,
        address callValueRefundAddress,
        uint256 gasLimit,
        uint256 maxFeePerGas,
        bytes calldata data
    ) external payable returns (uint256);

    function calculateRetryableSubmissionFee(uint256 dataLength, uint256 baseFee) external view returns (uint256);
}

/// @title BuybackActions
/// @notice The only two HyperCore actions the sender can build: a spot IOC buy and a HYPE transfer to HyperEVM.
/// @dev Nothing here takes raw bytes or an action number, so no caller can reach another action. Action 9
///      (register an agent key) would hand the account to whoever sent it.
library BuybackActions {
    ICoreWriter internal constant CORE_WRITER = ICoreWriter(0x3333333333333333333333333333333333333333);

    /// @dev HyperCore turns a HYPE transfer to this address into native HYPE for the sender on HyperEVM.
    address internal constant HYPE_SYSTEM_ADDRESS = 0x2222222222222222222222222222222222222222;

    uint8 private constant ENCODING_VERSION = 1;
    uint24 private constant LIMIT_ORDER = 1;
    uint24 private constant SEND_ASSET = 13;
    uint8 private constant TIF_IOC = 3;
    uint32 private constant SPOT_DEX = type(uint32).max;
    uint128 private constant NO_CLOID = 0;

    function buySpotIoc(uint32 asset, uint64 limitPx, uint64 sz) internal {
        bytes memory order = abi.encode(asset, true, limitPx, sz, false, TIF_IOC, NO_CLOID);
        CORE_WRITER.sendRawAction(abi.encodePacked(ENCODING_VERSION, LIMIT_ORDER, order));
    }

    function sendHypeToEvm(uint64 hypeToken, uint64 amountWei) internal {
        bytes memory transfer = abi.encode(HYPE_SYSTEM_ADDRESS, address(0), SPOT_DEX, SPOT_DEX, hypeToken, amountWei);
        CORE_WRITER.sendRawAction(abi.encodePacked(ENCODING_VERSION, SEND_ASSET, transfer));
    }
}

/// @title CoreReads
/// @notice The HyperCore reads the sender depends on.
/// @dev A read that fails reverts, and so does one that comes back shorter than its answer: an address with
///      no precompile behind it answers with success and no data, and a read short of gas fails. Treating
///      either as zero would make the sender act on a balance or a price that is not real.
library CoreReads {
    struct PerpAssetInfo {
        string coin;
        uint32 marginTableId;
        uint8 szDecimals;
        uint8 maxLeverage;
        bool onlyIsolated;
    }

    struct SpotInfo {
        string name;
        uint64[2] tokens;
    }

    struct TokenInfo {
        string name;
        uint64[] spots;
        uint64 deployerTradingFeeShare;
        address deployer;
        address evmContract;
        uint8 szDecimals;
        uint8 weiDecimals;
        int8 evmExtraWeiDecimals;
    }

    address internal constant SPOT_BALANCE = 0x0000000000000000000000000000000000000801;
    address internal constant ORACLE_PX = 0x0000000000000000000000000000000000000807;
    address internal constant PERP_ASSET_INFO = 0x000000000000000000000000000000000000080a;
    address internal constant SPOT_INFO = 0x000000000000000000000000000000000000080b;
    address internal constant TOKEN_INFO = 0x000000000000000000000000000000000000080C;
    address internal constant CORE_USER_EXISTS = 0x0000000000000000000000000000000000000810;

    uint256 private constant WORD = 32;

    error ReadFailed(address precompile);

    /// @notice What the account can spend of a token on spot, in the token's HyperCore units.
    function spotAvailable(address user, uint64 token) internal view returns (uint64) {
        bytes memory output = read(SPOT_BALANCE, abi.encode(user, token), 3 * WORD);
        (uint64 total, uint64 hold,) = abi.decode(output, (uint64, uint64, uint64));
        return total - hold;
    }

    function oraclePx(uint32 perp) internal view returns (uint64) {
        return abi.decode(read(ORACLE_PX, abi.encode(perp), WORD), (uint64));
    }

    function userExists(address user) internal view returns (bool) {
        return abi.decode(read(CORE_USER_EXISTS, abi.encode(user), WORD), (bool));
    }

    function perpAssetInfo(uint32 perp) internal view returns (PerpAssetInfo memory) {
        return abi.decode(read(PERP_ASSET_INFO, abi.encode(perp), WORD), (PerpAssetInfo));
    }

    function spotInfo(uint32 spot) internal view returns (SpotInfo memory) {
        return abi.decode(read(SPOT_INFO, abi.encode(spot), WORD), (SpotInfo));
    }

    function tokenInfo(uint64 token) internal view returns (TokenInfo memory) {
        return abi.decode(read(TOKEN_INFO, abi.encode(token), WORD), (TokenInfo));
    }

    function read(address precompile, bytes memory input, uint256 minLength) private view returns (bytes memory) {
        (bool ok, bytes memory output) = precompile.staticcall(input);
        if (!ok || output.length < minLength) revert ReadFailed(precompile);
        return output;
    }
}

/// @title BuybackSender
/// @notice Turns the buyback's USDC into HYPE on HyperCore and sends it to the burner on Elysium.
/// @dev No owner. Anyone calls the steps, each in its own transaction:
///      1. `depositUsdc`: USDC from HyperEVM to the sender's spot account on HyperCore.
///      2. `buyHype`: a spot IOC order, HYPE for USDC.
///      3. `returnHype`, then `sendToBurner`: HYPE back to HyperEVM, and from there over the bridge. They are
///         two calls because HyperCore delivers the HYPE in a later block.
///
///      Every step acts on the balance it reads at that moment and keeps no count of what it moved. A step
///      called early, twice or out of order finds nothing to move, or moves what is really there.
///
///      The two steps that send a HyperCore action wait a minute before sending another of the same kind:
///      that is the time HyperCore is given to show the first one in the balances. The steps do not wait for
///      each other, so nobody can hold one back by calling another with a dust amount.
///
///      The burner may be left unset at deployment, so the vaults can go live before $TALON is launched.
///      The treasury then sets it once, and never again. Until it is set the HYPE stays here: nothing is
///      sent anywhere, and the treasury's way out does not open, because a send that was never tried is
///      not a send the bridge refused.
contract BuybackSender {
    using SafeERC20 for IERC20;

    /// @dev `hypeCoreReserve` is the HYPE left on HyperCore to pay for the transfer back, in HyperCore units.
    ///      `l2GasLimit` and `l2MaxFeePerGas` pay for the ticket's execution on Elysium; what is not spent
    ///      there is refunded to the burner.
    struct Config {
        IERC20 usdc;
        ICoreDepositWallet coreDepositWallet;
        IInbox inbox;
        address burner;
        address treasury;
        uint64 hypeToken;
        uint32 hypeSpot;
        uint32 hypePerp;
        uint64 hypeCoreReserve;
        uint256 l2GasLimit;
        uint256 l2MaxFeePerGas;
    }

    uint256 public constant MAX_BUY_USD = 1_000;
    uint256 public constant MAX_PREMIUM_BPS = 50;
    uint256 public constant BUY_INTERVAL = 1 minutes;
    uint256 public constant RETURN_INTERVAL = 1 minutes;
    uint256 public constant EXIT_DELAY = 30 days;

    uint256 private constant BPS = 10_000;
    uint64 private constant USDC_TOKEN = 0;
    uint32 private constant SPOT_DEX = type(uint32).max;
    uint32 private constant SPOT_ASSET_OFFSET = 10_000;
    uint256 private constant SIX_FIGURES = 100_000;

    /// @dev An order's price and size both have 8 decimals, so their product has 16.
    uint8 private constant ORDER_DECIMALS = 8;
    uint8 private constant PERP_PRICE_DECIMALS = 6;
    uint256 private constant ORDER_VALUE_UNIT = 1e16;

    IERC20 public immutable usdc;
    ICoreDepositWallet public immutable coreDepositWallet;
    IInbox public immutable inbox;
    /// @notice Where the HYPE goes on Elysium. Zero until the treasury sets it, once.
    address public burner;
    address public immutable treasury;
    uint64 public immutable hypeToken;
    uint32 public immutable hypeSpot;
    uint32 public immutable hypePerp;
    uint64 public immutable hypeCoreReserve;
    uint256 public immutable l2GasLimit;
    uint256 public immutable l2MaxFeePerGas;

    /// @dev Read from HyperCore at deployment: an oracle price times `priceScale` is an order price, and
    ///      order prices and sizes are whole multiples of `priceTick` and `lotSize`.
    uint256 public immutable priceScale;
    uint256 public immutable priceTick;
    uint256 public immutable lotSize;
    uint256 public immutable usdcCoreUnit;

    uint256 public lastBuyAt;
    uint256 public lastReturnAt;

    /// @notice When the first bridge send failed since the last one the bridge accepted. Zero if none did.
    uint256 public failedSince;

    event UsdcDeposited(uint256 amount);
    event BuySent(uint64 limitPx, uint64 sz);
    event HypeReturnSent(uint64 amountWei);
    event SendAccepted(uint256 indexed ticketId, uint256 value);
    event SendFailed(uint256 balance, uint256 failedSince);
    event ExitedToTreasury(address indexed asset, uint256 amount);
    event BurnerSet(address indexed burner);

    error ZeroAddress();
    error NoCodeAt(address target);
    error BurnerHasCodeHere();
    error SpotIsNotHypeForUsdc(uint32 spot);
    error PerpIsNotHype(uint32 perp);
    error CoreAccountNotActive();
    error NothingToDeposit();
    error BuyTooSoon(uint256 allowedAt);
    error ReferencePriceIsZero();
    error NothingToBuy(uint256 usdcCore);
    error ReturnPending(uint256 allowedAt);
    error NothingToReturn(uint256 hypeCore);
    error NothingToSend(uint256 balance, uint256 fees);
    error ExitClosed(uint256 failedSince);
    error TreasuryRefusedHype();
    error BurnerNotSet();
    error BurnerAlreadySet(address burner);
    error NotTreasury();

    constructor(Config memory config) {
        (uint8 hypeSzDecimals, uint8 perpSzDecimals) = _requireDeployable(config);
        usdc = config.usdc;
        coreDepositWallet = config.coreDepositWallet;
        inbox = config.inbox;
        burner = config.burner;
        treasury = config.treasury;
        hypeToken = config.hypeToken;
        hypeSpot = config.hypeSpot;
        hypePerp = config.hypePerp;
        hypeCoreReserve = config.hypeCoreReserve;
        l2GasLimit = config.l2GasLimit;
        l2MaxFeePerGas = config.l2MaxFeePerGas;
        priceScale = 10 ** (ORDER_DECIMALS - PERP_PRICE_DECIMALS + perpSzDecimals);
        priceTick = 10 ** hypeSzDecimals;
        lotSize = 10 ** (ORDER_DECIMALS - hypeSzDecimals);
        usdcCoreUnit = 10 ** CoreReads.tokenInfo(USDC_TOKEN).weiDecimals;
    }

    /// @dev HYPE comes back from HyperCore as a plain transfer of native HYPE.
    receive() external payable {}

    /// @notice Sets the burner on Elysium. Only the treasury, and only once.
    /// @dev For a deployment made before the token existed. The same checks as at deployment apply.
    function setBurner(address burner_) external {
        if (msg.sender != treasury) revert NotTreasury();
        if (burner != address(0)) revert BurnerAlreadySet(burner);
        _requireBurner(burner_);
        burner = burner_;
        emit BurnerSet(burner_);
    }

    // ───────────────────────── Step 1: USDC to HyperCore ─────────────────────────

    /// @notice Sends all the USDC held here to the sender's spot account on HyperCore.
    /// @dev A deposit to an account HyperCore does not know yet can be lost, so the account has to exist.
    function depositUsdc() external {
        if (!CoreReads.userExists(address(this))) revert CoreAccountNotActive();
        uint256 amount = usdc.balanceOf(address(this));
        if (amount == 0) revert NothingToDeposit();

        usdc.forceApprove(address(coreDepositWallet), amount);
        coreDepositWallet.deposit(amount, SPOT_DEX);
        emit UsdcDeposited(amount);
    }

    // ───────────────────────── Step 2: buy HYPE ─────────────────────────

    /// @notice Buys HYPE with the USDC on HyperCore: at most US$ 1,000 a call, one call a minute.
    /// @dev The caller chooses nothing. The price limit is the highest the rule allows and the size is the
    ///      largest the balance pays for at that limit, so the order cannot be made to miss on purpose and
    ///      cannot spend more than the cap. An IOC order still fills at the best prices in the book first.
    function buyHype() external {
        uint256 allowedAt = lastBuyAt + BUY_INTERVAL;
        // A minute is far wider than any drift a validator could add to the timestamp.
        // forge-lint: disable-next-line(block-timestamp)
        if (block.timestamp < allowedAt) revert BuyTooSoon(allowedAt);
        uint64 usdcCore = CoreReads.spotAvailable(address(this), USDC_TOKEN);
        (uint64 limitPx, uint64 sz) = _order(usdcCore);
        if (sz == 0) revert NothingToBuy(usdcCore);

        lastBuyAt = block.timestamp;
        BuybackActions.buySpotIoc(SPOT_ASSET_OFFSET + hypeSpot, limitPx, sz);
        emit BuySent(limitPx, sz);
    }

    /// @notice The order the next `buyHype` would send, from the oracle price and the USDC on HyperCore.
    function quoteBuy() external view returns (uint64 limitPx, uint64 sz) {
        return _order(CoreReads.spotAvailable(address(this), USDC_TOKEN));
    }

    /// @dev The size is rounded down to whole lots, so size times limit never passes the budget.
    function _order(uint256 usdcCore) private view returns (uint64 limitPx, uint64 sz) {
        limitPx = buyLimitPx();
        uint256 budget = Math.min(usdcCore, MAX_BUY_USD * usdcCoreUnit);
        uint256 size = budget * ORDER_VALUE_UNIT / (uint256(limitPx) * usdcCoreUnit);
        sz = SafeCast.toUint64(size / lotSize * lotSize);
    }

    /// @notice The oracle price of HYPE plus 0.5%, rounded down to a price HyperCore accepts.
    function buyLimitPx() public view returns (uint64) {
        uint256 ceiling = CoreReads.oraclePx(hypePerp) * priceScale * (BPS + MAX_PREMIUM_BPS) / BPS;
        uint256 limitPx = _floorToTick(ceiling);
        if (limitPx == 0) revert ReferencePriceIsZero();
        return SafeCast.toUint64(limitPx);
    }

    /// @dev HyperCore refuses a price with more than five significant figures or finer than the pair's tick.
    function _floorToTick(uint256 px) private view returns (uint256) {
        uint256 unit = priceTick;
        while (px / unit >= SIX_FIGURES) unit *= 10;
        return px / unit * unit;
    }

    // ───────────────────────── Step 3: HYPE back and over the bridge ─────────────────────────

    /// @notice Asks HyperCore to send the HYPE it holds for the sender back to HyperEVM.
    function returnHype() external {
        uint256 allowedAt = lastReturnAt + RETURN_INTERVAL;
        // A minute is far wider than any drift a validator could add to the timestamp.
        // forge-lint: disable-next-line(block-timestamp)
        if (block.timestamp < allowedAt) revert ReturnPending(allowedAt);
        uint64 hypeCore = CoreReads.spotAvailable(address(this), hypeToken);
        if (hypeCore <= hypeCoreReserve) revert NothingToReturn(hypeCore);

        lastReturnAt = block.timestamp;
        uint64 amountWei = hypeCore - hypeCoreReserve;
        BuybackActions.sendHypeToEvm(hypeToken, amountWei);
        emit HypeReturnSent(amountWei);
    }

    /// @notice Sends all the HYPE held here to the burner on Elysium.
    /// @dev A send the bridge refuses does not revert: it starts the 30 days of `exitHypeToTreasury`, and
    ///      the first send the bridge accepts after that ends them. A balance that does not cover the fees
    ///      is not a failed send, or one unit of dust would be enough to start the clock.
    function sendToBurner() external {
        if (burner == address(0)) revert BurnerNotSet();
        uint256 balance = address(this).balance;
        uint256 submissionCost = _quoteSubmission();
        uint256 fees = submissionCost + l2GasLimit * l2MaxFeePerGas;
        if (balance <= fees) revert NothingToSend(balance, fees);

        if (_createTicket(balance, balance - fees, submissionCost)) {
            failedSince = 0;
            return;
        }
        if (failedSince == 0) failedSince = block.timestamp;
        emit SendFailed(balance, failedSince);
    }

    /// @dev A bridge that cannot quote is not asked twice: the ticket goes with no submission cost, and
    ///      the bridge refusing it is what counts as the failed send.
    function _quoteSubmission() private view returns (uint256) {
        try inbox.calculateRetryableSubmissionFee(0, block.basefee) returns (uint256 cost) {
            return cost;
        } catch {
            return 0;
        }
    }

    /// @dev The destination and both refunds are the burner, and there is no calldata: anything the bridge
    ///      credited to this contract's own address on Elysium would land on an alias nobody controls.
    function _createTicket(uint256 total, uint256 value, uint256 submissionCost) private returns (bool) {
        // forgefmt: disable-next-item
        try inbox.createRetryableTicket{value: total}(
            burner, value, submissionCost, burner, burner, l2GasLimit, l2MaxFeePerGas, ""
        ) returns (uint256 ticketId) {
            emit SendAccepted(ticketId, value);
            return true;
        } catch {
            return false;
        }
    }

    // ───────────────────────── Way out: 30 days without the bridge ─────────────────────────

    /// @notice Sends the HYPE held here to the treasury, once the bridge has refused sends for 30 days.
    function exitHypeToTreasury() external {
        _requireExitOpen();
        uint256 amount = address(this).balance;
        (bool sent,) = treasury.call{value: amount}("");
        if (!sent) revert TreasuryRefusedHype();
        emit ExitedToTreasury(address(0), amount);
    }

    /// @notice Sends the USDC held here to the treasury, once the bridge has refused sends for 30 days.
    function exitUsdcToTreasury() external {
        _requireExitOpen();
        uint256 amount = usdc.balanceOf(address(this));
        usdc.safeTransfer(treasury, amount);
        emit ExitedToTreasury(address(usdc), amount);
    }

    /// @dev Only the first failure starts the clock, so failing a send again cannot push the exit away.
    function _requireExitOpen() private view {
        // Thirty days are far wider than any drift a validator could add to the timestamp.
        // forge-lint: disable-next-line(block-timestamp)
        if (failedSince == 0 || block.timestamp < failedSince + EXIT_DELAY) revert ExitClosed(failedSince);
    }

    // ───────────────────────── Deployment checks ─────────────────────────

    /// @dev The burner may be zero here (set later with `setBurner`). A burner that is given is checked:
    ///      the bridge rewrites a refund address that has code on HyperEVM, so such a burner is refused.
    ///      The sender's own address has no code yet while this runs, so it is refused by name: the same
    ///      deployer and nonce on the two networks would give the burner and the sender one address.
    ///      The market indexes are checked against HyperCore, so a wrong one cannot be deployed.
    function _requireDeployable(Config memory config)
        private
        view
        returns (uint8 hypeSzDecimals, uint8 perpSzDecimals)
    {
        _requireAddresses(config);
        uint64[2] memory pair = CoreReads.spotInfo(config.hypeSpot).tokens;
        if (pair[0] != config.hypeToken || pair[1] != USDC_TOKEN) revert SpotIsNotHypeForUsdc(config.hypeSpot);

        CoreReads.TokenInfo memory hype = CoreReads.tokenInfo(config.hypeToken);
        CoreReads.PerpAssetInfo memory perp = CoreReads.perpAssetInfo(config.hypePerp);
        if (keccak256(bytes(perp.coin)) != keccak256(bytes(hype.name))) revert PerpIsNotHype(config.hypePerp);
        return (hype.szDecimals, perp.szDecimals);
    }

    function _requireAddresses(Config memory config) private view {
        _requireContract(address(config.usdc));
        _requireContract(address(config.coreDepositWallet));
        _requireContract(address(config.inbox));
        if (config.treasury == address(0)) revert ZeroAddress();
        if (config.burner != address(0)) _requireBurner(config.burner);
    }

    function _requireBurner(address burner_) private view {
        if (burner_ == address(0)) revert ZeroAddress();
        if (burner_.code.length != 0 || burner_ == address(this)) revert BurnerHasCodeHere();
    }

    /// @dev With an inbox that has no code every send would revert before it could be recorded as failed,
    ///      and the way out to the treasury would never open.
    function _requireContract(address target) private view {
        if (target == address(0)) revert ZeroAddress();
        if (target.code.length == 0) revert NoCodeAt(target);
    }
}
