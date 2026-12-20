// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {RiskLib} from "./RiskLib.sol";

/// @title RiskLedger
/// @notice What a vault remembers between orders: the turnover of the current epoch and the orders
///         HyperCore has not shown yet.
/// @dev `RiskLib` decides; this library keeps the counters it decides with, so an order is always checked
///      against the same numbers it is then added to.
///
///      Epochs are fixed: they turn at 00:00, 08:00 and 16:00 UTC, and the turnover starts from zero at
///      each turn. A manager can spend the cap right before a turn and again right after it. That is a
///      known cost of fixed epochs, accepted on 2026-12-09 (threat D10).
///
///      Pending orders: a precompile read shows HyperCore as it was when the block started, and an order
///      sent through CoreWriter runs a little later (0.33 to 0.53 s, measured on mainnet on 2026-12-09).
///      Until the read shows it, an order counts as filled. Nothing on HyperEVM says when that happens, so
///      every order stays pending for at least `PENDING_WINDOW`. A filled order is therefore counted twice
///      for a few seconds, once in the position and once as pending. That is deliberate: it errs toward
///      refusing the next order, never toward letting it through.
library RiskLedger {
    uint256 internal constant EPOCH_LENGTH = 8 hours;

    /// @dev About ten times the measured delay. An order stays pending between one and two windows.
    uint256 internal constant PENDING_WINDOW = 5 seconds;

    /// @dev A sum over the current time slot and the one before it. Slots are `PENDING_WINDOW` long, so an
    ///      amount is kept for at least one window and dropped within two, with no list to walk.
    struct Window {
        uint256 slot;
        uint256 current;
        uint256 previous;
    }

    struct Ledger {
        uint256 turnoverEpoch;
        uint256 turnoverUsd;
        uint256 lastOrderAt;
        Window pendingUsd;
        mapping(uint32 perp => Window) pendingReduce;
    }

    /// @dev What the caller read from HyperCore in this block. `market.szi` is the position as read.
    struct Reading {
        int256 equityUsd;
        uint256 openNotionalUsd;
        RiskLib.Market market;
    }

    /// @notice Checks the order against the vault's rules and, if it passes, counts it.
    /// @dev Reverts with the `RiskLib` error of the first rule the order breaks, and then nothing is counted.
    /// @return notionalUsd The order's size at the oracle price.
    function admit(
        Ledger storage ledger,
        RiskLib.Rules memory rules,
        Reading memory reading,
        RiskLib.Order memory order
    ) internal returns (uint256 notionalUsd) {
        RiskLib.Market memory market = netMarket(ledger, reading.market);
        notionalUsd = RiskLib.checkOrder(rules, bookOf(ledger, reading), market, order);

        addTurnover(ledger, notionalUsd);
        ledger.lastOrderAt = block.timestamp;
        if (order.reduceOnly) {
            add(ledger.pendingReduce[order.perp], RiskLib.orderLots(market, order));
        } else {
            add(ledger.pendingUsd, notionalUsd);
        }
    }

    /// @notice The epoch a timestamp falls in. Epochs turn at 00:00, 08:00 and 16:00 UTC.
    function epochOf(uint256 timestamp) internal pure returns (uint256) {
        return timestamp / EPOCH_LENGTH;
    }

    /// @notice Everything traded in the current epoch, reduce-only orders included.
    function epochTurnoverUsd(Ledger storage ledger) internal view returns (uint256) {
        // An epoch is eight hours long: a validator's drift of a second cannot move an order across it for gain.
        // forge-lint: disable-next-line(block-timestamp)
        return ledger.turnoverEpoch == epochOf(block.timestamp) ? ledger.turnoverUsd : 0;
    }

    /// @notice Orders that open or grow a position and that the position read may not show yet.
    function pendingNotionalUsd(Ledger storage ledger) internal view returns (uint256) {
        return sum(ledger.pendingUsd);
    }

    /// @notice Reduce-only size sent in a market that the position read may not show yet.
    function pendingReduceSz(Ledger storage ledger, uint32 perp) internal view returns (uint256) {
        return sum(ledger.pendingReduce[perp]);
    }

    /// @notice True while any order may still be on its way to HyperCore. An epoch closes only when false.
    function hasPendingOrders(Ledger storage ledger) internal view returns (bool) {
        // Seconds matter here, not block order: the window is far wider than any drift a validator could add.
        // forge-lint: disable-next-line(block-timestamp)
        return slotOf(block.timestamp) <= slotOf(ledger.lastOrderAt) + 1;
    }

    /// @notice A position moved toward zero by the reduce-only size already sent. Never crosses zero.
    /// @dev Without this the same position could back two reduce-only orders, and the second would open
    ///      a position on the other side with no cap applied.
    function netPosition(int64 szi, uint256 pendingReduce) internal pure returns (int64) {
        uint256 size = RiskLib.absoluteSize(szi);
        if (pendingReduce >= size) return 0;
        // Safe casts: `size` is at most 2^63, and the result is no further from zero than `szi` itself.
        // forge-lint: disable-next-line(unsafe-typecast)
        int256 remaining = int256(size - pendingReduce);
        // forge-lint: disable-next-line(unsafe-typecast)
        return int64(szi < 0 ? -remaining : remaining);
    }

    function bookOf(Ledger storage ledger, Reading memory reading) private view returns (RiskLib.Book memory) {
        return RiskLib.Book({
            equityUsd: reading.equityUsd,
            openNotionalUsd: reading.openNotionalUsd,
            pendingNotionalUsd: pendingNotionalUsd(ledger),
            epochTurnoverUsd: epochTurnoverUsd(ledger)
        });
    }

    function netMarket(Ledger storage ledger, RiskLib.Market memory read)
        private
        view
        returns (RiskLib.Market memory market)
    {
        market = RiskLib.Market({
            listed: read.listed,
            perp: read.perp,
            szDecimals: read.szDecimals,
            oraclePx: read.oraclePx,
            szi: netPosition(read.szi, pendingReduceSz(ledger, read.perp))
        });
    }

    function addTurnover(Ledger storage ledger, uint256 notionalUsd) private {
        uint256 epoch = epochOf(block.timestamp);
        if (ledger.turnoverEpoch != epoch) {
            ledger.turnoverEpoch = epoch;
            ledger.turnoverUsd = 0;
        }
        ledger.turnoverUsd += notionalUsd;
    }

    function slotOf(uint256 timestamp) private pure returns (uint256) {
        return timestamp / PENDING_WINDOW;
    }

    function sum(Window storage window) private view returns (uint256) {
        uint256 slot = slotOf(block.timestamp);
        if (window.slot == slot) return window.current + window.previous;
        if (window.slot + 1 == slot) return window.current;
        return 0;
    }

    function add(Window storage window, uint256 amount) private {
        uint256 slot = slotOf(block.timestamp);
        if (window.slot != slot) {
            window.previous = window.slot + 1 == slot ? window.current : 0;
            window.current = 0;
            window.slot = slot;
        }
        window.current += amount;
    }
}
