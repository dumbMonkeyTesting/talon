// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";

/// @title BridgeLedger
/// @notice The one USDC transfer a vault may have on its way between HyperEVM and HyperCore.
/// @dev Bookkeeping only. HyperCore actions fail in silence, and a transfer takes a moment to land, so a
///      transfer is written down when it is sent and settled later against a reading of the destination:
///      the vault's uncounted USDC on HyperEVM for a return, its spot USDC on HyperCore for a deposit.
///
///      One at a time (threat D5). It has arrived when the reading has grown by at least the amount; the
///      vault then counts exactly the amount, never the reading, so whatever anyone sends on top stays
///      uncounted (threats B3 and B5).
///
///      How long it is waited for depends on whether the money left where it was. A transfer that never
///      left has failed after a minute: the money is still counted where it is, and the slot is free
///      again. One that left and has not shown up is on neither side, and nobody can tell late from lost:
///      it stays pending, and the vault sets no price meanwhile, until it shows up or a whole period
///      between settlements has gone by. Only then is it given up for lost.
///
///      A return that is given up and lands after all is not lost: its amount stays written off, out of
///      the vault's worth, and the vault's uncounted USDC can be counted up to that much, and no more.
library BridgeLedger {
    /// @dev Forty times the delay measured on mainnet, and enough for a transaction in a big block.
    uint256 internal constant TIMEOUT = 1 minutes;

    /// @dev The time between two settlements. Waiting can be undone and giving up money that was only
    ///      late cannot, so a transfer that left is given up only after both: the blocks, which a halted
    ///      network does not produce, and the time, which faster blocks do not shorten.
    uint256 internal constant LOST_AFTER = 8 hours;
    uint256 internal constant LOST_AFTER_BLOCKS = 28_800;

    enum Direction {
        None,
        ToCore,
        ToEvm
    }

    /// @dev `Overdue` is still pending: it left, has not shown up after the time any transfer takes, and
    ///      is not given up yet.
    enum Status {
        Idle,
        Pending,
        Overdue,
        Arrived,
        Expired
    }

    struct Ledger {
        Direction direction;
        uint256 amount;
        uint256 baseline;
        uint256 sentAt;
        uint256 sentBlock;
        uint256 writtenOff;
    }

    error TransferPending();
    error DirectionIsNone();
    error AmountIsZero();

    /// @notice Writes down a transfer that is being sent now. `baseline` is the reading before it.
    function start(Ledger storage ledger, Direction direction, uint256 amount, uint256 baseline) internal {
        if (ledger.direction != Direction.None) revert TransferPending();
        if (direction == Direction.None) revert DirectionIsNone();
        if (amount == 0) revert AmountIsZero();
        ledger.direction = direction;
        ledger.amount = amount;
        ledger.baseline = baseline;
        ledger.sentAt = block.timestamp;
        ledger.sentBlock = block.number;
    }

    /// @notice USDC that has left HyperEVM and is not on HyperCore yet. It is part of the vault's value.
    /// @dev A return is not counted here: until HyperCore takes it out, it is still in the account's value
    ///      there, and counting it would count it twice.
    function inTransitToCore(Ledger storage ledger) internal view returns (uint256) {
        return ledger.direction == Direction.ToCore ? ledger.amount : 0;
    }

    /// @notice Where the pending transfer stands against a reading of its destination.
    /// @param left Whether the money is gone from where it was sent from.
    /// @dev Never arrived in the block it was sent in: nothing lands that fast, so that would be someone
    ///      else's money. Arrival is checked before the deadline, so a late landing still counts.
    function status(Ledger storage ledger, uint256 reading, bool left) internal view returns (Status) {
        if (ledger.direction == Direction.None) return Status.Idle;
        uint256 elapsed = block.timestamp - ledger.sentAt;
        // A minute is far wider than any drift a validator could add to the timestamp.
        // forge-lint: disable-next-line(block-timestamp)
        if (elapsed == 0) return Status.Pending;
        if (reading >= ledger.baseline + ledger.amount) return Status.Arrived;
        // forge-lint: disable-next-line(block-timestamp)
        if (elapsed < TIMEOUT) return Status.Pending;
        if (!left) return Status.Expired;
        // forge-lint: disable-next-line(block-timestamp)
        bool lost = elapsed >= LOST_AFTER && block.number >= ledger.sentBlock + LOST_AFTER_BLOCKS;
        return lost ? Status.Expired : Status.Overdue;
    }

    /// @notice Closes the pending transfer if it has arrived or failed, and says how much it was for.
    /// @dev A return given up is written off whole, whether it left or not. It is not forgotten: sent
    ///      late by HyperCore, it would otherwise deliver USDC that nothing here could ever count. A
    ///      deposit given up needs no such note: if it lands, HyperCore shows it in the account.
    function resolve(Ledger storage ledger, uint256 reading, bool left)
        internal
        returns (Status outcome, uint256 amount)
    {
        outcome = status(ledger, reading, left);
        if (outcome < Status.Arrived) return (outcome, 0);
        amount = ledger.amount;
        if (outcome == Status.Expired && ledger.direction == Direction.ToEvm) ledger.writtenOff += amount;
        ledger.direction = Direction.None;
    }

    /// @notice Settles a return that was confirmed by USDC showing up here while HyperCore still shows
    ///         `amount` of it in the account.
    /// @dev That much of what showed up was not this return: it was an older one, given up earlier, and is
    ///      taken off the books as arrived. The part of this return that did not leave is written off in
    ///      its place, in case HyperCore sends it after all.
    function coverUnsent(Ledger storage ledger, uint256 amount) internal {
        ledger.writtenOff = Math.max(ledger.writtenOff, amount);
    }

    /// @notice Counts uncounted USDC on HyperEVM against returns that were given up.
    /// @param surplus The vault's USDC on HyperEVM beyond what it has counted.
    /// @dev Not while a return is pending: what lands then belongs to that return first.
    function absorbLate(Ledger storage ledger, uint256 surplus) internal returns (uint256 credited) {
        if (ledger.direction == Direction.ToEvm) return 0;
        credited = Math.min(surplus, ledger.writtenOff);
        ledger.writtenOff -= credited;
    }
}
