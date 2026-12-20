// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

/// @notice Local stand-in for Circle's CoreDepositWallet: pulls the USDC and records the deposit.
contract MockCoreDepositWallet {
    IERC20 public immutable usdc;

    event Deposit(address indexed from, address indexed to, uint256 amount, uint32 dex);

    constructor(IERC20 usdc_) {
        usdc = usdc_;
    }

    function deposit(uint256 amount, uint32 destinationDex) external {
        usdc.transferFrom(msg.sender, address(this), amount);
        emit Deposit(msg.sender, msg.sender, amount, destinationDex);
    }

    function depositFor(address recipient, uint256 amount, uint32 destinationDex) external {
        usdc.transferFrom(msg.sender, address(this), amount);
        emit Deposit(msg.sender, recipient, amount, destinationDex);
    }
}
