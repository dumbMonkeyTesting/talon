// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";

/// @title EpochQueue
/// @notice The line of deposits and redemptions of a vault, settled once per epoch at one price.
/// @dev Bookkeeping only: it moves no tokens and reads no prices. The vault tells it what came in, and at
///      each settlement hands it the vault's value and supply; it answers with how many shares to mint
///      and burn and how much to set aside, and afterwards what each person can collect.
///
///      Rounds. The line moves in rounds, and a round is settled exactly once. A request joins the open
///      round until that round's settlement time; from then on it joins the next one, so a request can
///      never be settled at a price its sender could already see (threat C5). A record belongs to one
///      person and one round and is never priced twice (threat C3).
///
///      Settlement costs the same whatever the number of requests: it stores totals, and each person
///      collects their own part of them later (threats D2 and D3).
///
///      Redemptions are paid in proportion when the cash does not cover all of them. What is left of each
///      one joins the next round, on the same footing as the new requests there, and is priced at that
///      round's price (threat A10). Only deposits can be cancelled.
///
///      Every division rounds against the person collecting, so the totals set aside always cover the sum
///      of what is collected (threat B10). The rounding leftovers stay counted as owed and are never
///      paid: at most one unit per person per round.
library EpochQueue {
    uint256 internal constant EPOCH_LENGTH = 8 hours;
    uint256 internal constant CANCEL_CUTOFF = 30 minutes;

    /// @dev A round is settled once the open round has moved past it.
    struct Round {
        uint256 depositRequested;
        uint256 depositAccepted;
        uint256 depositShares;
        uint256 redeemOutstanding;
        uint256 redeemFilled;
        uint256 redeemAssets;
    }

    /// @dev `round` is the next round this position has a part in; rounds before it are already collected.
    struct RedeemPosition {
        uint256 shares;
        uint256 round;
    }

    /// @dev `boundary` is when the open round can be settled. `unpaidShares` are the shares the last
    ///      settlement could not pay, and `unpaidSince` the settlement time of the first round that left
    ///      someone unpaid; it clears only when a settlement pays the whole line.
    struct Queue {
        uint256 round;
        uint256 boundary;
        uint256 unpaidSince;
        uint256 unpaidShares;
        uint256 pendingDepositAssets;
        uint256 claimableAssets;
        uint256 claimableShares;
        uint256 escrowedShares;
        mapping(uint256 round => Round) rounds;
        mapping(address owner => mapping(uint256 round => uint256)) depositOf;
        mapping(address owner => mapping(uint256 round => RedeemPosition)) redeemOf;
    }

    /// @dev `assets` is the vault's value after fees, without the deposits still in line; `supply` is every
    ///      share that exists, the ones waiting to be redeemed included. `virtualShares` is the offset
    ///      that makes the first-depositor attack unprofitable, and is never zero. `depositRoom` is what
    ///      the cap still allows in; `freeAssets` is the cash that can pay redemptions, not counting the
    ///      deposits of this round.
    struct Settlement {
        uint256 assets;
        uint256 supply;
        uint256 virtualShares;
        uint256 depositRoom;
        uint256 freeAssets;
    }

    /// @dev What the vault does after a settlement: keep `depositAccepted` as its own, mint `sharesMinted`
    ///      to itself, burn `sharesBurned` from the shares it holds, and owe `redeemAssets` to the line.
    struct Outcome {
        uint256 depositAccepted;
        uint256 sharesMinted;
        uint256 sharesBurned;
        uint256 redeemAssets;
    }

    error AmountIsZero();
    error CannotOpen();
    error NotOpen();
    error TooEarlyToSettle(uint256 boundary);
    error TooLateToCancel(uint256 cutoff);
    error RoundNotSettled(uint256 round);
    error RoundAlreadySettled(uint256 round);
    error NothingToCollect();

    /// @notice Opens the line, once. The first round can be settled from `firstBoundary` on.
    function open(Queue storage queue, uint256 firstBoundary) internal {
        if (queue.boundary != 0 || firstBoundary == 0) revert CannotOpen();
        queue.boundary = firstBoundary;
    }

    /// @notice The round a request made now joins.
    function targetRound(Queue storage queue) internal view returns (uint256) {
        uint256 boundary = queue.boundary;
        if (boundary == 0) revert NotOpen();
        // forge-lint: disable-next-line(block-timestamp)
        return block.timestamp < boundary ? queue.round : queue.round + 1;
    }

    /// @notice The first epoch turn after `timestamp`. Epochs turn at 00:00, 08:00 and 16:00 UTC.
    function nextBoundary(uint256 timestamp) internal pure returns (uint256) {
        return (timestamp / EPOCH_LENGTH + 1) * EPOCH_LENGTH;
    }

    function requestDeposit(Queue storage queue, address owner, uint256 assets) internal returns (uint256 round) {
        if (assets == 0) revert AmountIsZero();
        round = targetRound(queue);
        queue.depositOf[owner][round] += assets;
        queue.rounds[round].depositRequested += assets;
        queue.pendingDepositAssets += assets;
    }

    /// @notice Takes a deposit back out of the line, whole, until 30 minutes before its settlement time.
    /// @dev The cutoff keeps a deposit from being shown and pulled at the last block (threat C4).
    function cancelDeposit(Queue storage queue, address owner, uint256 round) internal returns (uint256 assets) {
        uint256 cutoff = settlementTime(queue, round) - CANCEL_CUTOFF;
        // forge-lint: disable-next-line(block-timestamp)
        if (block.timestamp >= cutoff) revert TooLateToCancel(cutoff);
        return refundDeposit(queue, owner, round);
    }

    /// @notice Takes a deposit back out of a round not yet settled, with no cutoff.
    /// @dev For a vault that has closed for good and will not settle again.
    function refundDeposit(Queue storage queue, address owner, uint256 round) internal returns (uint256 assets) {
        if (round < queue.round) revert RoundAlreadySettled(round);
        assets = takeDeposit(queue, owner, round);
        queue.rounds[round].depositRequested -= assets;
        queue.pendingDepositAssets -= assets;
    }

    function requestRedeem(Queue storage queue, address owner, uint256 shares) internal returns (uint256 round) {
        if (shares == 0) revert AmountIsZero();
        round = targetRound(queue);
        RedeemPosition storage held = queue.redeemOf[owner][round];
        held.shares += shares;
        held.round = round;
        queue.rounds[round].redeemOutstanding += shares;
        queue.escrowedShares += shares;
    }

    /// @notice Takes what is left of a redemption out of the line and gives the shares back.
    /// @dev For a vault that has closed for good and will not settle again. What the settled rounds paid
    ///      has to be collected first.
    function releaseRedeem(Queue storage queue, address owner, uint256 requestRound) internal returns (uint256 shares) {
        RedeemPosition storage held = queue.redeemOf[owner][requestRound];
        shares = held.shares;
        if (shares == 0) revert NothingToCollect();
        if (held.round < queue.round) revert RoundAlreadySettled(held.round);
        held.shares = 0;
        queue.rounds[held.round].redeemOutstanding -= shares;
        queue.escrowedShares -= shares;
    }

    /// @notice Settles the open round at one price and opens the next.
    /// @dev Redemptions and deposits get the same price, `(assets + 1) / (supply + virtualShares)`.
    ///      Shares for depositors round down, shares paid out round down, and the assets for them round
    ///      down again, so the vault never gives more than the price allows. Deposits accepted in this
    ///      round pay the redemptions of this round first.
    function settle(Queue storage queue, Settlement memory s) internal returns (Outcome memory outcome) {
        uint256 boundary = queue.boundary;
        if (boundary == 0) revert NotOpen();
        // forge-lint: disable-next-line(block-timestamp)
        if (block.timestamp < boundary) revert TooEarlyToSettle(boundary);
        Round storage round = queue.rounds[queue.round];
        uint256 shareUnits = s.supply + s.virtualShares;
        uint256 assetUnits = s.assets + 1;

        outcome.depositAccepted = Math.min(round.depositRequested, s.depositRoom);
        outcome.sharesMinted = Math.mulDiv(outcome.depositAccepted, shareUnits, assetUnits);
        uint256 payableShares = Math.mulDiv(s.freeAssets + outcome.depositAccepted, shareUnits, assetUnits);
        outcome.sharesBurned = Math.min(round.redeemOutstanding, payableShares);
        outcome.redeemAssets = Math.mulDiv(outcome.sharesBurned, assetUnits, shareUnits);

        record(queue, round, outcome);
        advance(queue, round.redeemOutstanding - outcome.sharesBurned);
    }

    /// @notice What a deposit became: shares for the accepted part, and the part the cap sent back.
    function claimDeposit(Queue storage queue, address owner, uint256 round)
        internal
        returns (uint256 shares, uint256 refund)
    {
        if (round >= queue.round) revert RoundNotSettled(round);
        (shares, refund) = split(queue.rounds[round], takeDeposit(queue, owner, round));
        queue.claimableShares -= shares;
        queue.claimableAssets -= refund;
    }

    /// @notice Collects what a redemption was paid in every settled round since the last collection.
    /// @param maxRounds How many rounds to walk in this call; a position unpaid for long can be
    ///        collected over several calls.
    /// @return assets What is paid now.
    /// @return remaining Shares of this position still waiting for a later round.
    function claimRedeem(Queue storage queue, address owner, uint256 requestRound, uint256 maxRounds)
        internal
        returns (uint256 assets, uint256 remaining)
    {
        RedeemPosition storage held = queue.redeemOf[owner][requestRound];
        uint256 next;
        (assets, remaining, next) = walk(queue, held, maxRounds);
        if (next == held.round) revert NothingToCollect();
        held.shares = remaining;
        held.round = next;
        queue.claimableAssets -= assets;
    }

    /// @notice What `claimDeposit` would give now; zeros while the round is not settled.
    function claimableDeposit(Queue storage queue, address owner, uint256 round)
        internal
        view
        returns (uint256 shares, uint256 refund)
    {
        uint256 assets = queue.depositOf[owner][round];
        if (round >= queue.round || assets == 0) return (0, 0);
        return split(queue.rounds[round], assets);
    }

    /// @notice What `claimRedeem` would give now if it walked every settled round.
    function claimableRedeem(Queue storage queue, address owner, uint256 requestRound)
        internal
        view
        returns (uint256 assets, uint256 remaining)
    {
        (assets, remaining,) = walk(queue, queue.redeemOf[owner][requestRound], type(uint256).max);
    }

    /// @dev The open round settles at its boundary. The next one has no time yet: it is whatever turn
    ///      follows the settlement of the open one, and that cannot be earlier than the next turn from now.
    function settlementTime(Queue storage queue, uint256 round) private view returns (uint256) {
        return round == queue.round ? queue.boundary : nextBoundary(block.timestamp);
    }

    function takeDeposit(Queue storage queue, address owner, uint256 round) private returns (uint256 assets) {
        assets = queue.depositOf[owner][round];
        if (assets == 0) revert NothingToCollect();
        delete queue.depositOf[owner][round];
    }

    function split(Round storage round, uint256 assets) private view returns (uint256 shares, uint256 refund) {
        uint256 requested = round.depositRequested;
        shares = Math.mulDiv(assets, round.depositShares, requested);
        refund = Math.mulDiv(assets, requested - round.depositAccepted, requested);
    }

    function walk(Queue storage queue, RedeemPosition storage held, uint256 maxRounds)
        private
        view
        returns (uint256 assets, uint256 remaining, uint256 next)
    {
        remaining = held.shares;
        uint256 openRound = queue.round;
        for (next = held.round; maxRounds != 0 && remaining != 0 && next < openRound; (--maxRounds, ++next)) {
            Round storage settled = queue.rounds[next];
            uint256 outstanding = settled.redeemOutstanding;
            assets += Math.mulDiv(remaining, settled.redeemAssets, outstanding);
            remaining = Math.mulDiv(remaining, outstanding - settled.redeemFilled, outstanding);
        }
    }

    function record(Queue storage queue, Round storage round, Outcome memory outcome) private {
        round.depositAccepted = outcome.depositAccepted;
        round.depositShares = outcome.sharesMinted;
        round.redeemFilled = outcome.sharesBurned;
        round.redeemAssets = outcome.redeemAssets;

        queue.pendingDepositAssets -= round.depositRequested;
        queue.claimableShares += outcome.sharesMinted;
        queue.claimableAssets += outcome.redeemAssets + round.depositRequested - outcome.depositAccepted;
        queue.escrowedShares -= outcome.sharesBurned;
    }

    /// @dev The next round may already hold requests made after the boundary, so the unpaid shares are
    ///      added to it, not written over it.
    function advance(Queue storage queue, uint256 unpaid) private {
        if (unpaid == 0) queue.unpaidSince = 0;
        else if (queue.unpaidSince == 0) queue.unpaidSince = queue.boundary;
        queue.unpaidShares = unpaid;
        queue.round += 1;
        queue.rounds[queue.round].redeemOutstanding += unpaid;
        queue.boundary = nextBoundary(block.timestamp);
    }
}
