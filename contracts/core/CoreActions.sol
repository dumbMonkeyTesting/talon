// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {RiskLib} from "../risk/RiskLib.sol";

interface ICoreWriter {
    function sendRawAction(bytes calldata data) external;
}

/// @title CoreActions
/// @notice The only HyperCore actions a vault can send, each with its fixed parts written in code.
/// @dev CoreWriter takes raw bytes, and some actions would hand the account to someone else for good
///      (an agent key, a transfer to another account, a deposit into a native vault). Nothing here takes
///      bytes, an action number, a destination or a token from the caller, so those actions cannot be
///      built: this library is the whole list (threats A1 and A2).
library CoreActions {
    ICoreWriter internal constant CORE_WRITER = ICoreWriter(0x3333333333333333333333333333333333333333);

    /// @dev Sending USDC to this address on HyperCore credits the sender's own address on HyperEVM.
    address internal constant USDC_SYSTEM_ADDRESS = 0x2000000000000000000000000000000000000000;

    uint8 private constant ENCODING_VERSION = 1;
    uint24 private constant LIMIT_ORDER = 1;
    uint24 private constant USD_CLASS_TRANSFER = 7;
    uint24 private constant SEND_ASSET = 13;
    uint24 private constant SET_ABSTRACTION = 16;

    uint8 private constant TIF_IOC = 3;
    uint8 private constant ABSTRACTION_DISABLED = 1;
    uint32 private constant SPOT_DEX = type(uint32).max;
    uint64 private constant USDC_TOKEN = 0;

    /// @notice Sends an immediate-or-cancel order on a perp market. It fills now or not at all.
    /// @dev Only IOC exists here: a resting order could fill later, outside every check made today.
    function placeIocOrder(RiskLib.Order memory order, uint128 cloid) internal {
        send(
            LIMIT_ORDER, abi.encode(order.perp, order.isBuy, order.limitPx, order.sz, order.reduceOnly, TIF_IOC, cloid)
        );
    }

    /// @notice Moves USD (6 decimals) from the account's spot balance into perp margin.
    function moveUsdToPerp(uint64 usd) internal {
        send(USD_CLASS_TRANSFER, abi.encode(usd, true));
    }

    /// @notice Moves USD (6 decimals) from perp margin to the account's spot balance.
    function moveUsdToSpot(uint64 usd) internal {
        send(USD_CLASS_TRANSFER, abi.encode(usd, false));
    }

    /// @notice Sends spot USDC (8 decimals) back to this same address on HyperEVM.
    /// @dev Destination, sub-account, both dexes and the token are constants: this action can move
    ///      nothing but USDC, and nowhere but home.
    function sendUsdcToEvm(uint64 usdcWei) internal {
        send(SEND_ASSET, abi.encode(USDC_SYSTEM_ADDRESS, address(0), SPOT_DEX, SPOT_DEX, USDC_TOKEN, usdcWei));
    }

    /// @notice Puts the account in standard mode: perp margin and spot balance kept apart.
    /// @dev Sent once, when the vault is created. The vault's valuation assumes this mode.
    function setStandardMode() internal {
        send(SET_ABSTRACTION, abi.encode(address(this), ABSTRACTION_DISABLED));
    }

    function send(uint24 action, bytes memory payload) private {
        CORE_WRITER.sendRawAction(abi.encodePacked(ENCODING_VERSION, action, payload));
    }
}
