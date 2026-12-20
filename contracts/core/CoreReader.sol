// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {RiskLib} from "../risk/RiskLib.sol";

/// @title CoreReader
/// @notice Reads a vault's HyperCore account through the precompiles and values it at the oracle price.
/// @dev A wrong read moves the share price, so a read either returns what HyperCore said or reverts.
///      It never falls back to zero or to a stored value (threat B2):
///      - every read gets a fixed amount of gas, and the call reverts if that much is not left, so
///        nobody can starve a read to make it fail;
///      - a failed call and a reply of the wrong length both revert. An address with no precompile
///        answers "success" with nothing in it (seen on testnet, 2026-12-09).
///
///      Units: USD has 6 decimals; spot USDC has 8; `szi * oraclePx` is already USD (see `RiskLib`).
library CoreReader {
    address private constant SPOT_BALANCE = 0x0000000000000000000000000000000000000801;
    address private constant WITHDRAWABLE = 0x0000000000000000000000000000000000000803;
    address private constant MARK_PX = 0x0000000000000000000000000000000000000806;
    address private constant ORACLE_PX = 0x0000000000000000000000000000000000000807;
    address private constant MARGIN_SUMMARY = 0x000000000000000000000000000000000000080F;
    address private constant CORE_USER_EXISTS = 0x0000000000000000000000000000000000000810;
    address private constant POSITION = 0x0000000000000000000000000000000000000813;

    /// @dev A read costs about 3,500 gas; one with a bad input burns all it is given (both measured).
    uint256 internal constant READ_GAS = 60_000;
    /// @dev Enough that `READ_GAS` survives the 63/64 rule with room for the call itself.
    uint256 internal constant READ_GAS_FLOOR = 70_000;

    uint256 internal constant MARKET_COUNT = 6;
    /// @dev A table of markets is one word, 40 bits a market: the perp in 24, the decimals of its size in
    ///      8, the default leverage in 8. A vault reads it on every call, and one word is what fits.
    uint256 internal constant MAX_PERP = type(uint24).max;
    uint256 private constant LISTING_BITS = 40;
    uint256 private constant SZ_DECIMALS_SHIFT = 24;
    uint256 private constant LEVERAGE_SHIFT = 32;
    uint32 private constant PERP_DEX = 0;
    uint64 private constant USDC_TOKEN = 0;
    uint256 private constant SPOT_UNITS_PER_USD_UNIT = 100;

    /// @dev HyperCore drops an order worth less than 10 USD without saying so. Counted market by market:
    ///      two positions under it are no easier to close than one.
    uint256 internal constant SMALLEST_ORDER_USD = 11e6;

    /// @dev One of the factory's six markets. `defaultLeverage` is what HyperCore gives a new account.
    struct Listing {
        uint32 perp;
        uint8 szDecimals;
        uint8 defaultLeverage;
    }

    struct Position {
        int64 szi;
        uint32 leverage;
        bool isIsolated;
    }

    /// @dev `szi` and `oraclePx` follow the order of the listings; `oraclePx` is zero where `szi` is zero,
    ///      because the price of a market the vault is not in is not read.
    ///      `dustNotionalUsd` is the part of `openNotionalUsd` in positions no order may be able to close.
    struct Account {
        int256 equityUsd;
        uint256 openNotionalUsd;
        uint256 dustNotionalUsd;
        bool marginIsDefault;
        int64[6] szi;
        uint64[6] oraclePx;
    }

    error ReadFailed(address precompile);
    error ReadGasTooLow(uint256 gasLeft);
    error OraclePriceIsZero(uint32 perp);

    /// @notice The account valued at the oracle: perp cash, plus positions, plus spot USDC. Signed.
    /// @dev `rawUsd` is deeply negative for a long: it is cash net of what the position cost. Any unsigned
    ///      step before the total would turn a loss into an astronomic gain (threat B1).
    ///      Other spot assets count as zero: anyone can send them to the account (threat B11).
    function readAccount(address user, uint256 table) internal view returns (Account memory account) {
        (uint64 ntlPos, int64 rawUsd) = marginSummary(user);
        // Safe cast: a uint64 divided by 100 always fits.
        // forge-lint: disable-next-line(unsafe-typecast)
        account.equityUsd = int256(rawUsd) + int256(spotUsdc(user) / SPOT_UNITS_PER_USD_UNIT);
        account.marginIsDefault = true;

        bool unread = false;
        uint256 notionalAtMark = 0;
        for (uint256 i; i < MARKET_COUNT; ++i) {
            Listing memory listing = listingAt(table, i);
            (bool ok, Position memory held) = tryPosition(user, listing.perp);
            if (!ok) unread = true;
            if (!ok || held.szi == 0) continue;
            notionalAtMark += addPosition(account, i, listing, held);
        }
        // A market HyperCore no longer answers for is taken as empty only when the markets that did
        // answer explain the whole notional HyperCore reports (threat D7).
        if (unread && notionalAtMark != ntlPos) revert ReadFailed(POSITION);
    }

    /// @notice The table of markets as one word. Each perp has to fit in 24 bits: the factory checks
    ///         before it deploys the vault.
    function pack(Listing[6] memory listings) internal pure returns (uint256 table) {
        for (uint256 i; i < MARKET_COUNT; ++i) {
            uint256 entry = uint256(listings[i].perp) | uint256(listings[i].szDecimals) << SZ_DECIMALS_SHIFT
                | uint256(listings[i].defaultLeverage) << LEVERAGE_SHIFT;
            table |= entry << (i * LISTING_BITS);
        }
    }

    /// @notice Market `index` of a table made by `pack`.
    function listingAt(uint256 table, uint256 index) internal pure returns (Listing memory) {
        uint256 entry = table >> (index * LISTING_BITS);
        // Each cast keeps only the bits of its own field.
        // forge-lint: disable-next-item(unsafe-typecast)
        return Listing(uint32(entry & MAX_PERP), uint8(entry >> SZ_DECIMALS_SHIFT), uint8(entry >> LEVERAGE_SHIFT));
    }

    /// @notice The position in one market. Reverts if HyperCore does not answer.
    function position(address user, uint32 perp) internal view returns (Position memory held) {
        bool ok;
        (ok, held) = tryPosition(user, perp);
        if (!ok) revert ReadFailed(POSITION);
    }

    /// @notice The oracle price of a perp, with `6 - szDecimals` decimals. Never zero.
    function oraclePx(uint32 perp) internal view returns (uint64 px) {
        px = abi.decode(read(ORACLE_PX, abi.encode(perp), 32), (uint64));
        if (px == 0) revert OraclePriceIsZero(perp);
    }

    /// @notice True once the address has an account on HyperCore. Actions sent before that are dropped.
    function coreUserExists(address user) internal view returns (bool) {
        return abi.decode(read(CORE_USER_EXISTS, abi.encode(user), 32), (bool));
    }

    /// @notice USD the account can take out of its perp margin right now, as HyperCore itself counts it.
    function withdrawable(address user) internal view returns (uint64) {
        return abi.decode(read(WITHDRAWABLE, abi.encode(user), 32), (uint64));
    }

    /// @notice Spot USDC of the account, with 8 decimals.
    function spotUsdc(address user) internal view returns (uint64 total) {
        (total,,) = abi.decode(read(SPOT_BALANCE, abi.encode(user, USDC_TOKEN), 96), (uint64, uint64, uint64));
    }

    function marginSummary(address user) private view returns (uint64 ntlPos, int64 rawUsd) {
        bytes memory output = read(MARGIN_SUMMARY, abi.encode(PERP_DEX, user), 128);
        (,, ntlPos, rawUsd) = abi.decode(output, (int64, uint64, uint64, int64));
    }

    function markPx(uint32 perp) private view returns (uint64) {
        return abi.decode(read(MARK_PX, abi.encode(perp), 32), (uint64));
    }

    /// @return notionalAtMark The position's size at the mark price, the unit `ntlPos` is reported in.
    function addPosition(Account memory account, uint256 index, Listing memory listing, Position memory held)
        private
        view
        returns (uint256 notionalAtMark)
    {
        uint64 px = oraclePx(listing.perp);
        account.szi[index] = held.szi;
        account.oraclePx[index] = px;
        account.equityUsd += int256(held.szi) * int256(uint256(px));
        uint256 notional = RiskLib.positionNotionalUsd(held.szi, px);
        account.openNotionalUsd += notional;
        if (notional <= SMALLEST_ORDER_USD) account.dustNotionalUsd += notional;
        if (held.leverage != listing.defaultLeverage || held.isIsolated) account.marginIsDefault = false;
        return RiskLib.positionNotionalUsd(held.szi, markPx(listing.perp));
    }

    function tryPosition(address user, uint32 perp) private view returns (bool ok, Position memory held) {
        bytes memory output;
        (ok, output) = tryRead(POSITION, abi.encode(user, perp), 160);
        if (!ok) return (false, held);
        (held.szi,,, held.leverage, held.isIsolated) = abi.decode(output, (int64, uint64, int64, uint32, bool));
    }

    function read(address precompile, bytes memory input, uint256 length) private view returns (bytes memory output) {
        bool ok;
        (ok, output) = tryRead(precompile, input, length);
        if (!ok) revert ReadFailed(precompile);
    }

    function tryRead(address precompile, bytes memory input, uint256 length)
        private
        view
        returns (bool ok, bytes memory output)
    {
        if (gasleft() < READ_GAS_FLOOR) revert ReadGasTooLow(gasleft());
        (ok, output) = precompile.staticcall{gas: READ_GAS}(input);
        ok = ok && output.length == length;
    }
}
