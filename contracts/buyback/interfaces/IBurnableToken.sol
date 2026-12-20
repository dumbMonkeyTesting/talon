// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

/// @notice The part of the $TALON token the buyback uses.
interface IBurnableToken {
    function balanceOf(address account) external view returns (uint256);

    /// @dev Burns from the caller's balance and lowers the total supply.
    function burn(uint256 amount) external;
}
