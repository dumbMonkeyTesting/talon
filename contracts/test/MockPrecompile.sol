// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

/// @notice Local stand-in for a HyperCore read precompile (0x0800...). Tests put its runtime code at the
///         precompile address with `hardhat_setCode` and store the answer for each exact input.
/// @dev Only for tests. An input with no stored answer returns success with empty data, which is exactly what
///      HyperEVM does for an address with no precompile: CoreReader must revert on it.
contract MockPrecompile {
    mapping(bytes32 => bytes) private answers;

    function setAnswer(bytes calldata input, bytes calldata output) external {
        answers[keccak256(input)] = output;
    }

    fallback(bytes calldata input) external returns (bytes memory) {
        return answers[keccak256(input)];
    }
}
