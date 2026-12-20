// TESTNET ONLY. Generates build/fast-contracts: a copy of contracts/ where an epoch lasts EPOCH_MINUTES
// (default 3) instead of 8 hours, and UNPAID_GRACE / EXIT_WINDOW of GRACE_MINUTES (default 3) instead of
// 24 hours, so settlement, forced unwinds and reopening can be tested without waiting. Nothing else changes.
// The real contracts in contracts/ are never touched. Compile and deploy with hardhat.fast.config.js.
const fs = require("fs");
const path = require("path");

const minutes = Number(process.env.EPOCH_MINUTES || 3);
const src = path.join(__dirname, "..", "contracts");
const dst = path.join(__dirname, "..", "build", "fast-contracts");
fs.rmSync(dst, { recursive: true, force: true });
fs.cpSync(src, dst, { recursive: true });

let changed = 0;
for (const file of ["vault/EpochQueue.sol", "risk/RiskLedger.sol"]) {
  const p = path.join(dst, file);
  const before = fs.readFileSync(p, "utf8");
  const after = before.replace(/EPOCH_LENGTH = 8 hours;/, `EPOCH_LENGTH = ${minutes} minutes; // FAST TEST BUILD`);
  if (after === before) throw new Error(`EPOCH_LENGTH not found in ${file}`);
  fs.writeFileSync(p, after);
  changed++;
}
// The two 24-hour timers in TradingVault: how long a withdrawal may stay unpaid before anyone can
// force-unwind, and the fee-free exit window after a drawdown before the manager may reopen.
const grace = Number(process.env.GRACE_MINUTES || minutes);
const tv = path.join(dst, "vault/TradingVault.sol");
let code = fs.readFileSync(tv, "utf8");
for (const name of ["UNPAID_GRACE", "EXIT_WINDOW"]) {
  const next = code.replace(`${name} = 24 hours;`, `${name} = ${grace} minutes; // FAST TEST BUILD`);
  if (next === code) throw new Error(`${name} not found`);
  code = next;
}
fs.writeFileSync(tv, code);
console.log(`build/fast-contracts: epoch = ${minutes} min, unpaid grace and exit window = ${grace} min`);
