// Points the BuybackSender at the BuybackBurner on Elysium. Allowed once, from the treasury (deployer) wallet.
// For a HyperEVM deployment made before $TALON and its burner existed.
//   BURNER=0x... npx hardhat run scripts/set-burner.js --network hyperevmTestnet
//   (without BURNER it uses buybackBurner from deployments/<network>.json, written by deploy-elysium.js)
const hre = require("hardhat");
const { checkNetwork, readDeployments, writeDeployments } = require("./lib/guard");

async function main() {
  const net = await checkNetwork(hre, "hyperevm");
  const deployed = readDeployments(net.name);
  const burner = (process.env.BURNER && process.env.BURNER.trim()) || deployed.buybackBurner;
  if (!burner) throw new Error("No burner: set BURNER, or run deploy-elysium.js first.");
  if (!deployed.buybackSender) throw new Error(`No BuybackSender in deployments/${net.name}.json.`);

  const sender = await hre.ethers.getContractAt("BuybackSender", deployed.buybackSender);
  const current = await sender.burner();
  if (current !== hre.ethers.ZeroAddress) throw new Error(`The burner is already set, for good: ${current}`);

  await sender.setBurner.staticCall(burner); // refuses here, with the contract's reason, before any gas is spent
  const tx = await sender.setBurner(burner);
  await tx.wait();
  console.log(`BuybackSender ${deployed.buybackSender} now sends to burner ${burner}  (tx ${tx.hash})`);
  writeDeployments(net.name, { burnerTarget: burner });
}

main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
