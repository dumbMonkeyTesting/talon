// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

/// @title RiskLib
/// @notice The rules a vault is created with, and the check every order passes before it reaches HyperCore.
/// @dev Pure math. The caller reads prices, positions and equity from the HyperCore precompiles and keeps
///      the counters; this library only decides.
///
///      Units, as HyperCore uses them:
///      - USD amounts have 6 decimals.
///      - An order's `limitPx` and `sz` have 8 decimals (CoreWriter action 1).
///      - `oraclePx` (precompile 0x807) has `6 - szDecimals` decimals.
///      - A position's `szi` (precompile 0x813) has `szDecimals` decimals, so `|szi| * oraclePx` is USD.
library RiskLib {
    uint256 internal constant BPS = 10_000;

    uint256 internal constant MIN_PRICE_BAND_BPS = 50;
    uint256 internal constant MAX_PRICE_BAND_BPS = 100;
    uint256 internal constant MAX_LEVERAGE_BPS = 100_000;
    uint256 internal constant MAX_TURNOVER_BPS = 100_000;
    uint256 internal constant MAX_DRAWDOWN_BPS = 2_500;

    uint8 private constant ORDER_DECIMALS = 8;
    uint8 private constant MAX_SZ_DECIMALS = 6;

    /// @dev Leverage and turnover are multiples of the vault's equity: 10_000 is 1x.
    struct Rules {
        uint16 priceBandBps;
        uint16 maxDrawdownBps;
        uint32 maxLeverageBps;
        uint32 maxTurnoverBps;
        uint64 notionalCapUsd;
    }

    /// @dev `listed` is true for a market of the factory's table that the vault chose (any market of the
    ///      table for a forced close); `szDecimals` comes from that table.
    ///      `szi` is the vault's position there, net of the reduce-only orders still on their way to it.
    struct Market {
        bool listed;
        uint32 perp;
        uint8 szDecimals;
        uint64 oraclePx;
        int64 szi;
    }

    struct Order {
        uint32 perp;
        bool isBuy;
        bool reduceOnly;
        uint64 limitPx;
        uint64 sz;
    }

    /// @dev `equityUsd` is signed because HyperCore reports it signed; below zero it counts as zero.
    ///      `pendingNotionalUsd` is everything already sent that the position read does not show yet:
    ///      reads lag behind the orders sent, so pending orders count as filled (see `RiskLedger`).
    struct Book {
        int256 equityUsd;
        uint256 openNotionalUsd;
        uint256 pendingNotionalUsd;
        uint256 epochTurnoverUsd;
    }

    error PriceBandOutOfRange(uint256 priceBandBps);
    error LeverageOutOfRange(uint256 maxLeverageBps);
    error TurnoverOutOfRange(uint256 maxTurnoverBps);
    error DrawdownOutOfRange(uint256 maxDrawdownBps);
    error NotionalCapIsZero();

    error MarketNotAllowed(uint32 perp);
    error MarketDataInvalid(uint8 szDecimals, uint64 oraclePx);
    error SizeNotInLots(uint64 sz, uint256 lot);
    error PriceOutsideBand(uint64 limitPx, uint256 oraclePx, uint256 priceBandBps);
    error NotReducing(uint64 sz, int64 szi);
    error TurnoverCapExceeded(uint256 turnoverUsd, uint256 equityUsd, uint256 maxTurnoverBps);
    error NotionalCapExceeded(uint256 exposureUsd, uint256 notionalCapUsd);
    error LeverageCapExceeded(uint256 exposureUsd, uint256 equityUsd, uint256 maxLeverageBps);

    /// @notice Reverts unless every rule is inside the range the factory allows.
    /// @dev The factory calls this once, at creation. `checkOrder` trusts rules that passed it.
    function validate(Rules memory rules) internal pure {
        if (rules.priceBandBps < MIN_PRICE_BAND_BPS || rules.priceBandBps > MAX_PRICE_BAND_BPS) {
            revert PriceBandOutOfRange(rules.priceBandBps);
        }
        if (rules.maxLeverageBps == 0 || rules.maxLeverageBps > MAX_LEVERAGE_BPS) {
            revert LeverageOutOfRange(rules.maxLeverageBps);
        }
        if (rules.maxTurnoverBps == 0 || rules.maxTurnoverBps > MAX_TURNOVER_BPS) {
            revert TurnoverOutOfRange(rules.maxTurnoverBps);
        }
        if (rules.maxDrawdownBps == 0 || rules.maxDrawdownBps > MAX_DRAWDOWN_BPS) {
            revert DrawdownOutOfRange(rules.maxDrawdownBps);
        }
        if (rules.notionalCapUsd == 0) revert NotionalCapIsZero();
    }

    /// @notice Reverts unless the order is inside every rule of the vault.
    /// @return notionalUsd The order's size at the oracle price. The caller adds it to the pending
    ///         notional and to the epoch's turnover, for reduce-only orders too.
    function checkOrder(Rules memory rules, Book memory book, Market memory market, Order memory order)
        internal
        pure
        returns (uint256 notionalUsd)
    {
        requireAllowedMarket(market, order);
        requirePriceInBand(rules.priceBandBps, market, order);
        notionalUsd = orderNotionalUsd(market, order);

        // An order that only shrinks a position is never held back by a cap: cutting risk must always work.
        if (order.reduceOnly) {
            requireReducing(market, order);
            return notionalUsd;
        }
        requireTurnover(rules, book, notionalUsd);
        requireExposure(rules, book, notionalUsd);
    }

    function requireAllowedMarket(Market memory market, Order memory order) internal pure {
        if (!market.listed || market.perp != order.perp) revert MarketNotAllowed(order.perp);
        if (market.szDecimals > MAX_SZ_DECIMALS || market.oraclePx == 0) {
            revert MarketDataInvalid(market.szDecimals, market.oraclePx);
        }
    }

    /// @notice The limit price has to be within the band around the oracle price, on both sides.
    /// @dev Orders are IOC, so the limit is the worst price the vault can get. The far side is checked too,
    ///      so nobody can send orders that can never fill just to keep notional pending.
    function requirePriceInBand(uint256 priceBandBps, Market memory market, Order memory order) internal pure {
        uint256 oraclePx = uint256(market.oraclePx) * 10 ** (ORDER_DECIMALS - MAX_SZ_DECIMALS + market.szDecimals);
        uint256 limitPx = uint256(order.limitPx) * BPS;
        if (limitPx > oraclePx * (BPS + priceBandBps) || limitPx < oraclePx * (BPS - priceBandBps)) {
            revert PriceOutsideBand(order.limitPx, oraclePx, priceBandBps);
        }
    }

    /// @notice The order's size in USD at the oracle price.
    /// @dev Exact, with no rounding: a size that is not a whole number of lots is rejected.
    function orderNotionalUsd(Market memory market, Order memory order) internal pure returns (uint256) {
        uint256 lot = 10 ** (ORDER_DECIMALS - market.szDecimals);
        if (order.sz == 0 || order.sz % lot != 0) revert SizeNotInLots(order.sz, lot);
        return (order.sz / lot) * market.oraclePx;
    }

    /// @notice A position's size in USD at the oracle price, for longs and shorts alike.
    function positionNotionalUsd(int64 szi, uint64 oraclePx) internal pure returns (uint256) {
        return absoluteSize(szi) * oraclePx;
    }

    /// @notice A reduce-only order has to be against the position and no larger than it.
    /// @dev HyperCore also enforces reduce-only, but the caps are skipped here, so the claim is checked here.
    function requireReducing(Market memory market, Order memory order) internal pure {
        bool against = order.isBuy ? market.szi < 0 : market.szi > 0;
        uint256 size = orderLots(market, order);
        if (!against || size > absoluteSize(market.szi)) revert NotReducing(order.sz, market.szi);
    }

    /// @notice The order's size in the unit HyperCore reports positions in.
    function orderLots(Market memory market, Order memory order) internal pure returns (uint256) {
        return order.sz / 10 ** (ORDER_DECIMALS - market.szDecimals);
    }

    function requireTurnover(Rules memory rules, Book memory book, uint256 notionalUsd) internal pure {
        uint256 equityUsd = flooredEquityUsd(book.equityUsd);
        uint256 turnoverUsd = book.epochTurnoverUsd + notionalUsd;
        if (turnoverUsd * BPS > equityUsd * rules.maxTurnoverBps) {
            revert TurnoverCapExceeded(turnoverUsd, equityUsd, rules.maxTurnoverBps);
        }
    }

    /// @dev Leverage is measured after the fill: an order filled at the edge of the band costs the vault
    ///      `notional * band` at once, so that loss comes off the equity before the cap is applied.
    function requireExposure(Rules memory rules, Book memory book, uint256 notionalUsd) internal pure {
        uint256 exposureUsd = book.openNotionalUsd + book.pendingNotionalUsd + notionalUsd;
        if (exposureUsd > rules.notionalCapUsd) revert NotionalCapExceeded(exposureUsd, rules.notionalCapUsd);

        uint256 equityUsd = flooredEquityUsd(book.equityUsd);
        uint256 worstFillLossUsd = (notionalUsd * rules.priceBandBps + BPS - 1) / BPS;
        uint256 equityAfterUsd = equityUsd > worstFillLossUsd ? equityUsd - worstFillLossUsd : 0;
        if (exposureUsd * BPS > equityAfterUsd * rules.maxLeverageBps) {
            revert LeverageCapExceeded(exposureUsd, equityAfterUsd, rules.maxLeverageBps);
        }
    }

    /// @notice True once the share price is more than `maxDrawdownBps` below its peak.
    /// @dev `maxDrawdownBps` comes from rules that passed `validate`, so it is never above `BPS`.
    function isDrawdownBreached(uint256 sharePrice, uint256 peakSharePrice, uint256 maxDrawdownBps)
        internal
        pure
        returns (bool)
    {
        return sharePrice * BPS < peakSharePrice * (BPS - maxDrawdownBps);
    }

    function flooredEquityUsd(int256 equityUsd) internal pure returns (uint256) {
        // Safe cast: only reached when the value is positive.
        // forge-lint: disable-next-line(unsafe-typecast)
        return equityUsd > 0 ? uint256(equityUsd) : 0;
    }

    function absoluteSize(int64 szi) internal pure returns (uint256) {
        int256 size = szi;
        // Safe cast: widened from int64 first, so the absolute value always fits and is never negative.
        // forge-lint: disable-next-line(unsafe-typecast)
        return uint256(size < 0 ? -size : size);
    }
}
