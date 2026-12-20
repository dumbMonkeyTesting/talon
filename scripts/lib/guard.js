// Shared by the Hardhat scripts: checks that the Hardhat network matches TALON_NETWORK, and that mainnet
// is only ever used when it was unlocked on purpose.
const fs = require("fs");
const path = require("path");
const { selectedNetwork } = require("../../config/networks");

async function checkNetwork(hre, side /* "hyperevm" | "elysium" */) {
  const net = selectedNetwork();
  const chainId = Number((await hre.ethers.provider.getNetwork()).chainId);
  if (chainId !== net[side].chainId) {
    throw new Error(`Connected to chain ${chainId}, but TALON_NETWORK=${net.name} expects ${net[side].name} (${net[side].chainId}).`);
  }
  if (net.name === "mainnet") console.log("!!! MAINNET (unlocked with ALLOW_MAINNET=yes) !!!");
  return net;
}

const file = (name) => path.join(__dirname, "..", "..", "deployments", `${name}.json`);
const readDeployments = (name) => (fs.existsSync(file(name)) ? JSON.parse(fs.readFileSync(file(name), "utf8")) : {});
function writeDeployments(name, patch) {
  const next = { ...readDeployments(name), ...patch, updatedAt: new Date().toISOString() };
  fs.mkdirSync(path.dirname(file(name)), { recursive: true });
  fs.writeFileSync(file(name), JSON.stringify(next, null, 2) + "\n");
  return next;
}

module.exports = { checkNetwork, readDeployments, writeDeployments };
