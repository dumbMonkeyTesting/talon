require("@nomicfoundation/hardhat-toolbox");
require("dotenv").config();
const { NETWORKS } = require("./config/networks");

const accounts = process.env.PRIVATE_KEY ? [process.env.PRIVATE_KEY] : [];

// Same compiler settings as the verified ArgoVault contracts: 0.8.30, viaIR, optimizer 200, cancun.
module.exports = {
  solidity: {
    version: "0.8.30",
    settings: { viaIR: true, optimizer: { enabled: true, runs: 200 }, evmVersion: "cancun" },
  },
  networks: {
    hardhat: { allowUnlimitedContractSize: false },
    hyperevmTestnet: { url: NETWORKS.testnet.hyperevm.rpc, chainId: NETWORKS.testnet.hyperevm.chainId, accounts },
    elysiumTestnet: { url: NETWORKS.testnet.elysium.rpc, chainId: NETWORKS.testnet.elysium.chainId, accounts },
    hyperevm: { url: NETWORKS.mainnet.hyperevm.rpc, chainId: NETWORKS.mainnet.hyperevm.chainId, accounts },
    elysium: { url: NETWORKS.mainnet.elysium.rpc, chainId: NETWORKS.mainnet.elysium.chainId, accounts },
  },
  mocha: { timeout: 120000 },
};
