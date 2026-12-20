// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {SafeCast} from "@openzeppelin/contracts/utils/math/SafeCast.sol";

/// @title FeeLedger
/// @notice The performance fee of a vault: charged only above the highest share price seen so far, held
///         for three epochs, and cut down to the part of the gain that lasts.
/// @dev Bookkeeping only. At each settlement the vault hands in its value and supply; the ledger answers how
///      much of the held fee goes back to the vault, how much is released for good, and how much is newly
///      charged. Always in that order.
///
///      The peak is the share price before the fee is taken (decided on 2026-12-09), so after a charge the
///      manager first has to earn the fee back before charging again. The peak never goes down, whatever
///      happens (threat A9): shares only ever come in at or below it, so a fee charged above it is a fee
///      on a gain that every share had.
///
///      A fee is held from the settlement that charged it until the first settlement three epoch turns
///      later. At every settlement in between, if the share price is below what it was right after the
///      charge, each share gets back the fee on what it fell by (threats A7 and A8). That is counted on
///      the shares the fee was charged on, or on the shares of today if they are fewer:
///
///      - whoever came in after the charge paid a price with the whole fee already out, and is never
///        charged for a gain made before. A held fee only ever goes down;
///      - whoever left after the charge left with the gain, and the fee on it stays. It is not handed
///        to those who stayed.
///
///      The comparison is made after the fee, not before, so deposits and redemptions, which happen at
///      the price after the fee, do not move it.
///
///      The vault's own running costs (the settlement tip) lower the share price a little at every
///      settlement. They are not a loss of the manager's, so they are added back in the comparison: without
///      that, a vault sitting in cash would give every fee back.
library FeeLedger {
    uint256 internal constant BPS = 10_000;
    uint256 internal constant MIN_RATE_BPS = 500;
    uint256 internal constant MAX_RATE_BPS = 3_000;
    uint256 internal constant PLATFORM_CUT_BPS = 2_000;
    uint256 internal constant HOLD_EPOCHS = 3;
    uint256 internal constant PRICE_SCALE = 1e27;

    /// @dev `mark` is the share price the fee was last worked out at, plus the costs counted up to then: a
    ///      current price, plus the costs counted up to now, below it is a fall. `perShare` is how much of
    ///      the fee a share can still get back, and `supply` the shares it was charged on. A fee with
    ///      nothing left to give back keeps its place until its turn to leave.
    struct Tranche {
        uint256 amount;
        uint256 perShare;
        uint256 mark;
        uint256 epoch;
        uint256 supply;
    }

    /// @dev `held` is ordered from the oldest charge to the newest and never has more than three entries:
    ///      there is one settlement per epoch turn at most, and a fee leaves at the third turn.
    struct Ledger {
        uint256 peak;
        uint256 costsPerShare;
        uint256 heldTotal;
        Tranche[] held;
    }

    /// @dev `assets` is the vault's value with the held fees and this settlement's `costs` already taken
    ///      out. It is signed: after a heavy loss the held fees alone can be more than everything the vault
    ///      has, and flooring it before they go back would settle at a price above what is really there.
    ///      `epoch` is the clock's epoch number and never goes back.
    struct Terms {
        int256 assets;
        uint256 supply;
        uint256 virtualShares;
        uint256 rateBps;
        uint256 epoch;
        uint256 costs;
    }

    /// @dev `assets` is the vault's value after the three steps: `returned` added, `charged` taken out.
    struct Outcome {
        uint256 returned;
        uint256 released;
        uint256 charged;
        uint256 assets;
    }

    error CannotOpen();
    error RateOutOfRange(uint256 rateBps);

    /// @notice Starts the ledger, once, with the share price the vault is born with as the first peak.
    function open(Ledger storage ledger, uint256 firstPrice) internal {
        if (ledger.peak != 0 || firstPrice == 0) revert CannotOpen();
        ledger.peak = firstPrice;
    }

    function requireValidRate(uint256 rateBps) internal pure {
        if (rateBps < MIN_RATE_BPS || rateBps > MAX_RATE_BPS) revert RateOutOfRange(rateBps);
    }

    /// @notice The share price with `PRICE_SCALE` decimals, the same price the queue settles at.
    function priceOf(uint256 assets, uint256 supply, uint256 virtualShares) internal pure returns (uint256) {
        return Math.mulDiv(assets + 1, PRICE_SCALE, supply + virtualShares);
    }

    /// @notice Runs the three steps for one settlement: give back, release, charge.
    function settle(Ledger storage ledger, Terms memory terms) internal returns (Outcome memory outcome) {
        uint256 shareUnits = terms.supply + terms.virtualShares;
        ledger.costsPerShare += Math.mulDiv(terms.costs, PRICE_SCALE, shareUnits, Math.Rounding.Ceil);

        outcome.returned = cutDown(ledger, terms, shareUnits);
        outcome.released = release(ledger, terms.epoch);
        outcome.assets = floored(terms.assets + SafeCast.toInt256(outcome.returned));
        outcome.charged = charge(ledger, terms, outcome.assets);
        outcome.assets -= outcome.charged;
        ledger.heldTotal = ledger.heldTotal + outcome.charged - outcome.returned - outcome.released;
    }

    /// @notice Gives every held fee back to the vault. For a vault that has closed for good.
    function forfeit(Ledger storage ledger) internal returns (uint256 returned) {
        returned = ledger.heldTotal;
        ledger.heldTotal = 0;
        delete ledger.held;
    }

    /// @notice Divides a released fee: the platform's cut rounds down and the manager gets the rest.
    function split(uint256 released) internal pure returns (uint256 toManager, uint256 toPlatform) {
        toPlatform = released * PLATFORM_CUT_BPS / BPS;
        toManager = released - toPlatform;
    }

    /// @notice The vault's value after the fees of a settlement at `assets`, changing nothing: what would
    ///         go back is in it, what would be charged is out.
    /// @dev This is what the shares are worth between settlements. Counting every held fee as owed would
    ///      put a fall that takes part of its own fee back past the drawdown limit too early.
    function worthAfter(Ledger storage ledger, int256 assets, uint256 supply, uint256 virtualShares, uint256 rateBps)
        internal
        view
        returns (uint256 worth)
    {
        uint256 shareUnits = supply + virtualShares;
        uint256 returned = 0;
        for (uint256 left = ledger.held.length; left != 0; --left) {
            (, uint256 refund, bool stands) = refundOf(ledger, left - 1, assets, returned, supply, shareUnits, rateBps);
            if (stands) break;
            returned += refund;
        }
        worth = floored(assets + SafeCast.toInt256(returned));
        (, uint256 fee) = feeAbove(ledger.peak, worth, supply, shareUnits, rateBps);
        worth -= fee;
    }

    /// @notice Takes out of the held fees what `shares` leaving now, at the worth above, carry away.
    /// @dev That worth already has in it what the next settlement would give back, and the shares that
    ///      leave are paid their even part of it. That part comes out of the fee here: left in, it would
    ///      be paid a second time by those who stay, and released to the manager on a gain that is gone.
    ///      The shares the fee is counted on go down in the same proportion, so the settlement gives those
    ///      who stay exactly the rest, and a share is worth the same before and after someone leaves.
    ///      In proportion only: an exit of no shares at all changes nothing.
    function leave(Ledger storage ledger, Terms memory terms, uint256 shares) internal {
        uint256 shareUnits = terms.supply + terms.virtualShares;
        uint256 returned = 0;
        uint256 taken = 0;
        for (uint256 left = ledger.held.length; left != 0; --left) {
            (, uint256 refund, bool stands) =
                refundOf(ledger, left - 1, terms.assets, returned, terms.supply, shareUnits, terms.rateBps);
            if (stands) break;
            Tranche storage tranche = ledger.held[left - 1];
            uint256 gone = Math.mulDiv(refund, shares, shareUnits);
            tranche.amount -= gone;
            tranche.supply = Math.mulDiv(tranche.supply, shareUnits - shares, shareUnits);
            returned += refund;
            taken += gone;
        }
        ledger.heldTotal -= taken;
    }

    function floored(int256 value) internal pure returns (uint256) {
        // forge-lint: disable-next-line(unsafe-typecast)
        return value > 0 ? uint256(value) : 0;
    }

    /// @dev Newest first. Each mark is at or above the one before it, so once a fee stands the older ones
    ///      stand too. What goes back raises the price the next one is compared at. Every fee that fell
    ///      gets the price all of this leaves as its new mark, which is not below the mark of any that
    ///      stood, and below the peak: a settlement that gives back charges nothing.
    function cutDown(Ledger storage ledger, Terms memory terms, uint256 shareUnits) private returns (uint256 returned) {
        Tranche[] storage held = ledger.held;
        uint256 left = held.length;
        for (; left != 0; --left) {
            (uint256 perShare, uint256 refund, bool stands) =
                refundOf(ledger, left - 1, terms.assets, returned, terms.supply, shareUnits, terms.rateBps);
            if (stands) break;
            held[left - 1].perShare -= perShare;
            held[left - 1].amount -= refund;
            returned += refund;
        }
        uint256 mark = priceWith(terms.assets, returned, shareUnits) + ledger.costsPerShare;
        for (; left < held.length; ++left) {
            held[left].mark = mark;
        }
    }

    /// @dev What the fee at `index` gives back with the vault at `assets` plus what newer fees have already
    ///      given back. Each share gets the rate on what the price fell below the mark, up to what that
    ///      fee still has for it. Shares that came in later were never charged, and shares that left took
    ///      their gain with them, so it is counted on the fewer of the two supplies. Rounded up, in the
    ///      vault's favour, and never more than the fee still holds.
    function refundOf(
        Ledger storage ledger,
        uint256 index,
        int256 assets,
        uint256 returned,
        uint256 supply,
        uint256 shareUnits,
        uint256 rateBps
    ) private view returns (uint256 perShare, uint256 refund, bool stands) {
        Tranche storage tranche = ledger.held[index];
        int256 price = signedPrice(assets, returned, shareUnits) + SafeCast.toInt256(ledger.costsPerShare);
        int256 fall = SafeCast.toInt256(tranche.mark) - price;
        if (fall <= 0) return (0, 0, true);
        // forge-lint: disable-next-line(unsafe-typecast)
        perShare = Math.min(tranche.perShare, uint256(fall) * rateBps / BPS);
        uint256 shares = Math.min(tranche.supply, supply);
        refund = Math.min(tranche.amount, Math.mulDiv(perShare, shares, PRICE_SCALE, Math.Rounding.Ceil));
    }

    function priceWith(int256 assets, uint256 returned, uint256 shareUnits) private pure returns (uint256) {
        return Math.mulDiv(floored(assets + SafeCast.toInt256(returned)) + 1, PRICE_SCALE, shareUnits);
    }

    /// @dev With the held fees counted as owed, a vault can be worth less than nothing, and the fall is
    ///      measured all the way down: stopping at zero would keep part of a fee whose whole gain is gone.
    function signedPrice(int256 assets, uint256 returned, uint256 shareUnits) private pure returns (int256) {
        int256 value = assets + SafeCast.toInt256(returned);
        if (value >= 0) return SafeCast.toInt256(priceWith(value, 0, shareUnits));
        // forge-lint: disable-next-line(unsafe-typecast)
        return -SafeCast.toInt256(Math.mulDiv(uint256(-value), PRICE_SCALE, shareUnits));
    }

    function release(Ledger storage ledger, uint256 epoch) private returns (uint256 released) {
        Tranche[] storage held = ledger.held;
        uint256 length = held.length;
        uint256 due = 0;
        for (; due < length && held[due].epoch + HOLD_EPOCHS <= epoch; ++due) {
            released += held[due].amount;
        }
        if (due == 0) return 0;
        for (uint256 i = due; i < length; ++i) {
            held[i - due] = held[i];
        }
        for (uint256 i; i < due; ++i) {
            held.pop();
        }
    }

    /// @dev The fee rounds down twice, in the vault's favour. It is at most `MAX_RATE_BPS` of a gain that
    ///      is itself part of `assets`, so it never exceeds them.
    function charge(Ledger storage ledger, Terms memory terms, uint256 assets) private returns (uint256 fee) {
        uint256 shareUnits = terms.supply + terms.virtualShares;
        uint256 peak = ledger.peak;
        uint256 price;
        (price, fee) = feeAbove(peak, assets, terms.supply, shareUnits, terms.rateBps);
        if (price <= peak) return 0;
        ledger.peak = price;
        if (fee == 0) return 0;
        uint256 priceAfter = Math.mulDiv(assets - fee + 1, PRICE_SCALE, shareUnits);
        uint256 mark = priceAfter + ledger.costsPerShare;
        ledger.held.push(Tranche(fee, price - priceAfter, mark, terms.epoch, terms.supply));
    }

    function feeAbove(uint256 peak, uint256 assets, uint256 supply, uint256 shareUnits, uint256 rateBps)
        private
        pure
        returns (uint256 price, uint256 fee)
    {
        price = Math.mulDiv(assets + 1, PRICE_SCALE, shareUnits);
        if (price <= peak) return (price, 0);
        fee = Math.mulDiv(price - peak, supply, PRICE_SCALE) * rateBps / BPS;
    }
}
