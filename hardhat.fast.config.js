// TESTNET ONLY: compiles build/fast-contracts (epochs of a few minutes) into build/fast-artifacts.
const base = require("./hardhat.config");
module.exports = {
  ...base,
  paths: { sources: "./build/fast-contracts", artifacts: "./build/fast-artifacts", cache: "./build/fast-cache" },
  networks: { hyperevmTestnet: base.networks.hyperevmTestnet },
};
