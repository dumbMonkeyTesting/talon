// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Clones} from "@openzeppelin/contracts/proxy/Clones.sol";
import {CoreReader} from "../core/CoreReader.sol";
import {VaultConfig} from "../vault/VaultConfig.sol";
import {TradingVault, ICoreDepositWallet} from "../vault/TradingVault.sol";
import {CapSchedule} from "./CapSchedule.sol";

/// @title VaultFactory
/// @notice Creates vaults, for anyone, and holds the one thing that can change after publication: the
///         deposit ceiling of each vault, which the security address can bring down at once.
/// @dev The factory never holds money and has no say over a vault once it exists. The six markets a
///      manager chooses from, the fee router and the opening time are fixed here for good; a new market
///      means a new factory. It also keeps the name and the ticker each vault was created with, which
///      the vault's share reads from here: nothing can change them.
contract VaultFactory {
    using SafeERC20 for IERC20;
    using CapSchedule for CapSchedule.Brake;

    uint256 public constant MIN_SEED = 10e6;
    /// @notice How far ahead of deployment the opening time may be.
    uint256 public constant MAX_OPEN_DELAY = 30 days;
    uint8 private constant MAX_SZ_DECIMALS = 6;
    uint256 private constant MIN_NAME_LENGTH = 3;
    uint256 private constant MAX_NAME_LENGTH = 32;
    uint256 private constant MIN_TICKER_LENGTH = 2;
    uint256 private constant MAX_TICKER_LENGTH = 8;
    string private constant SYMBOL_PREFIX = "tn";

    TradingVault public immutable IMPLEMENTATION;
    IERC20 public immutable USDC;
    address public immutable SECURITY;
    uint256 public immutable OPEN_AT;

    address[] public vaults;
    mapping(address vault => uint256) public createdAt;
    mapping(address vault => string) public nameOf;
    mapping(address vault => string) public tickerOf;
    mapping(address vault => CapSchedule.Brake) private brakes;

    event VaultCreated(
        address indexed vault,
        address indexed manager,
        VaultConfig.Config config,
        uint256 seedAssets,
        string name,
        string ticker
    );
    event CapLowered(address indexed vault, uint256 newCap);
    event CapRaiseAnnounced(address indexed vault, uint256 newCap, uint256 raiseAt);

    error AddressIsZero();
    error NoCodeAt(address target);
    error OpensTooFarAhead(uint256 openAt);
    error MarketInvalid(uint256 index);
    error ManagerIsNotCaller();
    error SeedTooSmall(uint256 seedAssets);
    error NameInvalid();
    error TickerInvalid();
    error NotSecurity();
    error NotAVault(address vault);

    constructor(
        IERC20 usdc,
        ICoreDepositWallet coreDeposit,
        address feeRouter,
        address security,
        uint256 openAt,
        CoreReader.Listing[6] memory markets
    ) {
        if (address(usdc) == address(0) || address(coreDeposit) == address(0)) revert AddressIsZero();
        if (feeRouter == address(0) || security == address(0)) revert AddressIsZero();
        // Nothing can be fixed after deployment. With no contract at the deposit wallet every settlement that
        // sends USDC to HyperCore reverts, and an opening time typed in milliseconds never comes.
        if (address(usdc).code.length == 0) revert NoCodeAt(address(usdc));
        if (address(coreDeposit).code.length == 0) revert NoCodeAt(address(coreDeposit));
        // forge-lint: disable-next-line(block-timestamp)
        if (openAt > block.timestamp + MAX_OPEN_DELAY) revert OpensTooFarAhead(openAt);
        requireValidMarkets(markets);
        USDC = usdc;
        SECURITY = security;
        OPEN_AT = openAt;
        IMPLEMENTATION = new TradingVault(usdc, coreDeposit, feeRouter, openAt, markets);
    }

    /// @notice Creates a vault run by the caller, with the caller's own deposit in it.
    /// @dev The vault is created, funded and initialized in this one transaction, so nobody can step in
    ///      between. It is not open yet: that takes its account on HyperCore, and a later block.
    /// @param name What the vault is called: 3 to 32 letters and digits, with a single space or hyphen
    ///        only between two of them.
    /// @param ticker 2 to 8 capital letters and digits. The share's symbol is "tn" followed by it. Two
    ///        vaults may share a ticker: what tells them apart is the address.
    function createVault(
        VaultConfig.Config calldata config,
        uint256 seedAssets,
        string calldata name,
        string calldata ticker
    ) external returns (address vault) {
        if (config.manager != msg.sender) revert ManagerIsNotCaller();
        VaultConfig.validate(config);
        if (seedAssets < MIN_SEED) revert SeedTooSmall(seedAssets);
        requireValidName(name);
        requireValidTicker(ticker);
        vault = Clones.cloneWithImmutableArgs(address(IMPLEMENTATION), abi.encode(config));
        createdAt[vault] = block.timestamp;
        nameOf[vault] = name;
        tickerOf[vault] = ticker;
        vaults.push(vault);
        USDC.safeTransferFrom(msg.sender, vault, seedAssets);
        TradingVault(vault).initialize(seedAssets);
        emit VaultCreated(vault, msg.sender, config, seedAssets, name, ticker);
    }

    /// @notice The symbol of a vault's share: "tn" and its ticker.
    function symbolOf(address vault) external view returns (string memory) {
        return string.concat(SYMBOL_PREFIX, tickerOf[vault]);
    }

    /// @notice Brings a vault's deposit ceiling down, at once. With it at or under what the vault holds,
    ///         new deposits are sent back at the next settlement.
    function lowerCap(address vault, uint256 newCap) external {
        requireSecurity();
        brakes[vault].lower(newCap, ageOf(vault));
        emit CapLowered(vault, newCap);
    }

    /// @notice Announces a higher ceiling for a vault that was braked. It takes effect in seven days.
    function announceRaise(address vault, uint256 newCap) external {
        requireSecurity();
        if (createdAt[vault] == 0) revert NotAVault(vault);
        emit CapRaiseAnnounced(vault, newCap, brakes[vault].announceRaise(newCap));
    }

    /// @notice The most a vault may hold right now.
    function depositCap(address vault) external view returns (uint256) {
        return brakes[vault].capOf(ageOf(vault));
    }

    /// @notice A vault's age: counted from its creation, or from the opening time if it was created before.
    function ageOf(address vault) public view returns (uint256) {
        uint256 born = createdAt[vault];
        if (born == 0) revert NotAVault(vault);
        if (born < OPEN_AT) born = OPEN_AT;
        // forge-lint: disable-next-line(block-timestamp)
        return block.timestamp > born ? block.timestamp - born : 0;
    }

    function vaultCount() external view returns (uint256) {
        return vaults.length;
    }

    function requireSecurity() private view {
        if (msg.sender != SECURITY) revert NotSecurity();
    }

    /// @dev Only what cannot be mistaken for another script or for markup: a name is shown by wallets and
    ///      explorers the factory knows nothing about. No period, so a name never reads as a link, and a
    ///      space or a hyphen only between two letters or digits, so it never reads as blank.
    function requireValidName(string calldata name) private pure {
        bytes calldata text = bytes(name);
        if (text.length < MIN_NAME_LENGTH || text.length > MAX_NAME_LENGTH) revert NameInvalid();
        bool afterMark = true;
        for (uint256 i; i < text.length; ++i) {
            bytes1 char = text[i];
            bool mark = char == " " || char == "-";
            bool lower = char >= "a" && char <= "z";
            if (mark ? afterMark : !lower && !isCapitalOrDigit(char)) revert NameInvalid();
            afterMark = mark;
        }
        if (afterMark) revert NameInvalid();
    }

    function requireValidTicker(string calldata ticker) private pure {
        bytes calldata text = bytes(ticker);
        if (text.length < MIN_TICKER_LENGTH || text.length > MAX_TICKER_LENGTH) revert TickerInvalid();
        for (uint256 i; i < text.length; ++i) {
            if (!isCapitalOrDigit(text[i])) revert TickerInvalid();
        }
    }

    function isCapitalOrDigit(bytes1 char) private pure returns (bool) {
        return (char >= "A" && char <= "Z") || (char >= "0" && char <= "9");
    }

    /// @dev The same market listed twice would have its position counted twice in the vault's worth.
    function requireValidMarkets(CoreReader.Listing[6] memory markets) private pure {
        for (uint256 i; i < CoreReader.MARKET_COUNT; ++i) {
            if (markets[i].perp > CoreReader.MAX_PERP) revert MarketInvalid(i);
            if (markets[i].szDecimals > MAX_SZ_DECIMALS || markets[i].defaultLeverage == 0) revert MarketInvalid(i);
            for (uint256 j; j < i; ++j) {
                if (markets[j].perp == markets[i].perp) revert MarketInvalid(i);
            }
        }
    }
}
