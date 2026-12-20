// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

/// @notice Uniswap v4's `IUnlockCallback`: what the PoolManager calls back on whoever called `unlock`.
interface IUnlockCallback {
    function unlockCallback(bytes calldata data) external returns (bytes memory result);
}
