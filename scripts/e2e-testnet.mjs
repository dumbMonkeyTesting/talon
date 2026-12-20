// Live end-to-end check on TESTNET, step by step, as the manager wallet in .env.
//
//   node scripts/e2e-testnet.mjs create      approve + createVault (20 USDC seed), saved as testVault
//   node scripts/e2e-testnet.mjs activate    2 USDC to the vault's HyperCore address (CoreDepositWallet.depositFor)
//   node scripts/e2e-testnet.mjs open        open() once the HyperCore account exists
//   node scripts/e2e-testnet.mjs rebalance   rebalance(): USDC above the buffer to HyperCore, spot into margin
//   node scripts/e2e-testnet.mjs order <BTC|ETH> <buy|sell> <usd> [reduce]
//   node scripts/e2e-testnet.mjs deposit [usdc]   approve + requestDeposit (queued until the next settlement)
//   node scripts/e2e-testnet.mjs claim [round]    claimDeposit after the round settled
//   node scripts/e2e-testnet.mjs status
//
// Refuses to run on mainnet, and stops if the wallet's HYPE would drop under HYPE_FLOOR (default 0.05).
import { formatEther, formatUnits, parseEther } from "viem";
import { net, deployments, publicClient, walletClient, account, ABI, ERC20, info } from "./lib/env.mjs";
import { buildOrder } from "../web/src/math.js";
import { createRequire } from "module";

const require = createRequire(import.meta.url);
const { writeDeployments } = require("./lib/guard.js");

if (net.name !== "testnet") throw new Error("e2e-testnet only runs on testnet.");
const FLOOR = parseEther(process.env.HYPE_FLOOR || "0.05");
const signer = account();
const me = signer.address;
const w = walletClient();
const SPOT_DEX = 0xffffffff;
const CDW = [{ type: "function", name: "depositFor", stateMutability: "nonpayable", inputs: [{ type: "address" }, { type: "uint256" }, { type: "uint32" }], outputs: [] }];
// FAST=1 uses the testnet-only factory with short epochs (scripts/build-fast.js) and its own test vault.
const FAST = process.env.FAST === "1";
const FACTORY = FAST ? deployments.fastVaultFactory : deployments.vaultFactory;
const VAULT_KEY = FAST ? "fastTestVault" : "testVault";
const vault = deployments[VAULT_KEY];
const read = (address, abi, functionName, args = []) => publicClient.readContract({ address, abi, functionName, args });

async function tx(label, address, abi, functionName, args = []) {
  const before = await publicClient.getBalance({ address: me });
  if (before < FLOOR) throw new Error(`HYPE ${formatEther(before)} is under the floor; stopping.`);
  const { request } = await publicClient.simulateContract({ account: signer, address, abi, functionName, args });
  const hash = await w.writeContract(request);
  const rc = await publicClient.waitForTransactionReceipt({ hash });
  const after = await publicClient.getBalance({ address: me });
  console.log(`${label}: ${rc.status}  gas ${rc.gasUsed}  cost ${formatEther(before - after)} HYPE  left ${formatEther(after)}  ${hash}`);
  if (rc.status !== "success") throw new Error("reverted");
  return rc;
}

async function status() {
  const v = vault;
  const [phase, cash, bridge, qs, assets, supply, sym] = await Promise.all([
    read(v, ABI.vault, "phase"), read(v, ABI.vault, "cash"), read(v, ABI.vault, "bridge"), read(v, ABI.vault, "queueState"),
    read(v, ABI.vault, "totalAssets").catch((e) => `ERR ${e.shortMessage}`), read(v, ABI.vault, "totalSupply"), read(v, ABI.vault, "symbol"),
  ]);
  const ch = await info({ type: "clearinghouseState", user: v });
  const sp = await info({ type: "spotClearinghouseState", user: v });
  console.log(`${sym} ${v}`);
  console.log(`  phase ${phase}  cash ${formatUnits(cash, 6)}  totalAssets ${typeof assets === "bigint" ? formatUnits(assets, 6) : assets}  supply ${formatUnits(supply, 12)}`);
  console.log(`  bridge dir ${bridge[0]} amount ${bridge[1]}  round ${qs[0]} boundary ${new Date(Number(qs[1]) * 1000).toISOString()}`);
  console.log(`  core: account ${ch.marginSummary.accountValue}  withdrawable ${ch.withdrawable}  spot ${sp.balances.map((b) => b.total + " " + b.coin).join(", ")}`);
  for (const p of ch.assetPositions) console.log(`  position ${p.position.coin} ${p.position.szi} @ ${p.position.entryPx}  lev ${JSON.stringify(p.position.leverage)}`);
  console.log(`  wallet HYPE ${formatEther(await publicClient.getBalance({ address: me }))}`);
}

const [cmd, ...args] = process.argv.slice(2);
const steps = {
  async create() {
    const seed = 20_000_000n;
    const f = FACTORY;
    const config = {
      manager: me, reopens: false, performanceFeeBps: 2000, exitBufferBps: 200, exitFeeBps: 300, markets: 0b11,
      rules: { priceBandBps: 100, maxDrawdownBps: 2500, maxLeverageBps: 30000, maxTurnoverBps: 50000, notionalCapUsd: 1_000_000_000n },
    };
    await tx("approve seed", net.usdc, ERC20, "approve", [f, seed]);
    const rc = await tx("createVault", f, ABI.factory, "createVault", [config, seed, "Talon Test", "TTEST"]);
    const count = await read(f, ABI.factory, "vaultCount");
    const v = await read(f, ABI.factory, "vaults", [count - 1n]);
    writeDeployments("testnet", { [VAULT_KEY]: v });
    console.log("vault", v, await read(v, ABI.vault, "symbol"), "block", rc.blockNumber);
  },
  async activate() {
    // A HyperCore send from the wallet's own Hyperliquid account. (CoreDepositWallet.depositFor to an address
    // with no HyperCore account yet can be lost: the first test vault's 2 USDC sent that way never arrived.)
    const { execFileSync } = await import("child_process");
    console.log(execFileSync(process.execPath, ["scripts/core.mjs", "activate", vault, "2"], { encoding: "utf8" }));
  },
  async open() {
    await tx("open", vault, ABI.vault, "open");
  },
  async rebalance() {
    await tx("rebalance", vault, ABI.vault, "rebalance");
  },
  async order() {
    const [coin, side, usd, reduce] = args;
    const m = net.markets.find((x) => x.name === coin);
    const [, ctxs] = await info({ type: "metaAndAssetCtxs" });
    const cfg = await read(vault, ABI.vault, "config");
    const o = buildOrder({ perp: m.perp, szDecimals: m.szDecimals, oraclePx: Number(ctxs[m.perp].oraclePx), isBuy: side === "buy",
      usdValue: Number(usd), bandBps: Number(cfg.rules.priceBandBps), reduceOnly: reduce === "reduce" });
    console.log(`order ${side} ${o.display.coins} ${coin} limit ${o.display.limit} (~$${o.display.notional.toFixed(2)})${reduce ? " reduce-only" : ""}`);
    await tx("submitOrders", vault, ABI.vault, "submitOrders", [[{ perp: o.perp, isBuy: o.isBuy, reduceOnly: o.reduceOnly, limitPx: o.limitPx, sz: o.sz }]]);
  },
  async settle() {
    await tx("settleEpoch", vault, ABI.vault, "settleEpoch");
  },
  async exit() {
    const sh = BigInt(Math.round(Number(args[0]) * 1e12));
    const usdcBefore = await read(net.usdc, ERC20, "balanceOf", [me]);
    await tx("instantExit", vault, ABI.vault, "instantExit", [sh, 0n]);
    const got = (await read(net.usdc, ERC20, "balanceOf", [me])) - usdcBefore;
    console.log(`exit ${args[0]} shares -> ${formatUnits(got, 6)} USDC; owed to FeeRouter ${formatUnits(await read(vault, ABI.vault, "owed", [deployments.feeRouter]), 6)}`);
  },
  async redeem() {
    const bal = await read(vault, ABI.vault, "balanceOf", [me]);
    const sh = args[0] === "all" ? bal : BigInt(Math.round(Number(args[0]) * 1e12));
    await tx("requestRedeem", vault, ABI.vault, "requestRedeem", [sh]);
    const [round] = await read(vault, ABI.vault, "queueState");
    console.log(`requested ${formatUnits(sh, 12)} shares (round ${round} or ${round + 1n})`);
  },
  async collect() {
    const round = BigInt(args[0]);
    const [assets, remaining] = await read(vault, ABI.vault, "redeemOf", [me, round]);
    console.log(`redeem round ${round}: ${formatUnits(assets, 6)} USDC ready, ${formatUnits(remaining, 12)} shares still waiting`);
    if (assets > 0n) await tx("claimRedeem", vault, ABI.vault, "claimRedeem", [round, 50n]);
  },
  async deposit() {
    const amount = BigInt(Math.round(Number(args[0] || 10) * 1e6));
    await tx("approve deposit", net.usdc, ERC20, "approve", [vault, amount]);
    await tx("requestDeposit", vault, ABI.vault, "requestDeposit", [amount]);
  },
  async claim() {
    const round = BigInt(args[0] || 0);
    const [queued, shares, refund] = await read(vault, ABI.vault, "depositOf", [me, round]);
    console.log(`round ${round}: queued ${formatUnits(queued, 6)} USDC -> ${formatUnits(shares, 12)} shares, refund ${formatUnits(refund, 6)}`);
    await tx("claimDeposit", vault, ABI.vault, "claimDeposit", [round]);
    console.log("share balance", formatUnits(await read(vault, ABI.vault, "balanceOf", [me]), 12));
  },
  status,
};
if (!steps[cmd]) {
  console.log("usage: exit <shares> | redeem <shares|all> | collect <round> | settle | create | activate | open | rebalance | deposit [usdc] | claim [round] | order <BTC|ETH> <buy|sell> <usd> [reduce] | status");
  process.exit(1);
}
if (cmd !== "create" && !vault) throw new Error("No test vault yet: run create first.");
await steps[cmd]();
if (cmd !== "status" && vault) await status().catch(() => {});
