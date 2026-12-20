// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

/// @dev ABI-compatible with Uniswap v4's `PoolKey`: `Currency` and `IHooks` are addresses on the wire.
///      The native currency is `address(0)`.
struct PoolKey {
    address currency0;
    address currency1;
    uint24 fee;
    int24 tickSpacing;
    address hooks;
}

/// @dev ABI-compatible with Uniswap v4's `SwapParams`. A negative `amountSpecified` is an exact input.
struct SwapParams {
    bool zeroForOne;
    int256 amountSpecified;
    uint160 sqrtPriceLimitX96;
}

/// @notice The part of Uniswap v4's `IPoolManager` the buyback uses, and nothing else.
interface IPoolManagerMinimal {
    /// @dev Calls `unlockCallback(data)` on the caller. Every delta has to be zero when it returns.
    function unlock(bytes calldata data) external returns (bytes memory result);

    /// @return swapDelta v4's `BalanceDelta` of the caller: currency0 in the upper 128 bits and currency1 in
    ///         the lower 128, both signed. Negative is owed to the manager, positive is owed by it.
    function swap(PoolKey memory key, SwapParams memory params, bytes calldata hookData)
        external
        returns (int256 swapDelta);

    /// @dev Pays a native-currency debt with `msg.value`.
    function settle() external payable returns (uint256 paid);

    function take(address currency, address to, uint256 amount) external;

    function extsload(bytes32 slot) external view returns (bytes32 value);
}
