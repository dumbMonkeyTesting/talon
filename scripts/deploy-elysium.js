// Deploys the Elysium side: the $TALON token (unless TALON_TOKEN points at one launched elsewhere, e.g. on a
// launchpad) and the BuybackBurner, which needs a Uniswap v4 pool of native HYPE / $TALON to exist.
//   npx hardhat run scripts/deploy-elysium.js --network elysiumTestnet
// Pool parameters come from config/networks.json (uniswapV4PoolManager, talonPool) or env:
//   POOL_MANAGER, POOL_FEE, TICK_SPACING, POOL_HOOKS, LIQUIDITY_CAP
const hre = require("hardhat");
const { checkNetwork, readDeployments, writeDeployments } = require("./lib/guard");

async function main() {
  const net = await checkNetwork(hre, "elysium");
  const [deployer] = await hre.ethers.getSigners();
  const env = (k) => process.env[k] && process.env[k].trim();
  const deployed = readDeployments(net.name);

  let token = env("TALON_TOKEN") || deployed.talonToken;
  if (!token) {
    const t = await hre.ethers.deployContract("TalonToken", [env("TALON_HOLDER") || deployer.address]);
    await t.waitForDeployment();
    token = await t.getAddress();
    console.log("TalonToken   ", token);
  } else {
    console.log("TalonToken    (existing)", token);
  }
  writeDeployments(net.name, { talonToken: token, elysiumChainId: net.elysium.chainId });

  const pool = net.talonPool || {};
  const poolManager = env("POOL_MANAGER") || net.uniswapV4PoolManager;
  if (!poolManager) {
    console.log("\nNo Uniswap v4 PoolManager configured for Elysium: the BuybackBurner is not deployed.");
    console.log("Create a HYPE/TALON v4 pool first, then set POOL_MANAGER, POOL_FEE, TICK_SPACING, POOL_HOOKS, LIQUIDITY_CAP.");
    return;
  }
  const burner = await hre.ethers.deployContract("BuybackBurner", [
    poolManager,
    token,
    Number(env("POOL_FEE") ?? pool.fee),
    Number(env("TICK_SPACING") ?? pool.tickSpacing),
    env("POOL_HOOKS") ?? pool.hooks ?? hre.ethers.ZeroAddress,
    BigInt(env("LIQUIDITY_CAP") ?? pool.liquidityCap),
  ]);
  await burner.waitForDeployment();
  console.log("BuybackBurner", await burner.getAddress());
  writeDeployments(net.name, { buybackBurner: await burner.getAddress() });
  console.log("Then point the BuybackSender at it (once): npx hardhat run scripts/set-burner.js --network <hyperevm|hyperevmTestnet>");
}

main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
