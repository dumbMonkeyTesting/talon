// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {ERC20Burnable} from "@openzeppelin/contracts/token/ERC20/extensions/ERC20Burnable.sol";

/// @title TalonToken
/// @notice $TALON: fixed supply of 1,000,000,000, minted once to `holder`, no mint function, no owner.
/// @dev `burn` lowers the total supply, which is what the BuybackBurner relies on. On mainnet the token can
///      instead come from a launchpad (as $ARGO came from Montra); the burner only needs `balanceOf` and `burn`.
contract TalonToken is ERC20, ERC20Burnable {
    uint256 public constant SUPPLY = 1_000_000_000e18;

    constructor(address holder) ERC20("Talon", "TALON") {
        _mint(holder, SUPPLY);
    }
}
