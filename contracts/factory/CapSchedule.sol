// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

/// @title CapSchedule
/// @notice How much a vault may hold: a ceiling that rises by itself with the vault's age, and a brake that
///         can only bring it down at once and let it back up after a week.
/// @dev The brake is the one thing anyone can change after the contracts are published. It moves no money
///      and stops no redemption or order: with the ceiling at or under what the vault holds, new deposits
///      are sent back at the next settlement, and that is all.
///
///      Lowering takes effect at once. Raising is announced and waits `RAISE_DELAY`, and never lifts a vault
///      above the step of its age.
library CapSchedule {
    uint256 internal constant FIRST_STEP_AGE = 14 days;
    uint256 internal constant SECOND_STEP_AGE = 90 days;
    uint256 internal constant THIRD_STEP_AGE = 270 days;

    uint256 internal constant FIRST_CAP = 100_000e6;
    uint256 internal constant SECOND_CAP = 3_000_000e6;
    uint256 internal constant THIRD_CAP = 5_000_000e6;
    uint256 internal constant MAX_CAP = 10_000_000e6;

    uint256 internal constant RAISE_DELAY = 7 days;

    /// @dev `cap` holds only while `lowered`. A raise announced replaces it from `raiseAt` on.
    struct Brake {
        bool lowered;
        uint256 cap;
        uint256 raiseTo;
        uint256 raiseAt;
    }

    error NotLower(uint256 newCap, uint256 currentCap);
    error NotHigher(uint256 newCap, uint256 brakeCap);
    error NothingToRaise();

    /// @notice The ceiling for a vault of this age, before any brake.
    function capForAge(uint256 age) internal pure returns (uint256) {
        if (age < FIRST_STEP_AGE) return FIRST_CAP;
        if (age < SECOND_STEP_AGE) return SECOND_CAP;
        if (age < THIRD_STEP_AGE) return THIRD_CAP;
        return MAX_CAP;
    }

    /// @notice The ceiling in force: the step of the age, or the brake if it is lower.
    function capOf(Brake storage brake, uint256 age) internal view returns (uint256) {
        uint256 ageCap = capForAge(age);
        uint256 held = brakeCap(brake);
        // forge-lint: disable-next-line(block-timestamp)
        return held < ageCap ? held : ageCap;
    }

    /// @notice Brings the ceiling down, at once. An announced raise is dropped.
    function lower(Brake storage brake, uint256 newCap, uint256 age) internal {
        uint256 current = capOf(brake, age);
        if (newCap >= current) revert NotLower(newCap, current);
        brake.lowered = true;
        brake.cap = newCap;
        brake.raiseTo = 0;
        brake.raiseAt = 0;
    }

    /// @notice Announces a higher brake, in force a week from now. `type(uint256).max` lets the brake go.
    /// @dev Announcing again replaces the announcement and restarts the week.
    function announceRaise(Brake storage brake, uint256 newCap) internal returns (uint256 raiseAt) {
        uint256 current = brakeCap(brake);
        // forge-lint: disable-next-line(block-timestamp)
        if (current == type(uint256).max) revert NothingToRaise();
        // forge-lint: disable-next-line(block-timestamp)
        if (newCap <= current) revert NotHigher(newCap, current);
        if (brake.raiseAt != 0) brake.cap = current;
        raiseAt = block.timestamp + RAISE_DELAY;
        brake.raiseTo = newCap;
        brake.raiseAt = raiseAt;
    }

    /// @dev No brake is the same as a brake with no limit. The comparisons on what this returns depend on the
    ///      clock only through the week of a raise.
    function brakeCap(Brake storage brake) private view returns (uint256) {
        if (!brake.lowered) return type(uint256).max;
        uint256 raiseAt = brake.raiseAt;
        // A week is far wider than any drift a validator could add to the timestamp.
        // forge-lint: disable-next-line(block-timestamp)
        return raiseAt != 0 && block.timestamp >= raiseAt ? brake.raiseTo : brake.cap;
    }
}
