// Keeper: does the public upkeep any address may do, and is tipped for settling.
//
//   node scripts/keeper.mjs            loop, every 60 s
//   node scripts/keeper.mjs --once     one pass
//   node scripts/keeper.mjs --dry      only report what it would send
//
// Every call is simulated first; only calls that would succeed are sent, so a pass costs gas only for real work.
import { formatUnits } from "viem";
import { net, deployments, publicClient, walletClient, account, ABI } from "./lib/env.mjs";

const ONCE = process.argv.includes("--once");
const DRY = process.argv.includes("--dry");
const PHASES = ["Unset", "Created", "Open", "ReduceOnly", "Unwinding", "Closed"];
const BPS = 10_000n;
const PRICE_SCALE = 10n ** 27n;
const VIRTUAL_SHARES = 10n ** 6n;

if (!deployments.vaultFactory) {
  console.error(`No deployment for ${net.name}. Run scripts/deploy.js first.`);
  process.exit(1);
}

const me = account().address;
const wallet = walletClient();
const read = (address, abi, functionName, args = []) => publicClient.readContract({ address, abi, functionName, args });

/// Simulates the call and sends it only if it would succeed. Returns true when sent.
async function attempt(label, address, abi, functionName, args = []) {
  try {
    await publicClient.simulateContract({ account: me, address, abi, functionName, args });
  } catch (e) {
    return false; // would revert: nothing to do
  }
  if (DRY) {
    console.log(`  [dry] ${label}`);
    return true;
  }
  const hash = await wallet.writeContract({ address, abi, functionName, args });
  const rc = await publicClient.waitForTransactionReceipt({ hash });
  console.log(`  ${label}: ${rc.status} ${hash}`);
  return rc.status === "success";
}

async function tendVault(vault) {
  const now = BigInt(Math.floor(Date.now() / 1000));
  const phase = Number(await read(vault, ABI.vault, "phase"));
  const name = await read(vault, ABI.vault, "symbol");
  console.log(`${name} ${vault} ${PHASES[phase]}`);

  if (phase === 1) return attempt("open", vault, ABI.vault, "open");
  if (phase < 2) return;

  const [, boundary, unpaidSince] = await read(vault, ABI.vault, "queueState");
  const running = phase >= 2 && phase <= 4;

  if (running && now >= boundary) await attempt("settleEpoch", vault, ABI.vault, "settleEpoch");

  // Drawdown, checked off-chain first so a healthy vault costs nothing.
  if (running) {
    try {
      const [assets, supply, peak, fee, cfg] = await Promise.all([
        read(vault, ABI.vault, "totalAssets"),
        read(vault, ABI.vault, "totalSupply"),
        read(vault, ABI.vault, "drawdownPeak"),
        read(vault, ABI.vault, "feeState"),
        read(vault, ABI.vault, "config"),
      ]);
      const price = ((assets + 1n) * PRICE_SCALE) / (supply + VIRTUAL_SHARES);
      const base = peak > fee[2] ? peak - fee[2] : 0n;
      const dd = BigInt(cfg.rules.maxDrawdownBps);
      if (price * BPS < base * (BPS - dd)) await attempt("checkDrawdown", vault, ABI.vault, "checkDrawdown");
    } catch (e) {
      console.log(`  drawdown read failed: ${e.shortMessage || e.message}`);
    }
  }

  // Forced unwind: unpaid 24 h, or the vault is unwinding / closed with positions left.
  if (unpaidSince !== 0n || phase >= 4) await attempt("forceUnwind", vault, ABI.vault, "forceUnwind");

  // A pending bridge transfer is settled by any call that syncs; rebalance is the cheapest.
  const bridge = await read(vault, ABI.vault, "bridge");
  if (Number(bridge[0]) !== 0 || phase === 5) await attempt("rebalance", vault, ABI.vault, "rebalance");

  const owed = await read(vault, ABI.vault, "owed", [me]);
  if (owed > 0n) await attempt(`collect ${formatUnits(owed, 6)} USDC`, vault, ABI.vault, "collect", [me]);
}

async function tendBuyback() {
  const { feeRouter, buybackSender } = deployments;
  if (feeRouter && (await read(feeRouter, ABI.router, "undistributed")) > 0n) {
    await attempt("FeeRouter.distribute", feeRouter, ABI.router, "distribute");
  }
  // Vault fees owed to the router are pulled by anyone with collect(router).
  if (buybackSender) {
    for (const step of ["depositUsdc", "buyHype", "returnHype", "sendToBurner"]) {
      await attempt(`BuybackSender.${step}`, buybackSender, ABI.sender, step);
    }
  }
}

async function pass() {
  const count = await read(deployments.vaultFactory, ABI.factory, "vaultCount");
  for (let i = 0n; i < count; i++) {
    const vault = await read(deployments.vaultFactory, ABI.factory, "vaults", [i]);
    try {
      await tendVault(vault);
      if (deployments.feeRouter && (await read(vault, ABI.vault, "owed", [deployments.feeRouter])) > 0n) {
        await attempt("collect(feeRouter)", vault, ABI.vault, "collect", [deployments.feeRouter]);
      }
    } catch (e) {
      console.log(`  error: ${e.shortMessage || e.message}`);
    }
  }
  await tendBuyback();
}

console.log(`Keeper on ${net.label} as ${me}${DRY ? " (dry run)" : ""}`);
do {
  await pass().catch((e) => console.error(e.shortMessage || e.message));
  if (!ONCE) await new Promise((r) => setTimeout(r, 60_000));
} while (!ONCE);
