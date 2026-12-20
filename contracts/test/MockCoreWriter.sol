// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

/// @notice Local stand-in for CoreWriter (0x3333...3333). Records every raw action so tests can decode it.
contract MockCoreWriter {
    event RawAction(address indexed user, bytes data);

    bytes[] public actions;
    address[] public senders;

    function sendRawAction(bytes calldata data) external {
        actions.push(data);
        senders.push(msg.sender);
        emit RawAction(msg.sender, data);
    }

    function count() external view returns (uint256) {
        return actions.length;
    }
}
