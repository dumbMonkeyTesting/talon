// Deploys the HyperEVM side: BuybackSender, FeeRouter and VaultFactory (which deploys the TradingVault
// implementation in its constructor). Run with:
//   npx hardhat run scripts/deploy.js --network hyperevmTestnet
// The factory is ~7M gas, above HyperEVM's 2M small-block limit: turn big blocks on first with
//   node scripts/core.mjs bigblocks on
const hre = require("hardhat");
const { checkNetwork, readDeployments, writeDeployments } = require("./lib/guard");

async function main() {
  const net = await checkNetwork(hre, "hyperevm");
  const [deployer] = await hre.ethers.getSigners();
  const me = deployer.address;
  const env = (k) => process.env[k] && process.env[k].trim();
  const deployed = readDeployments(net.name);

  if (net.name === "mainnet") {
    for (const k of ["OPEN_AT"]) {
      if (!env(k)) throw new Error(`${k} is required on mainnet.`);
    }
  }
  // The deployer wallet holds every role: the cap brake, the reserve and operations shares of the
  // platform fees, and the buyback's treasury fallback. These are fixed for good at deployment.
  const security = me;
  const reserve = me;
  const operations = me;
  const treasury = me;
  // The burner lives on Elysium and needs the $TALON pool, which may not exist yet. Without one the
  // BuybackSender is deployed with no burner and holds the HYPE until `scripts/set-burner.js` sets it (once).
  const burner = env("BURNER") || deployed.buybackBurner || hre.ethers.ZeroAddress;
  const openAt = env("OPEN_AT") ? BigInt(env("OPEN_AT")) : BigInt(Math.floor(Date.now() / 1000));

  console.log(`Deployer ${me}  balance ${hre.ethers.formatEther(await hre.ethers.provider.getBalance(me))} HYPE`);

  const sender = await (await hre.ethers.getContractFactory("BuybackSender")).deploy({
    usdc: net.usdc,
    coreDepositWallet: net.coreDepositWallet,
    inbox: net.elysiumInbox,
    burner,
    treasury,
    hypeToken: net.hype.token,
    hypeSpot: net.hype.spot,
    hypePerp: net.hype.perp,
    hypeCoreReserve: net.hype.coreReserve,
    l2GasLimit: 100000,
    l2MaxFeePerGas: 2000000000n,
  });
  await sender.waitForDeployment();
  console.log("BuybackSender", await sender.getAddress());

  const router = await (await hre.ethers.getContractFactory("FeeRouter")).deploy(net.usdc, await sender.getAddress(), reserve, operations);
  await router.waitForDeployment();
  console.log("FeeRouter    ", await router.getAddress());

  const markets = net.markets.map((m) => ({ perp: m.perp, szDecimals: m.szDecimals, defaultLeverage: m.defaultLeverage }));
  const Factory = await hre.ethers.getContractFactory("VaultFactory");
  const factory = await Factory.deploy(net.usdc, net.coreDepositWallet, await router.getAddress(), security, openAt, markets, {
    gasLimit: 12_000_000n,
  });
  await factory.waitForDeployment();
  const implementation = await factory.IMPLEMENTATION();
  console.log("VaultFactory ", await factory.getAddress());
  console.log("TradingVault ", implementation, "(implementation)");

  const out = writeDeployments(net.name, {
    network: net.name,
    chainId: net.hyperevm.chainId,
    deployer: me,
    vaultFactory: await factory.getAddress(),
    tradingVault: implementation,
    feeRouter: await router.getAddress(),
    buybackSender: await sender.getAddress(),
    buybackBurner: deployed.buybackBurner || null,
    burnerTarget: burner,
    security,
    reserve,
    operations,
    treasury,
    openAt: Number(openAt),
    markets: net.markets,
  });
  console.log(`\nSaved deployments/${net.name}.json`);
  console.log("Next: node scripts/export-web.js  (refreshes the website's addresses and ABIs)");
  return out;
}

main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
