const NETWORKS = require("./networks.json");

/// Which side the scripts act on. Testnet unless TALON_NETWORK=mainnet, and mainnet only with
/// ALLOW_MAINNET=yes as well: nothing touches mainnet by accident.
function selectedNetwork() {
  const name = (process.env.TALON_NETWORK || "testnet").toLowerCase();
  if (!NETWORKS[name]) throw new Error(`Unknown TALON_NETWORK "${name}" (testnet | mainnet)`);
  if (name === "mainnet" && process.env.ALLOW_MAINNET !== "yes") {
    throw new Error("Mainnet is locked. Set ALLOW_MAINNET=yes as well as TALON_NETWORK=mainnet to use it.");
  }
  return { name, ...NETWORKS[name] };
}

/// Hardhat network names for each side.
const HARDHAT_NETWORK = {
  testnet: { hyperevm: "hyperevmTestnet", elysium: "elysiumTestnet" },
  mainnet: { hyperevm: "hyperevm", elysium: "elysium" },
};

module.exports = { NETWORKS, selectedNetwork, HARDHAT_NETWORK };
