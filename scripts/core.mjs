// HyperCore helpers, signed with PRIVATE_KEY through the Hyperliquid API (testnet unless TALON_NETWORK=mainnet).
//
//   node scripts/core.mjs balances [address]
//   node scripts/core.mjs bigblocks on|off          big blocks are needed to deploy the factory (~7M gas)
//   node scripts/core.mjs to-evm <usdc>             HyperCore spot USDC -> your address on HyperEVM
//   node scripts/core.mjs to-core <usdc>            HyperEVM USDC -> your HyperCore spot (Circle CoreDepositWallet)
//   node scripts/core.mjs activate <vault> [usdc]   sends USDC (default 2) to a vault's HyperCore address,
//                                                   creating its account there (HyperCore keeps 1 USDC as fee)
import { ExchangeClient, HttpTransport } from "@nktkas/hyperliquid";
import { formatEther, formatUnits, parseUnits, getAddress } from "viem";
import { net, publicClient, walletClient, account, info, ERC20 } from "./lib/env.mjs";

const USDC_SYSTEM_ADDRESS = "0x2000000000000000000000000000000000000000";
const SPOT_DEX = 0xffffffff;
const CDW_ABI = [
  { type: "function", name: "deposit", stateMutability: "nonpayable", inputs: [{ type: "uint256" }, { type: "uint32" }], outputs: [] },
];

const exchange = () =>
  new ExchangeClient({ transport: new HttpTransport({ isTestnet: net.name === "testnet" }), wallet: account() });

async function usdcToken() {
  const meta = await info({ type: "spotMeta" });
  const t = meta.tokens.find((x) => x.name === "USDC");
  return `USDC:${t.tokenId}`;
}

/// Spot USDC to `destination` on HyperCore. `sendAsset` works for accounts in unified mode, where the older
/// `spotSend` is refused ("Action disabled when unified account is active"); `spotSend` is the fallback.
async function sendUsdc(destination, amount) {
  const token = await usdcToken();
  const x = exchange();
  try {
    return await x.sendAsset({ destination, sourceDex: "spot", destinationDex: "spot", token, amount: String(amount) });
  } catch (e) {
    console.log(`sendAsset refused (${e.message}); trying spotSend`);
    return x.spotSend({ destination, token, amount: String(amount) });
  }
}

async function balances(addr) {
  const user = getAddress(addr || account().address);
  const [spot, perp, hype, usdc, exists] = await Promise.all([
    info({ type: "spotClearinghouseState", user }),
    info({ type: "clearinghouseState", user }),
    publicClient.getBalance({ address: user }),
    publicClient.readContract({ address: net.usdc, abi: ERC20, functionName: "balanceOf", args: [user] }),
    info({ type: "userRole", user }).catch(() => null),
  ]);
  console.log(`${net.label}  ${user}`);
  console.log(`  HyperEVM : ${formatEther(hype)} HYPE, ${formatUnits(usdc, 6)} USDC`);
  console.log(`  Core spot: ${spot.balances.map((b) => `${b.total} ${b.coin}`).join(", ") || "(empty)"}`);
  console.log(`  Core perp: account value ${perp.marginSummary.accountValue}, withdrawable ${perp.withdrawable}`);
  for (const p of perp.assetPositions) console.log(`    ${p.position.coin} ${p.position.szi} @ ${p.position.entryPx}`);
  if (exists) console.log(`  Role     : ${exists.role}`);
}

const [cmd, a1, a2] = process.argv.slice(2);
const run = {
  balances: () => balances(a1),
  bigblocks: async () => {
    const on = a1 !== "off";
    console.log(await exchange().evmUserModify({ usingBigBlocks: on }));
    console.log(`Big blocks ${on ? "on" : "off"} for ${account().address}`);
  },
  "to-evm": async () => {
    console.log(await sendUsdc(USDC_SYSTEM_ADDRESS, a1));
  },
  "to-core": async () => {
    const w = walletClient();
    const amount = parseUnits(String(a1), 6);
    let h = await w.writeContract({ address: net.usdc, abi: ERC20, functionName: "approve", args: [net.coreDepositWallet, amount] });
    await publicClient.waitForTransactionReceipt({ hash: h });
    h = await w.writeContract({ address: net.coreDepositWallet, abi: CDW_ABI, functionName: "deposit", args: [amount, SPOT_DEX] });
    console.log("deposit tx", h, (await publicClient.waitForTransactionReceipt({ hash: h })).status);
  },
  activate: async () => {
    const vault = getAddress(a1);
    console.log(await sendUsdc(vault, a2 || 2));
    console.log(`Sent ${a2 || 2} USDC to ${vault} on HyperCore. Its account exists from the next block; then call open().`);
  },
};

if (!run[cmd]) {
  console.log("Usage: node scripts/core.mjs balances|bigblocks|to-evm|to-core|activate ...");
  process.exit(1);
}
run[cmd]().catch((e) => {
  console.error(e.message || e);
  process.exit(1);
});
