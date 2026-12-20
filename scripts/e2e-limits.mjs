// TESTNET ONLY, with the fast factory (scripts/build-fast.js: 3-minute epochs, 3-minute unpaid grace and exit
// window). Runs two live scenarios in parallel from the wallet in .env:
//
//  A. unpaid withdrawal → forced unwind (anyone) → manager closes the vault → forced unwind to flat →
//     USDC brought home → stake released → shares redeemed from the closed vault
//  B. drawdown limit (0.01%) breached → Unwinding → forced unwind to flat → exit window → manager reopens →
//     second breach closes the vault → USDC home → stake released → shares redeemed
//
//   node scripts/e2e-limits.mjs [A|B|AB]
//
// Stops a scenario if the wallet's HYPE would fall under HYPE_FLOOR (default 0.05).
//
// Testnet note: USDC a vault pushes to HyperCore through Circle's CoreDepositWallet has not been credited on
// testnet (a deposit from an EOA was). When a push happens, the same amount is sent to the vault directly on
// HyperCore so its books see it arrive (`unblock`); the pushed USDC itself is lost on testnet.
import { formatEther, formatUnits, parseEther, nonceManager, createWalletClient, http } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { execFileSync } from "child_process";
import { net, deployments, publicClient, hyperevm, ABI, ERC20, info } from "./lib/env.mjs";
import { buildOrder } from "../web/src/math.js";

if (net.name !== "testnet") throw new Error("testnet only");
if (!deployments.fastVaultFactory) throw new Error("deploy the fast factory first");
const pk = process.env.PRIVATE_KEY.startsWith("0x") ? process.env.PRIVATE_KEY : `0x${process.env.PRIVATE_KEY}`;
const signer = privateKeyToAccount(pk, { nonceManager });
const me = signer.address;
const wallet = createWalletClient({ account: signer, chain: hyperevm, transport: http() });
const FLOOR = parseEther(process.env.HYPE_FLOOR || "0.05");
const FACTORY = deployments.fastVaultFactory;
const sleep = (s) => new Promise((r) => setTimeout(r, s * 1000));
const now = () => Math.floor(Date.now() / 1000);
const t = () => new Date().toISOString().slice(11, 19);
const read = (address, abi, functionName, args = []) => publicClient.readContract({ address, abi, functionName, args });
let createLock = Promise.resolve();
const PHASES = ["Unset", "Created", "Open", "ReduceOnly", "Unwinding", "Closed"];

function errName(e) {
  const d = e?.cause?.data ?? e?.data;
  if (d?.errorName) return `${d.errorName}(${(d.args || []).map(String).join(",")})`;
  return e?.shortMessage || e?.message || String(e);
}

function scenario(tag) {
  const log = (...a) => console.log(`${t()} [${tag}]`, ...a);
  const s = { tag, log, vault: null };

  s.tx = async (label, address, abi, functionName, args = []) => {
    if ((await publicClient.getBalance({ address: me })) < FLOOR) throw new Error("HYPE floor reached");
    const { request } = await publicClient.simulateContract({ account: signer, address, abi, functionName, args });
    const hash = await wallet.writeContract(request);
    const rc = await publicClient.waitForTransactionReceipt({ hash });
    log(`${label}: ${rc.status} gas ${rc.gasUsed}`);
    if (rc.status !== "success") throw new Error(`${label} reverted`);
    return rc;
  };
  s.try = async (label, fn, args = []) => {
    try {
      await s.tx(label, s.vault, ABI.vault, fn, args);
      return true;
    } catch (e) {
      log(`${label}: refused ${errName(e)}`);
      return false;
    }
  };
  s.v = (fn, args = []) => read(s.vault, ABI.vault, fn, args);
  s.coreSend = (amount) => execFileSync(process.execPath, ["scripts/core.mjs", "activate", s.vault, String(amount)], { encoding: "utf8" });

  s.state = async (note = "") => {
    const [phase, cash, qs, fees, owedMe, bridge, bal] = await Promise.all([
      s.v("phase"), s.v("cash"), s.v("queueState"), s.v("feeState"), s.v("owed", [me]), s.v("bridge"), s.v("balanceOf", [me]),
    ]);
    const ch = await info({ type: "clearinghouseState", user: s.vault });
    const sp = await info({ type: "spotClearinghouseState", user: s.vault });
    const pos = ch.assetPositions.map((p) => `${p.position.coin} ${p.position.szi}`).join(",") || "flat";
    log(`${note} phase=${PHASES[Number(phase)]} cash=${formatUnits(cash, 6)} margin=${ch.marginSummary.accountValue} spot=${sp.balances[0]?.total ?? 0} pos=${pos} ` +
      `round=${qs[0]} unpaidSince=${qs[2]} escrow=${formatUnits(qs[3], 12)} heldFee=${formatUnits(fees[1], 6)} owedMe=${formatUnits(owedMe, 6)} bridge=${bridge[0]} myShares=${formatUnits(bal, 12)}`);
    return { phase: Number(phase), positions: ch.assetPositions.length, margin: Number(ch.marginSummary.accountValue), spot: Number(sp.balances[0]?.total ?? 0), unpaidSince: Number(qs[2]), boundary: Number(qs[1]) };
  };

  s.create = async (config, seed) => {
    const cfg = { manager: me, markets: 0b11, ...config };
    // One creation at a time: approve sets (not adds) the allowance and the new vault is read as the last one.
    const prev = createLock;
    let release;
    createLock = new Promise((r) => (release = r));
    await prev;
    try {
      await s.tx("approve seed", net.usdc, ERC20, "approve", [FACTORY, seed]);
      await sleep(3);
      await s.tx("createVault", FACTORY, ABI.factory, "createVault", [cfg, seed, `Limits ${tag}`, `LIM${tag}`]);
      const n = await read(FACTORY, ABI.factory, "vaultCount");
      s.vault = await read(FACTORY, ABI.factory, "vaults", [n - 1n]);
      log("vault", s.vault);
    } finally {
      release();
    }
  };

  s.waitBoundary = async () => {
    const [, boundary] = await s.v("queueState");
    const wait = Number(boundary) + 4 - now();
    if (wait > 0) {
      log(`waiting ${wait}s for the epoch boundary`);
      await sleep(wait);
    }
  };

  /// If a transfer to HyperCore is stuck (testnet), sends the missing USDC directly on HyperCore so it arrives.
  s.unblock = async () => {
    const b = await s.v("bridge");
    if (Number(b[0]) !== 1) return;
    const sp = await info({ type: "spotClearinghouseState", user: s.vault });
    const spot = BigInt(Math.round(Number(sp.balances[0]?.total ?? 0) * 1e8));
    const need = b[2] + b[1] - spot;
    if (need > 0n) {
      const usdc = (Number(need) / 1e8 + 0.01).toFixed(2);
      log(`push of ${formatUnits(b[1], 8)} USDC stuck in Circle's testnet deposit wallet; sending ${usdc} on HyperCore`);
      s.coreSend(usdc);
      await sleep(4);
    }
    await s.try("rebalance (arrival)", "rebalance");
  };

  /// Orders and forced unwinds pause from 10 s before a boundary until it is settled: settle like the keeper would.
  s.settleIfDue = async () => {
    const [phase, qs] = await Promise.all([s.v("phase"), s.v("queueState")]);
    if (Number(phase) === 5) return;
    const wait = Number(qs[1]) - now();
    if (wait > 10) return;
    if (wait > -3) await sleep(wait + 4);
    await s.try("settleEpoch (keeper)", "settleEpoch");
  };

  s.order = async (coin, side, usd, reduce = false) => {
    await s.settleIfDue();
    const m = net.markets.find((x) => x.name === coin);
    const [, ctxs] = await info({ type: "metaAndAssetCtxs" });
    const cfg = await s.v("config");
    for (let i = 0; i < 3; i++) {
      const o = buildOrder({ perp: m.perp, szDecimals: m.szDecimals, oraclePx: Number(ctxs[m.perp].oraclePx), isBuy: side === "buy", usdValue: usd, bandBps: Number(cfg.rules.priceBandBps), reduceOnly: reduce });
      try {
        await s.tx(`order ${side} ${o.display.coins} ${coin} ~$${o.display.notional.toFixed(2)}${reduce ? " reduce" : ""}`, s.vault, ABI.vault, "submitOrders", [[{ perp: o.perp, isBuy: o.isBuy, reduceOnly: o.reduceOnly, limitPx: o.limitPx, sz: o.sz }]]);
        return true;
      } catch (e) {
        log(`order refused: ${errName(e)}`);
        if (!errName(e).startsWith("OrdersPaused")) return false;
        await s.settleIfDue();
      }
    }
    return false;
  };

  /// Anyone's forced unwind, once a minute, until HyperCore shows no position.
  /// After one forced slice has proven the path, the manager closes the rest with reduce-only orders
  /// (allowed while unwinding or closed) instead of one slice a minute. SLOW_UNWIND=1 keeps the slices.
  s.unwindToFlat = async (max = 6) => {
    let forced = false;
    for (let i = 0; i < max; i++) {
      const st = await s.state("before unwind");
      if (st.positions === 0) return true;
      await s.settleIfDue();
      if (forced && !process.env.SLOW_UNWIND) {
        const ch = await info({ type: "clearinghouseState", user: s.vault });
        for (const { position: p } of ch.assetPositions) {
          await s.order(p.coin, Number(p.szi) > 0 ? "sell" : "buy", Math.abs(Number(p.positionValue)) * 1.05 + 1, true);
        }
        await sleep(6);
        continue;
      }
      forced = await s.try("forceUnwind", "forceUnwind");
      await sleep(forced ? 6 : 62);
    }
    return (await s.state("after unwinds")).positions === 0;
  };

  /// In a closed vault: brings everything home, then pays out the stake and every share.
  s.payout = async () => {
    for (let i = 0; i < 10; i++) {
      const st = await s.state("drain");
      if (st.margin < 1 && st.spot < 1.5) break;
      await s.try("rebalance (bring USDC home)", "rebalance");
      await sleep(8);
    }
    await s.try("releaseStake", "releaseStake");
    const before = await read(net.usdc, ERC20, "balanceOf", [me]);
    const shares = await s.v("balanceOf", [me]);
    if (await s.try(`redeemClosed ${formatUnits(shares, 12)} shares`, "redeemClosed", [shares])) {
      log(`redeemClosed paid ${formatUnits((await read(net.usdc, ERC20, "balanceOf", [me])) - before, 6)} USDC`);
    }
    const owed = await s.v("owed", [me]);
    if (owed > 0n) await s.try(`collect ${formatUnits(owed, 6)} owed`, "collect", [me]);
    await s.state("final");
  };
  return s;
}

const RULES = { priceBandBps: 100, maxTurnoverBps: 100000, notionalCapUsd: 1_000_000_000n };

async function runA() {
  const s = scenario("A");
  const log = s.log;
  // 1x leverage: a position uses all the margin, so an unpaid withdrawal can only be paid by closing some.
  await s.create({ reopens: false, performanceFeeBps: 500, exitBufferBps: 100, exitFeeBps: 100, rules: { ...RULES, maxDrawdownBps: 2500, maxLeverageBps: 10000 } }, 10_000_000n);
  s.coreSend(2);
  await sleep(4);
  await s.try("open", "open");
  s.coreSend(30);
  await sleep(4);
  await s.try("rebalance (spot → margin)", "rebalance");

  await s.tx("approve deposit", net.usdc, ERC20, "approve", [s.vault, 10_000_000n]);
  await s.tx("requestDeposit 10", s.vault, ABI.vault, "requestDeposit", [10_000_000n]);
  const [depRound] = await s.v("queueState");
  await s.waitBoundary();
  await s.try("settleEpoch (deposit)", "settleEpoch");
  await s.unblock();
  await s.try("claimDeposit", "claimDeposit", [depRound]);
  await s.try("rebalance (spot → margin)", "rebalance");
  let st = await s.state("funded");

  await s.order("BTC", "buy", Math.floor(st.margin * 0.95));
  await sleep(6);
  const shares = await s.v("balanceOf", [me]);
  await s.try(`requestRedeem ${formatUnits(shares, 12)} (all)`, "requestRedeem", [shares]);
  const [redRound] = await s.v("queueState");
  await s.waitBoundary();
  await s.try("settleEpoch (withdrawal)", "settleEpoch");
  st = await s.state("after settlement");
  if (!st.unpaidSince) log("withdrawal was paid in full: nothing to force (unexpected)");

  // Before the grace period ends a forced unwind must be refused.
  await s.try("forceUnwind before grace (should be refused)", "forceUnwind");
  const wait = st.unpaidSince + 180 + 3 - now();
  if (wait > 0) {
    log(`waiting ${wait}s for the unpaid grace period`);
    await sleep(wait);
  }
  await s.settleIfDue();
  st = await s.state("grace over");
  await s.try("forceUnwind (unpaid withdrawal, vault still Open)", "forceUnwind");
  await s.state("after forced slice");
  await sleep(8);
  for (let i = 0; i < 3; i++) {
    await s.try("rebalance (bring freed margin home)", "rebalance");
    await sleep(10);
  }
  await s.waitBoundary();
  await s.try("settleEpoch (pays the rest)", "settleEpoch");
  const [assets, remaining] = await s.v("redeemOf", [me, redRound]);
  log(`withdrawal: ${formatUnits(assets, 6)} USDC ready, ${formatUnits(remaining, 12)} shares still waiting`);
  if (assets > 0n) await s.try("claimRedeem", "claimRedeem", [redRound, 50n]);

  await s.try("close (manager ends the vault)", "close");
  await s.unwindToFlat();
  if ((await s.v("redeemOf", [me, redRound]))[1] > 0n) await s.try("releaseRedeem", "releaseRedeem", [redRound]);
  await s.payout();
}

async function runB() {
  const s = scenario("B");
  const log = s.log;
  let st;
  if (process.env.RESUME_B) {
    // Continue a vault that already breached its drawdown limit.
    s.vault = process.env.RESUME_B;
    st = await s.state("resumed");
  } else {
  // A 0.01% drawdown limit: one trade's own fee breaches it.
  await s.create({ reopens: true, performanceFeeBps: 500, exitBufferBps: 200, exitFeeBps: 300, rules: { ...RULES, maxDrawdownBps: 1, maxLeverageBps: 30000 } }, 10_000_000n);
  s.coreSend(2);
  await sleep(4);
  await s.try("open", "open");
  s.coreSend(20);
  await sleep(4);
  await s.try("rebalance (spot → margin)", "rebalance");
  await s.waitBoundary();
  await s.try("settleEpoch (sets the high-water mark)", "settleEpoch");
  await s.unblock();
  await s.try("rebalance", "rebalance");

  for (let i = 0; i < 3; i++) {
    await s.order("BTC", "buy", 20);
    await sleep(6);
    await s.try("checkDrawdown", "checkDrawdown");
    st = await s.state("after trade");
    if (st.phase !== 2) break;
    await s.order("BTC", "sell", 20, true);
    await sleep(6);
    await s.try("checkDrawdown", "checkDrawdown");
    st = await s.state("after round trip");
    if (st.phase !== 2) break;
  }
  }
  if (st.phase !== 2 || !process.env.RESUME_B) {
  if (st.phase !== 4) log(`expected Unwinding, got ${PHASES[st.phase]}`);
  log("manager opening order while unwinding (should be refused: OnlyReducing)");
  await s.order("BTC", "buy", 15);
  await s.unwindToFlat();

  const end = Number(await s.v("exitWindowEnd"));
  await s.try("reopen before the exit window ends (should be refused)", "reopen");
  if (end + 2 > now()) {
    log(`waiting ${end + 2 - now()}s for the exit window`);
    await sleep(end + 2 - now());
  }
  await s.try("reopen (manager, once)", "reopen");
  }
  st = await s.state("reopened");
  if (st.phase === 2) {
    await s.order("BTC", "buy", 15);
    await sleep(6);
    await s.try("checkDrawdown (second breach)", "checkDrawdown");
    st = await s.state("after second breach");
    if (st.phase !== 5) {
      await s.order("BTC", "sell", 15, true);
      await sleep(6);
      await s.try("checkDrawdown (second breach)", "checkDrawdown");
    }
  }
  await s.unwindToFlat();
  await s.payout();
}

const which = (process.argv[2] || "AB").toUpperCase();
const runs = [];
if (which.includes("A")) runs.push(runA().catch((e) => console.log(`${t()} [A] FAILED: ${errName(e)}`)));
if (which.includes("B")) runs.push(runB().catch((e) => console.log(`${t()} [B] FAILED: ${errName(e)}`)));
await Promise.all(runs);
console.log(`${t()} done. wallet HYPE ${formatEther(await publicClient.getBalance({ address: me }))}`);
