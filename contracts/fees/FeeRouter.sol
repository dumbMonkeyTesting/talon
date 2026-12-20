// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuardTransient} from "@openzeppelin/contracts/utils/ReentrancyGuardTransient.sol";

/// @title FeeRouter
/// @notice Splits the platform's revenue: 50% to the buyback, 20% to the reserve, 30% to operations.
/// @dev No owner and nothing to configure. Vaults pay in with a plain USDC transfer, and anyone calls
///      `distribute`.
///
///      A split is first written down as a debt to each recipient and only then paid. A recipient that
///      cannot be paid (an address the USDC issuer froze, for instance) keeps its debt and is tried again
///      on every later call, while the other two are paid at once. Without the debts, the part that stayed
///      behind would be split again among all three on the next call.
contract FeeRouter is ReentrancyGuardTransient {
    using SafeERC20 for IERC20;

    uint256 public constant BPS = 10_000;
    uint256 public constant RESERVE_BPS = 2_000;
    uint256 public constant OPERATIONS_BPS = 3_000;

    IERC20 public immutable usdc;
    address public immutable buyback;
    address public immutable reserve;
    address public immutable operations;

    /// @notice USDC already split and not yet paid, by recipient.
    mapping(address recipient => uint256) public owed;
    uint256 public totalOwed;

    event Split(uint256 amount, uint256 buybackShare, uint256 reserveShare, uint256 operationsShare);
    event Paid(address indexed recipient, uint256 amount);
    event PaymentFailed(address indexed recipient, uint256 amount);

    error ZeroAddress();
    error NoCodeAt(address target);

    constructor(IERC20 usdc_, address buyback_, address reserve_, address operations_) {
        if (address(usdc_) == address(0) || buyback_ == address(0)) revert ZeroAddress();
        if (reserve_ == address(0) || operations_ == address(0)) revert ZeroAddress();
        // Nothing can be fixed after deployment: with a mistyped USDC address the router would never pay
        // out, while every vault went on paying into it.
        if (address(usdc_).code.length == 0) revert NoCodeAt(address(usdc_));
        usdc = usdc_;
        buyback = buyback_;
        reserve = reserve_;
        operations = operations_;
    }

    /// @notice Splits everything that arrived since the last call and pays each recipient what it is owed.
    function distribute() external nonReentrant {
        _split(undistributed());
        _pay(buyback);
        _pay(reserve);
        _pay(operations);
    }

    /// @notice USDC that arrived and was not split yet.
    function undistributed() public view returns (uint256) {
        return usdc.balanceOf(address(this)) - totalOwed;
    }

    /// @dev The two fixed shares round down and the buyback takes the rest, so the dust goes to the burn.
    function _split(uint256 amount) private {
        if (amount == 0) return;
        uint256 reserveShare = amount * RESERVE_BPS / BPS;
        uint256 operationsShare = amount * OPERATIONS_BPS / BPS;
        uint256 buybackShare = amount - reserveShare - operationsShare;

        owed[buyback] += buybackShare;
        owed[reserve] += reserveShare;
        owed[operations] += operationsShare;
        totalOwed += amount;
        emit Split(amount, buybackShare, reserveShare, operationsShare);
    }

    function _pay(address recipient) private {
        uint256 amount = owed[recipient];
        if (amount == 0) return;
        owed[recipient] = 0;
        totalOwed -= amount;

        if (usdc.trySafeTransfer(recipient, amount)) {
            emit Paid(recipient, amount);
            return;
        }
        owed[recipient] = amount;
        totalOwed += amount;
        emit PaymentFailed(recipient, amount);
    }
}
