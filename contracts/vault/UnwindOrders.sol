// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {SafeCast} from "@openzeppelin/contracts/utils/math/SafeCast.sol";
import {RiskLib} from "../risk/RiskLib.sol";

/// @title UnwindOrders
/// @notice Builds the order that closes a slice of a position when nobody is there to choose a price.
/// @dev The limit sits at the far edge of the vault's own price band: an IOC order fills at the best prices
///      in the book and stops there, so the edge is only the worst price the vault accepts.
library UnwindOrders {
    uint256 private constant BPS = 10_000;
    uint8 private constant ORDER_DECIMALS = 8;
    uint8 private constant PRICE_DECIMALS = 6;

    /// @dev HyperCore refuses a price with more than five significant figures.
    uint256 private constant FIVE_FIGURES = 100_000;

    /// @notice A reduce-only order against `szi`, worth `sliceUsd` at the oracle price or one lot more.
    /// @dev Rounded up to whole lots: rounded down, an order for the smallest value HyperCore takes would
    ///      come out under it wherever a lot is worth more than a dollar, and be dropped there.
    function closing(uint32 perp, uint8 szDecimals, int64 szi, uint64 oraclePx, uint256 bandBps, uint256 sliceUsd)
        internal
        pure
        returns (RiskLib.Order memory order)
    {
        uint256 lots = Math.min(RiskLib.absoluteSize(szi), Math.ceilDiv(sliceUsd, oraclePx));
        order.perp = perp;
        order.isBuy = szi < 0;
        order.reduceOnly = true;
        order.sz = SafeCast.toUint64(lots * 10 ** (ORDER_DECIMALS - szDecimals));
        order.limitPx = edgePx(oraclePx, szDecimals, bandBps, order.isBuy);
    }

    /// @notice The worst price inside the band, on a tick HyperCore accepts.
    /// @dev Rounded towards the oracle, so the price never leaves the band.
    function edgePx(uint64 oraclePx, uint8 szDecimals, uint256 bandBps, bool isBuy) internal pure returns (uint64) {
        uint256 tick = 10 ** (ORDER_DECIMALS - PRICE_DECIMALS + szDecimals);
        uint256 edgeTimesBps = uint256(oraclePx) * tick * (isBuy ? BPS + bandBps : BPS - bandBps);
        uint256 step = stepOf(edgeTimesBps / BPS, tick);
        uint256 steps = isBuy ? edgeTimesBps / (BPS * step) : Math.ceilDiv(edgeTimesBps, BPS * step);
        return SafeCast.toUint64(steps * step);
    }

    function stepOf(uint256 px, uint256 tick) private pure returns (uint256 step) {
        step = tick;
        while (px / step >= FIVE_FIGURES) step *= 10;
    }
}
