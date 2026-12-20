// TESTNET ONLY: deploys a VaultFactory from the fast build (short epochs), reusing the testnet FeeRouter.
//   node scripts/build-fast.js && npx hardhat --config hardhat.fast.config.js run scripts/deploy-fast.js --network hyperevmTestnet
const hre = require("hardhat");
const { checkNetwork, readDeployments, writeDeployments } = require("./lib/guard");

async function main() {
  const net = await checkNetwork(hre, "hyperevm");
  if (net.name !== "testnet") throw new Error("The fast build is for testnet only.");
  const d = readDeployments("testnet");
  if (d.fastVaultFactory) writeDeployments("testnet", { fastVaultFactoryEpochOnly: d.fastVaultFactory });
  const [me] = await hre.ethers.getSigners();
  const markets = net.markets.map((m) => ({ perp: m.perp, szDecimals: m.szDecimals, defaultLeverage: m.defaultLeverage }));
  const f = await (await hre.ethers.getContractFactory("VaultFactory")).deploy(
    net.usdc, net.coreDepositWallet, d.feeRouter, d.security || me.address, Math.floor(Date.now() / 1000), markets, { gasLimit: 12_000_000n }
  );
  await f.waitForDeployment();
  console.log("Fast VaultFactory", await f.getAddress(), "implementation", await f.IMPLEMENTATION());
  writeDeployments("testnet", { fastVaultFactory: await f.getAddress(), fastEpochMinutes: Number(process.env.EPOCH_MINUTES || 3) });
}
main().catch((e) => { console.error(e); process.exitCode = 1; });
