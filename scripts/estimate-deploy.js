// Read-only: estimates the gas for scripts/deploy.js on the selected network. Sends nothing.
//   TALON_NETWORK=mainnet ALLOW_MAINNET=yes npx hardhat run scripts/estimate-deploy.js --network hyperevm
const hre = require("hardhat");
const { checkNetwork } = require("./lib/guard");

async function main() {
  const net = await checkNetwork(hre, "hyperevm");
  const [deployer] = await hre.ethers.getSigners();
  const me = deployer.address;
  const p = hre.ethers.provider;
  const est = async (name, args) => {
    const F = await hre.ethers.getContractFactory(name);
    const tx = await F.getDeployTransaction(...args);
    try {
      return await p.estimateGas({ ...tx, from: me });
    } catch (e) {
      console.log(`  ${name}: estimate failed (${e.shortMessage || e.message})`);
      return null;
    }
  };
  const placeholder = me; // stands in for addresses that only exist after the earlier deploys
  const sender = await est("BuybackSender", [{
    usdc: net.usdc, coreDepositWallet: net.coreDepositWallet, inbox: net.elysiumInbox,
    burner: hre.ethers.ZeroAddress, treasury: me,
    hypeToken: net.hype.token, hypeSpot: net.hype.spot, hypePerp: net.hype.perp, hypeCoreReserve: net.hype.coreReserve,
    l2GasLimit: 100000, l2MaxFeePerGas: 2000000000n,
  }]);
  const router = await est("FeeRouter", [net.usdc, placeholder, me, me]);
  const markets = net.markets.map((m) => ({ perp: m.perp, szDecimals: m.szDecimals, defaultLeverage: m.defaultLeverage }));
  const factory = await est("VaultFactory", [net.usdc, net.coreDepositWallet, placeholder, me, BigInt(Math.floor(Date.now() / 1000)), markets]);

  const fee = await p.getFeeData();
  const price = fee.maxFeePerGas || fee.gasPrice;
  const bal = await p.getBalance(me);
  console.log(`Network  ${net.label} (chain ${(await p.getNetwork()).chainId})`);
  console.log(`Deployer ${me}`);
  console.log(`Balance  ${hre.ethers.formatEther(bal)} HYPE   nonce ${await p.getTransactionCount(me)}`);
  console.log(`Gas price ${hre.ethers.formatUnits(price, "gwei")} gwei (small blocks)`);
  for (const [n, g] of [["BuybackSender", sender], ["FeeRouter", router], ["VaultFactory", factory]]) {
    if (g) console.log(`  ${n.padEnd(14)} ${g} gas  ~${hre.ethers.formatEther(g * price)} HYPE`);
  }
  const total = (sender || 0n) + (router || 0n) + (factory || 0n);
  console.log(`  Total          ${total} gas  ~${hre.ethers.formatEther(total * price)} HYPE at the current price`);
}

main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
