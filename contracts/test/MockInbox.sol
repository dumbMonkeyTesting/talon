// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

/// @notice Local stand-in for the Elysium bridge inbox: records the last ticket, or refuses when told to.
/// @dev Only for tests.
contract MockInbox {
    address public lastTo;
    uint256 public lastValue;
    uint256 public tickets;
    bool public refuse;

    function setRefuse(bool refuse_) external {
        refuse = refuse_;
    }

    function calculateRetryableSubmissionFee(uint256, uint256) external pure returns (uint256) {
        return 0;
    }

    function createRetryableTicket(
        address to,
        uint256 l2CallValue,
        uint256,
        address,
        address,
        uint256,
        uint256,
        bytes calldata
    ) external payable returns (uint256) {
        require(!refuse, "refused");
        lastTo = to;
        lastValue = l2CallValue;
        return ++tickets;
    }
}
