// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {RiskLib} from "../risk/RiskLib.sol";
import {CoreReader} from "../core/CoreReader.sol";
import {FeeLedger} from "./FeeLedger.sol";

/// @title VaultConfig
/// @notice What a manager chooses when creating a vault, and the ranges each choice has to stay inside.
/// @dev The configuration is written into the vault's own code when it is created and never changes. No
///      function of the vault takes a configuration, so there is nothing to tamper with afterwards.
library VaultConfig {
    uint256 internal constant MIN_EXIT_BUFFER_BPS = 100;
    uint256 internal constant MAX_EXIT_BUFFER_BPS = 500;
    uint256 internal constant MIN_EXIT_FEE_BPS = 100;
    uint256 internal constant MAX_EXIT_FEE_BPS = 500;

    /// @dev One percent of exit fee for each 1x of leverage the vault may take.
    uint256 private constant LEVERAGE_BPS_PER_FEE_BPS = 100;

    /// @param reopens What happens at the drawdown limit: false, the vault only reduces from then on;
    ///        true, positions are closed, a fee-free exit window opens and the manager may reopen once.
    /// @param markets Which of the factory's markets the vault may trade: bit `i` is the factory's market `i`.
    struct Config {
        address manager;
        bool reopens;
        uint16 performanceFeeBps;
        uint16 exitBufferBps;
        uint16 exitFeeBps;
        uint8 markets;
        RiskLib.Rules rules;
    }

    error ManagerIsZero();
    error MarketsInvalid(uint256 markets);
    error ExitBufferOutOfRange(uint256 exitBufferBps);
    error ExitFeeOutOfRange(uint256 exitFeeBps, uint256 minimumBps);

    function validate(Config memory config) internal pure {
        if (config.manager == address(0)) revert ManagerIsZero();
        if (config.markets == 0 || config.markets >> CoreReader.MARKET_COUNT != 0) {
            revert MarketsInvalid(config.markets);
        }
        RiskLib.validate(config.rules);
        FeeLedger.requireValidRate(config.performanceFeeBps);
        if (config.exitBufferBps < MIN_EXIT_BUFFER_BPS || config.exitBufferBps > MAX_EXIT_BUFFER_BPS) {
            revert ExitBufferOutOfRange(config.exitBufferBps);
        }
        uint256 minimumBps = minExitFeeBps(config.rules.maxLeverageBps);
        if (config.exitFeeBps < minimumBps || config.exitFeeBps > MAX_EXIT_FEE_BPS) {
            revert ExitFeeOutOfRange(config.exitFeeBps, minimumBps);
        }
    }

    /// @notice The lowest instant-exit fee a vault with this leverage ceiling may charge.
    /// @dev The more leverage, the more a price can move between the last settlement and the exit, so the
    ///      fee that pays those who stay has to grow with it. From 5x up it is the maximum.
    function minExitFeeBps(uint256 maxLeverageBps) internal pure returns (uint256) {
        uint256 forLeverage = Math.ceilDiv(maxLeverageBps, LEVERAGE_BPS_PER_FEE_BPS);
        return Math.min(Math.max(forLeverage, MIN_EXIT_FEE_BPS), MAX_EXIT_FEE_BPS);
    }
}
