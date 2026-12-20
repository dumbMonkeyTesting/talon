import "./style.css";
import { docsPage } from "./docs.js";
import { applyLinks } from "./links.js";
import { initTips } from "./tips.js";
import { getAddress, formatUnits, formatEther } from "viem";
import {
  ABI, ERC20, net, dep, networkName, lockedNetwork, setNetwork, evm, ely, read, hl, perpPrices,
  coreUserExists, hlSendUsdc, hlUsdcToEvm, usdcBalances, CDW_ABI, SPOT_DEX, account, connect, onAccount, send, explain, decodeError, explorerTx, explorerAddr,
} from "./chain.js";
import {
  usd, shares, sharePrice, pct, lev, toUsdc, toShares, short, valueOf, sharesFor, minExitFeeBps, buildOrder,
  PHASES, PRICE_SCALE, VIRTUAL_SHARES,
} from "./math.js";

const $ = (s, el = document) => el.querySelector(s);
const app = $("#app");
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

// ───────── shell ─────────

// A locked (production) build has no network switch and no "you are on mainnet" warning.
if (lockedNetwork) {
  $("#net").remove();
  $("#netwarn").remove();
}

function renderHeader() {
  if (!lockedNetwork) {
    $("#net").value = networkName;
    $("#netwarn").hidden = networkName !== "mainnet";
  }
  $("#connect").textContent = account ? short(account) : "Connect wallet";
}
$("#net")?.addEventListener("change", (e) => {
  if (e.target.value === "mainnet" && !confirm("Switch to MAINNET? Transactions there use real funds.")) {
    e.target.value = networkName;
    return;
  }
  setNetwork(e.target.value);
});
$("#connect").addEventListener("click", () => connect().catch((e) => toast(explain(e), true)));
onAccount(() => {
  renderHeader();
  route(true);
});

function toast(msg, isError = false, link) {
  const el = document.createElement("div");
  el.className = "toast" + (isError ? " err" : "");
  el.setAttribute("role", isError ? "alert" : "status");
  // the bar along the bottom shrinks from right to left over the toast's life, then it closes (paused while hovered)
  el.style.setProperty("--life", `${isError ? 12000 : 7000}ms`);
  el.innerHTML = esc(msg) + (link ? ` <a href="${link}" target="_blank" rel="noopener">view</a>` : "") + `<i class="toast-bar" aria-hidden="true"></i>`;
  el.querySelector(".toast-bar").addEventListener("animationend", () => el.remove());
  $("#toasts").append(el);
}

/// Shows a short busy label on a button without letting it grow: its width is held, so it never pushes into
/// the input or column next to it. Returns a function that puts the label and width back.
function busy(button, label) {
  const old = button.textContent;
  button.style.width = `${button.offsetWidth}px`;
  button.style.flex = "none";
  button.style.whiteSpace = "nowrap";
  button.disabled = true;
  button.textContent = label;
  return () => {
    button.disabled = false;
    button.textContent = old;
    button.style.width = button.style.flex = button.style.whiteSpace = "";
  };
}

/// Runs a list of transactions from a button, with status messages, then re-renders the page.
async function act(button, label, steps) {
  const done = busy(button, "…");
  try {
    for (const [i, step] of steps.entries()) {
      button.textContent = steps.length > 1 ? `Sign ${i + 1}/${steps.length}…` : "Sign…";
      const rc = await send(step);
      toast(`${label}${steps.length > 1 ? ` (${i + 1}/${steps.length})` : ""} done`, false, explorerTx(rc.transactionHash, step.side));
    }
    route(true);
    return true;
  } catch (e) {
    toast(`${label}: ${explain(e)}`, true);
    return false;
  } finally {
    done();
  }
}

/// approve (only if the allowance is short) + the call itself.
async function withApproval(spender, amount, step) {
  const allowance = await read(net().usdc, ERC20, "allowance", [account, spender]);
  const steps = [];
  if (allowance < amount) steps.push({ address: net().usdc, abi: ERC20, functionName: "approve", args: [spender, amount] });
  steps.push(step);
  return steps;
}

const needDeploy = () =>
  `<div class="card"><h2>Not deployed on ${net().label}</h2><p>Deploy the contracts first (see README.md), then run <code>node scripts/export-web.js</code>.</p></div>`;

// ───────── router ─────────

/// Renders the page for the current hash. `quiet` (after an action, or a refresh in the background) keeps the
/// page on screen while new data loads, then keeps the scroll position, what was typed and what has focus.
async function route(quiet = false) {
  renderHeader();
  const [, page, arg] = location.hash.split("/");
  document.querySelectorAll("nav a").forEach((a) => a.classList.toggle("on", a.getAttribute("href") === `#/${page || ""}`));
  const kept = quiet ? keepForm() : null;
  if (!quiet) app.innerHTML = `<p class="muted">Loading…</p>`;
  try {
    if (page === "vault" && arg) await vaultPage(getAddress(arg));
    else if (page === "create") await createPage();
    else if (page === "portfolio") await portfolioPage();
    else if (page === "token") await tokenPage();
    else if (page === "docs") docsPage(app, arg);
    else await vaultsPage();
  } catch (e) {
    if (quiet) return toast(explain(e), true);
    app.innerHTML = `<div class="card err"><h2>Error</h2><pre>${esc(explain(e))}</pre></div>`;
  }
  if (kept) kept();
  scrollWrap();
}

/// Wide tables and diagrams scroll sideways inside their own box on small screens (layout only).
function scrollWrap() {
  app.querySelectorAll("table, svg.diagram").forEach((t) => {
    if (t.parentElement.classList.contains("tscroll")) return;
    const w = document.createElement("div");
    w.className = "tscroll";
    t.before(w);
    w.append(t);
  });
}
window.addEventListener("hashchange", () => route());

/// Remembers inputs (by id), scroll and focus; returns a function that puts them back after a re-render.
function keepForm() {
  const values = [...app.querySelectorAll("input[id], select[id]")].map((el) => [el.id, el.type === "checkbox" ? el.checked : el.value]);
  const focused = document.activeElement?.id;
  const y = window.scrollY;
  return () => {
    for (const [id, val] of values) {
      const el = document.getElementById(id);
      if (!el) continue;
      if (el.type === "checkbox") el.checked = val;
      else el.value = val;
      el.dispatchEvent(new Event("input"));
    }
    if (focused) document.getElementById(focused)?.focus({ preventScroll: true });
    window.scrollTo(0, y);
  };
}

// ───────── data ─────────

async function vaultList() {
  const f = dep().vaultFactory;
  const count = await read(f, ABI.factory, "vaultCount");
  return Promise.all(Array.from({ length: Number(count) }, (_, i) => read(f, ABI.factory, "vaults", [BigInt(i)])));
}

async function loadVault(v) {
  const names = ["name", "symbol", "phase", "config", "queueState", "feeState", "lastPrice", "drawdownPeak", "totalSupply",
    "cash", "totalOwed", "stakeShares", "exitWindowEnd", "bridge", "totalAssets"];
  const r = await evm.multicall({ contracts: names.map((functionName) => ({ address: v, abi: ABI.vault, functionName })) });
  const d = { address: v };
  names.forEach((n, i) => (d[n] = r[i].status === "success" ? r[i].result : null));
  d.cap = await read(dep().vaultFactory, ABI.factory, "depositCap", [v]).catch(() => null);
  if (d.phase != null) d.phase = BigInt(d.phase);
  d.phaseName = PHASES[Number(d.phase)];
  return d;
}

/// The user's queue records: the last 30 rounds are scanned (10 days of 8-hour epochs).
async function loadUser(v, d) {
  if (!account) return null;
  const round = d.queueState ? d.queueState[0] : 0n;
  const from = round > 30n ? round - 30n : 0n;
  const rounds = [];
  for (let r = from; r <= round + 1n; r++) rounds.push(r);
  const calls = [
    { address: v, abi: ABI.vault, functionName: "balanceOf", args: [account] },
    { address: v, abi: ABI.vault, functionName: "owed", args: [account] },
    { address: net().usdc, abi: ERC20, functionName: "balanceOf", args: [account] },
    ...rounds.flatMap((r) => [
      { address: v, abi: ABI.vault, functionName: "depositOf", args: [account, r] },
      { address: v, abi: ABI.vault, functionName: "redeemOf", args: [account, r] },
    ]),
  ];
  const res = await evm.multicall({ contracts: calls });
  const ok = (i) => (res[i].status === "success" ? res[i].result : null);
  const u = { balance: ok(0) ?? 0n, owed: ok(1) ?? 0n, usdc: ok(2) ?? 0n, deposits: [], redeems: [] };
  rounds.forEach((r, i) => {
    const dq = ok(3 + i * 2), rq = ok(4 + i * 2);
    if (dq && (dq[0] > 0n)) u.deposits.push({ round: r, queued: dq[0], shares: dq[1], refund: dq[2], settled: r < round });
    if (rq && (rq[0] > 0n || rq[1] > 0n)) u.redeems.push({ round: r, assets: rq[0], remaining: rq[1] });
  });
  return u;
}

const countdownText = (ts) => {
  const s = Number(ts) - Math.floor(Date.now() / 1000);
  if (s <= 0) return "due now: settle";
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
  const pad = (n) => String(n).padStart(2, "0");
  return h ? `in ${h}h ${pad(m)}m ${pad(sec)}s` : `in ${m}m ${pad(sec)}s`;
};
/// A live countdown: every element with data-until (a unix time) is updated each second.
const countdown = (ts) => `<span class="cd" data-until="${Number(ts)}">${countdownText(ts)}</span>`;
setInterval(() => {
  document.querySelectorAll(".cd[data-until]").forEach((el) => {
    el.textContent = countdownText(el.dataset.until);
    el.classList.toggle("due", Number(el.dataset.until) <= Date.now() / 1000);
  });
}, 1000);
const marketNames = (bits) => net().markets.filter((_, i) => (Number(bits) >> i) & 1).map((m) => m.name).join(", ");

// ───────── pages ─────────

async function vaultsPage() {
  if (!dep().vaultFactory) return (app.innerHTML = needDeploy());
  const list = await Promise.all((await vaultList()).map(loadVault));
  app.innerHTML = `
    <div class="row between"><div><p class="label">${esc(net().label)} · ${list.length} vault${list.length === 1 ? "" : "s"} · next settlement ${countdown(Math.ceil(Date.now() / 28800000) * 28800)}</p><h1>Vaults</h1></div><a class="btn" href="#/create">Create a vault</a></div>
    <table>
      <thead><tr><th>Vault</th><th>Phase</th><th>TVL</th><th>Share price</th><th>Markets</th><th>Leverage cap</th><th>Perf fee</th><th>Manager</th></tr></thead>
      <tbody>${list.map((d) => `
        <tr class="click" data-href="#/vault/${d.address}">
          <td><b>${esc(d.name ?? "?")}</b> <span class="muted">${esc(d.symbol ?? "")}</span></td>
          <td><span class="tag ${d.phaseName}">${d.phaseName}</span></td>
          <td>${d.totalAssets != null ? "$" + usd(d.totalAssets) : "–"}</td>
          <td>${d.lastPrice ? sharePrice(d.lastPrice) : "–"}</td>
          <td>${d.config ? marketNames(d.config.markets) : ""}</td>
          <td>${d.config ? lev(d.config.rules.maxLeverageBps) : ""}</td>
          <td>${d.config ? pct(d.config.performanceFeeBps) : ""}</td>
          <td>${d.config ? short(d.config.manager) : ""}</td>
        </tr>`).join("") || `<tr><td colspan="8" class="muted">No vaults yet.</td></tr>`}
      </tbody>
    </table>`;
  app.querySelectorAll("tr.click").forEach((tr) => tr.addEventListener("click", () => (location.hash = tr.dataset.href)));
}

/// How far the live share price is below the drawdown peak (the contract also counts settlement costs, so
/// this can differ slightly from its own measure).
function ddText(d, livePrice) {
  if (!d.drawdownPeak || !livePrice) return "–";
  const peak = Number(d.drawdownPeak), live = Number(livePrice);
  return live >= peak ? "0% (at peak)" : `${((1 - live / peak) * 100).toFixed(2)}%`;
}

async function vaultPage(v) {
  const d = await loadVault(v);
  if (!d.config) throw new Error("Not a vault on this network.");
  const u = await loadUser(v, d);
  const c = d.config;
  const [round, boundary, unpaidSince, escrowed, pendingDeposits, claimable] = d.queueState || [];
  const [peak, held, costs] = d.feeState || [];
  const isManager = account && account === getAddress(c.manager);
  const running = d.phase >= 2n && d.phase <= 4n;
  const coreReady = d.phase === 1n ? await coreUserExists(v).catch(() => false) : true;
  d.coreReady = coreReady;
  const livePrice = d.totalAssets != null ? ((d.totalAssets + 1n) * PRICE_SCALE) / (d.totalSupply + VIRTUAL_SHARES) : null;
  const ch = await hl({ type: "clearinghouseState", user: v }).catch(() => null);
  const spot = await hl({ type: "spotClearinghouseState", user: v }).catch(() => null);
  const bridgeDir = d.bridge ? ["none", "to HyperCore", "to HyperEVM"][Number(d.bridge[0])] : "?";

  app.innerHTML = `
    <div class="row between">
      <div><h1>${esc(d.name)} <span class="muted">${esc(d.symbol)}</span></h1>
        <p class="muted mono"><a href="${explorerAddr(v)}" target="_blank" rel="noopener">${v}</a> · manager ${short(c.manager)}</p></div>
      <span class="tag big ${d.phaseName}">${d.phaseName}</span>
    </div>

    <div class="grid4">
      <div class="stat"><label>Vault value</label><b>${d.totalAssets != null ? "$" + usd(d.totalAssets) : "–"}</b></div>
      <div class="stat"><label>Settled share price</label><b>${d.lastPrice ? sharePrice(d.lastPrice) : "–"}</b><small>live ${livePrice ? sharePrice(livePrice) : "–"}</small></div>
      <div class="stat"><label>Next settlement</label><b>${boundary ? countdown(boundary) : "–"}</b><small>round ${round ?? "–"}</small></div>
      <div class="stat"><label>Deposit cap</label><b>${d.cap != null ? "$" + usd(d.cap, 0) : "–"}</b></div>
      <div class="stat"><label>Queued deposits</label><b>$${usd(pendingDeposits ?? 0n)}</b></div>
      <div class="stat"><label>Queued withdrawals</label><b>${shares(escrowed ?? 0n)} sh</b></div>
      <div class="stat"><label>Cash on HyperEVM</label><b>$${usd(d.cash ?? 0n)}</b><small>owed $${usd(d.totalOwed ?? 0n)}</small></div>
      <div class="stat"><label>Fees held back</label><b>$${usd(held ?? 0n)}</b><small>peak ${peak ? sharePrice(peak) : "–"}</small></div>
      <div class="stat"><label>Drawdown now</label><b>${ddText(d, livePrice)}</b><small>limit ${pct(c.rules.maxDrawdownBps)} → ${c.reopens ? "unwind, reopen once" : "reduce-only"}</small></div>
    </div>
    ${unpaidSince && unpaidSince > 0n ? `<p class="warn">A withdrawal has been unpaid since ${new Date(Number(unpaidSince) * 1000).toUTCString()}. After 24 h anyone can force-unwind.</p>` : ""}

    <div class="cols">
      <div class="card">
        <h2>Rules (fixed at creation)</h2>
        <dl>
          <dt>Markets</dt><dd>${marketNames(c.markets)}</dd>
          <dt>Price band</dt><dd>±${pct(c.rules.priceBandBps)} of oracle</dd>
          <dt>Leverage cap</dt><dd>${lev(c.rules.maxLeverageBps)}</dd>
          <dt>Notional cap</dt><dd>$${usd(c.rules.notionalCapUsd, 0)}</dd>
          <dt>Turnover cap</dt><dd>${lev(c.rules.maxTurnoverBps)} of equity per epoch</dd>
          <dt>Drawdown limit</dt><dd>${pct(c.rules.maxDrawdownBps)} → ${c.reopens ? "close and reopen once" : "reduce-only"}</dd>
          <dt>Performance fee</dt><dd>${pct(c.performanceFeeBps)} above high-water mark</dd>
          <dt>Exit fee (instant)</dt><dd>${pct(c.exitFeeBps)}</dd>
          <dt>Instant-exit buffer</dt><dd>${pct(c.exitBufferBps)} of equity</dd>
        </dl>
      </div>
      <div class="card">
        <h2>On HyperCore</h2>
        ${d.phase === 1n ? `<p>${coreReady ? "Account exists: the vault can be opened." : "No HyperCore account yet. Activate sends 2 USDC from your Hyperliquid account to it (HyperCore keeps 1 as its fee)."}</p>` : ""}
        <dl>
          <dt>Account value</dt><dd>${ch ? "$" + Number(ch.marginSummary.accountValue).toFixed(2) : "–"}</dd>
          <dt>Spot USDC</dt><dd>${spot ? (spot.balances.find((b) => b.coin === "USDC")?.total ?? "0") : "–"}</dd>
          <dt>Withdrawable</dt><dd>${ch ? "$" + Number(ch.withdrawable).toFixed(2) : "–"}</dd>
          <dt>Transfer in flight</dt><dd>${bridgeDir}</dd>
        </dl>
        <table class="small"><thead><tr><th>Market</th><th>Size</th><th>Entry</th><th>uPnL</th></tr></thead><tbody>
          ${ch && ch.assetPositions.length ? ch.assetPositions.map((p) => `<tr><td>${p.position.coin}</td><td>${p.position.szi}</td><td>${p.position.entryPx}</td><td>${Number(p.position.unrealizedPnl).toFixed(2)}</td></tr>`).join("") : `<tr><td colspan="4" class="muted">No positions</td></tr>`}
        </tbody></table>
        <p><a href="${net().hyperliquidApp}/explorer/address/${v}" target="_blank" rel="noopener">Open on Hyperliquid explorer</a></p>
      </div>
    </div>

    ${u ? userSection(d, u) : `<div class="card"><p>Connect a wallet to deposit or withdraw.</p></div>`}

    <div class="card">
      <h2>Upkeep (anyone)</h2>
      <p class="muted">These are permissionless. The settler is tipped 0.006 USDC; the keeper does all of this automatically.</p>
      <div class="row wrap">
        ${d.phase === 1n && !coreReady ? `<button data-a="activate">Activate (2 USDC)</button>` : ""}
        ${d.phase === 1n ? `<button data-a="open">Open vault</button>` : ""}
        ${running ? `<button data-a="settleEpoch">Settle epoch</button><button data-a="checkDrawdown">Check drawdown</button>` : ""}
        ${d.phase >= 2n ? `<button data-a="rebalance">Move USDC (rebalance)</button><button data-a="forceUnwind">Force unwind</button>` : ""}
        ${dep().feeRouter ? `<button data-a="collectRouter">Pay platform fees to FeeRouter</button>` : ""}
      </div>
    </div>

    ${isManager ? managerSection(d) : ""}
  `;
  wireVault(v, d, u);
}


// ───────── which buttons can work right now ─────────

const ZERO_CALLER = "0x0000000000000000000000000000000000000001";
const hhmmss = (ts) => new Date(Number(ts) * 1000).toLocaleTimeString();

/// Turns the contract's refusal into a short reason for the greyed-out button.
function whyNot(e, d) {
  const err = decodeError(e);
  const name = err?.name;
  const arg = err?.args?.[0];
  switch (name) {
    case "TooEarlyToSettle": return `next settlement at ${hhmmss(arg)}`;
    case "UnwindNotArmed": return "only after a withdrawal is unpaid 24 h, or while unwinding / closed";
    case "UnwindTooSoon": return "once a minute: wait a few seconds";
    case "NothingToUnwind": return "no position to close";
    case "OrdersPaused": return "paused until this epoch is settled";
    case "TransferPending": return "a USDC transfer is still on its way";
    case "CoreAccountMissing": return "activate first";
    case "TooEarlyToOpen": return "wait a block after creation";
    case "NotAllowed": return "manager only";
    case "NothingToCollect": return "nothing to collect yet";
    case "TooLateToCancel": return "too close to its settlement";
    case "RoundNotSettled": return "its round is not settled yet";
    case "WrongPhase":
      if (d.phase === 4n && d.exitWindowEnd) return `after the exit window, ${new Date(Number(d.exitWindowEnd) * 1000).toLocaleString()}`;
      return `not while ${d.phaseName}`;
    default: { const text = explain(e); return text.length > 80 ? text.slice(0, 80) + "…" : text; }
  }
}

let whyId = 0;
// open a reason bubble leftward when it would run past the right edge of the screen
["pointerover", "focusin"].forEach((ev) => document.addEventListener(ev, (e) => {
  const wrap = e.target.closest?.(".act");
  const note = wrap?.querySelector("small.why");
  if (!note) return;
  wrap.classList.toggle("flip", wrap.getBoundingClientRect().left + note.offsetWidth > document.documentElement.clientWidth - 8);
}));
function setAvailable(b, ok, why = "") {
  b.disabled = !ok;
  b.title = "";
  let note = b.nextElementSibling?.classList?.contains("why") ? b.nextElementSibling : null;
  if (ok) {
    b.removeAttribute("aria-describedby");
    if (b.parentElement.classList.contains("act")) b.parentElement.removeAttribute("tabindex");
    return note?.remove();
  }
  if (!note) {
    // the reason is a message bubble over its own button, shown on hover, focus or tap (layout only)
    if (!b.parentElement.classList.contains("act")) {
      const wrap = document.createElement("span");
      wrap.className = "act";
      b.before(wrap);
      wrap.append(b);
    }
    note = document.createElement("small");
    note.className = "why";
    note.id = `why${++whyId}`;
    note.setAttribute("role", "tooltip");
    b.after(note);
  }
  b.parentElement.tabIndex = 0; // a disabled button can't take focus; its wrapper can, so taps and Tab show the reason
  b.setAttribute("aria-describedby", note.id);
  note.textContent = why;
}

/// Simulates each action button's call (as the connected wallet, or a neutral address) and greys out the
/// ones the contract would refuse, with its reason. The contract stays the only judge of what is allowed.
async function checkButtons(v, d) {
  const caller = account || ZERO_CALLER;
  const simulate = (fn, args = []) => evm.simulateContract({ account: caller, address: v, abi: ABI.vault, functionName: fn, args });
  const SIMULATED = ["settleEpoch", "checkDrawdown", "forceUnwind", "open", "reopen", "releaseStake", "close", "claimDeposit", "claimRedeem", "cancelDeposit", "releaseRedeem"];
  const now = Math.floor(Date.now() / 1000);
  const [, boundary] = d.queueState || [];
  await Promise.all([...app.querySelectorAll("button[data-a]")].map(async (b) => {
    const a = b.dataset.a;
    if (a === "rebalance") {
      const left = Number(boundary ?? 0n) - now;
      if (d.phase !== 5n && left <= 60) return setAvailable(b, false, left > 0 ? `not in the last minute before settlement (${left} s)` : "settle first");
      if (d.bridge && Number(d.bridge[0]) !== 0) return setAvailable(b, true);
      return setAvailable(b, true);
    }
    if (a === "collectRouter") {
      const owedRouter = await read(v, ABI.vault, "owed", [dep().feeRouter]).catch(() => 0n);
      return setAvailable(b, owedRouter > 0n && (d.cash ?? 0n) > 0n, owedRouter > 0n ? "no USDC on HyperEVM to pay it" : "nothing owed to the platform");
    }
    if (!SIMULATED.includes(a)) return;
    const args = b.dataset.r != null ? [BigInt(b.dataset.r)] : [];
    try {
      await simulate(a, a === "claimRedeem" ? [...args, 50n] : args);
      setAvailable(b, true);
    } catch (e) {
      setAvailable(b, false, whyNot(e, d));
    }
  }));
}

/// Roughly what instantExit can pay now: HyperEVM cash minus debts and minus the queued withdrawals.
function instantRoom(d) {
  const [, , , escrowed] = d.queueState || [];
  const [, held] = d.feeState || [];
  const live = d.totalAssets != null ? ((d.totalAssets + 1n) * PRICE_SCALE) / (d.totalSupply + VIRTUAL_SHARES) : 0n;
  const price = live > (d.lastPrice ?? 0n) ? live : d.lastPrice ?? 0n;
  const kept = (d.totalOwed ?? 0n) + (held ?? 0n) + ((escrowed ?? 0n) * price) / PRICE_SCALE;
  const room = (d.cash ?? 0n) - kept;
  return room > 0n ? room : 0n;
}

function userSection(d, u) {
  const c = d.config;
  const exitFee = d.phase === 4n ? 0 : Number(c.exitFeeBps);
  return `
  <div class="card">
    <h2>Your position</h2>
    <div class="grid4 pos">
      <div class="stat"><label>Shares</label><b>${shares(u.balance)}</b><small>≈ $${d.lastPrice ? usd(valueOf(u.balance, d.lastPrice)) : "–"}</small></div>
      <div class="stat"><label>Wallet USDC</label><b>$${usd(u.usdc)}</b></div>
      <div class="stat"><label>Owed to you</label><b>$${usd(u.owed)}</b>${u.owed > 0n ? `<button class="small" data-a="collectMe">Collect</button>` : ""}</div>
    </div>
    <div class="cols3 pos">
      <div>
        <h3>Deposit</h3>
        <p class="muted">Queued until the next settlement (8-hour epochs, 00/08/16 UTC), then priced. Min $10. Cancel until 30 min before.</p>
        <div class="row"><input id="depAmt" placeholder="USDC" inputmode="decimal"><button data-a="deposit" ${d.phase !== 2n ? "disabled" : ""}>Deposit</button></div>
      </div>
      <div>
        <h3>Withdraw at settlement</h3>
        <p class="muted">No fee. Paid at the next settlement's price; pro-rata if cash is short, the rest carries over.</p>
        <div class="row"><input id="redAmt" placeholder="shares" inputmode="decimal"><button class="small ghost" data-a="maxRed">max</button><button data-a="requestRedeem">Request</button></div>
      </div>
      <div>
        <h3>Exit now</h3>
        <p class="muted">From the instant buffer, ${pct(exitFee)} fee, at the lower of settled and live price. Payable right now: about <b>$${usd(instantRoom(d))}</b>${instantRoom(d) === 0n ? " (queued withdrawals and debts come first; use Withdraw at settlement)" : ""}.</p>
        <div class="row"><input id="exitAmt" placeholder="shares" inputmode="decimal"><button class="small ghost" data-a="maxExit">max</button><button data-a="instantExit">Exit now</button></div>
        <small id="exitQuote" class="muted"></small>
      </div>
    </div>
    ${d.phase === 5n ? `<div class="row"><input id="closedAmt" placeholder="shares"><button data-a="redeemClosed">Redeem from closed vault</button></div>` : ""}
    <h3>Your queue</h3>
    <table class="small"><thead><tr><th>Round</th><th>Type</th><th>Amount</th><th>Status</th><th></th></tr></thead><tbody>
      ${u.deposits.map((x) => `<tr><td>${x.round}</td><td>Deposit</td><td>$${usd(x.queued)}</td>
        <td>${x.settled ? `→ ${shares(x.shares)} sh${x.refund > 0n ? ` + $${usd(x.refund)} refund` : ""}` : "queued"}</td>
        <td>${x.settled ? `<button class="small" data-a="claimDeposit" data-r="${x.round}">Collect shares</button>` : `<button class="small ghost" data-a="cancelDeposit" data-r="${x.round}">Cancel</button>`}</td></tr>`).join("")}
      ${u.redeems.map((x) => `<tr><td>${x.round}</td><td>Withdrawal</td><td>${shares(x.remaining)} sh left</td>
        <td>${x.assets > 0n ? `$${usd(x.assets)} ready` : "waiting"}</td>
        <td>${x.assets > 0n ? `<button class="small" data-a="claimRedeem" data-r="${x.round}">Collect USDC</button>` : d.phase === 5n ? `<button class="small ghost" data-a="releaseRedeem" data-r="${x.round}">Take shares back</button>` : ""}</td></tr>`).join("")}
      ${!u.deposits.length && !u.redeems.length ? `<tr><td colspan="5" class="muted">Nothing queued.</td></tr>` : ""}
    </tbody></table>
  </div>`;
}

function managerSection(d) {
  const c = d.config;
  const allowed = net().markets.filter((_, i) => (Number(c.markets) >> i) & 1);
  return `
  <div class="card manager">
    <h2>Manager</h2>
    ${d.phase < 2n ? `<div class="warn"><p>Not open yet. Step 1: <b>Activate</b> (sends 2 USDC from your Hyperliquid account to the vault's, creating its account there). Step 2, a few seconds later: <b>Open vault</b>. Orders work after that.</p>
      <div class="row wrap">${d.coreReady ? "" : `<button data-a="activate">1. Activate (2 USDC)</button>`}<button data-a="open">2. Open vault</button></div></div>` : ""}
    <div class="row wrap" ${d.phase < 2n ? "hidden" : ""}>
      <select id="oMkt">${allowed.map((m) => `<option value="${m.perp}">${m.name}</option>`).join("")}</select>
      <select id="oSide"><option value="buy">Buy / long</option><option value="sell">Sell / short</option></select>
      <input id="oUsd" placeholder="size in USD" inputmode="decimal">
      <label class="check"><input type="checkbox" id="oReduce"> reduce-only</label>
      <button data-a="order">Send order</button>
    </div>
    <small id="oQuote" class="muted"></small>
    <div class="row wrap">
      ${d.phase === 4n ? `<button data-a="reopen">Reopen (after the exit window)</button>` : ""}
      ${d.phase === 3n || d.phase === 5n ? `<button data-a="releaseStake">Release my stake shares</button>` : ""}
      ${d.phase >= 2n && d.phase <= 4n ? `<button class="danger" data-a="close">End the vault for good</button>` : ""}
    </div>
  </div>`;
}

function wireVault(v, d, u) {
  const V = (functionName, args = []) => ({ address: v, abi: ABI.vault, functionName, args });
  const num = (id) => $(id)?.value.trim();
  const handlers = {
    activate: async (b) => {
      b.disabled = true;
      try {
        await hlSendUsdc(v, 2);
        toast("Activated: 2 USDC sent to the vault on Hyperliquid (1 USDC is HyperCore's new-account fee). Open it next.");
        setTimeout(() => route(true), 3000);
      } catch (e) {
        toast(`Activate: ${explain(e)}`, true);
        b.disabled = false;
      }
    },
    open: (b) => act(b, "Open", [V("open")]),
    settleEpoch: (b) => act(b, "Settle epoch", [V("settleEpoch")]),
    checkDrawdown: async (b) => {
      const before = BigInt(await read(v, ABI.vault, "phase"));
      if (!(await act(b, "Check drawdown", [V("checkDrawdown")]))) return;
      const after = BigInt(await read(v, ABI.vault, "phase"));
      const fresh = await loadVault(v);
      const live = fresh.totalAssets != null ? ((fresh.totalAssets + 1n) * PRICE_SCALE) / (fresh.totalSupply + VIRTUAL_SHARES) : null;
      if (after !== before) toast(`Drawdown limit breached: the vault is now ${PHASES[Number(after)]}.`, true);
      else toast(`Within the limit: drawdown ${ddText(fresh, live)} of ${pct(fresh.config.rules.maxDrawdownBps)} allowed. Nothing changed.`);
    },
    rebalance: async (b) => {
      const [phase, qs] = await Promise.all([read(v, ABI.vault, "phase"), read(v, ABI.vault, "queueState")]);
      const left = Number(qs[1]) - Math.floor(Date.now() / 1000);
      if (BigInt(phase) !== 5n && left <= 60) {
        return toast(`Rebalance does nothing in the last minute before a settlement (${Math.max(left, 0)} s left): a transfer started now could block it. Settle first, then rebalance.`, true);
      }
      const before = await read(v, ABI.vault, "bridge");
      if (!(await act(b, "Rebalance", [V("rebalance")]))) return;
      const after = await read(v, ABI.vault, "bridge");
      const dir = ["", "to HyperCore", "to HyperEVM"][Number(after[0])];
      if (Number(after[0]) !== 0 && after[3] !== before[3]) toast(`Moving ${(Number(after[1]) / 1e8).toFixed(2)} USDC ${dir}. Press again once it has arrived for the next step.`);
      else if (Number(before[0]) !== 0 && Number(after[0]) === 0) toast("The transfer in flight has arrived and is counted.");
      else toast("Nothing to move: USDC is already where the vault wants it (or is margin for open positions).");
    },
    forceUnwind: (b) => act(b, "Force unwind", [V("forceUnwind")]),
    collectRouter: (b) => act(b, "Collect for FeeRouter", [V("collect", [dep().feeRouter])]),
    collectMe: (b) => act(b, "Collect", [V("collect", [account])]),
    deposit: async (b) => act(b, "Deposit", await withApproval(v, toUsdc(num("#depAmt")), V("requestDeposit", [toUsdc(num("#depAmt"))]))),
    cancelDeposit: (b) => act(b, "Cancel deposit", [V("cancelDeposit", [BigInt(b.dataset.r)])]),
    claimDeposit: (b) => act(b, "Collect shares", [V("claimDeposit", [BigInt(b.dataset.r)])]),
    requestRedeem: (b) => act(b, "Request withdrawal", [V("requestRedeem", [toShares(num("#redAmt"))])]),
    claimRedeem: (b) => act(b, "Collect USDC", [V("claimRedeem", [BigInt(b.dataset.r), 50n])]),
    releaseRedeem: (b) => act(b, "Take shares back", [V("releaseRedeem", [BigInt(b.dataset.r)])]),
    maxRed: () => ($("#redAmt").value = formatUnits(u.balance, 12)),
    maxExit: () => {
      // The most the vault can pay now: the free cash covers what you get plus the platform's fifth of the
      // fee, i.e. gross × (1 − 0.8 × fee). 1% kept back for price moves before the transaction lands.
      const feeBps = BigInt(d.phase === 4n ? 0 : Number(d.config.exitFeeBps));
      const gross = (instantRoom(d) * 10000n * 99n) / ((10000n - (feeBps * 8n) / 10n) * 100n);
      const fit = d.lastPrice ? (gross * PRICE_SCALE) / d.lastPrice : 0n;
      $("#exitAmt").value = formatUnits(fit < u.balance ? fit : u.balance, 12);
      quoteExit();
    },
    instantExit: (b) => {
      const sh = toShares(num("#exitAmt"));
      const gross = valueOf(sh, d.lastPrice);
      const minAssets = (gross * BigInt(10000 - Number(d.config.exitFeeBps)) * 98n) / (10000n * 100n); // 2% slippage room
      act(b, "Exit now", [V("instantExit", [sh, minAssets])]);
    },
    redeemClosed: (b) => act(b, "Redeem", [V("redeemClosed", [toShares(num("#closedAmt"))])]),
    order: async (b) => {
      try {
        // Orders pause from 10 s before a boundary until it is settled. Settle first, like the keeper would.
        const steps = [];
        const phase = BigInt(await read(v, ABI.vault, "phase"));
        if (phase !== 5n) {
          const [, boundary] = await read(v, ABI.vault, "queueState");
          const wait = Number(boundary) - Math.floor(Date.now() / 1000);
          if (wait <= 10) {
            if (wait > -3) {
              toast(`Settlement due in ${Math.max(wait, 0)} s; waiting, then settling before the order…`);
              await new Promise((r) => setTimeout(r, (Math.max(wait, 0) + 4) * 1000));
            }
            steps.push(V("settleEpoch"));
          }
        }
        const o = await currentOrder();
        steps.push(V("submitOrders", [[{ perp: o.perp, isBuy: o.isBuy, reduceOnly: o.reduceOnly, limitPx: o.limitPx, sz: o.sz }]]));
        act(b, `${o.isBuy ? "Buy" : "Sell"} ${o.display.coins} ${net().markets.find((x) => x.perp === o.perp).name} at ${o.display.limit}`, steps);
      } catch (e) {
        toast(e.message, true);
      }
    },
    reopen: (b) => act(b, "Reopen", [V("reopen")]),
    releaseStake: (b) => act(b, "Release stake", [V("releaseStake")]),
    close: (b) => confirm("End this vault for good? No new positions can ever be opened.") && act(b, "Close vault", [V("close")]),
  };
  app.querySelectorAll("[data-a]").forEach((b) => b.addEventListener("click", () => handlers[b.dataset.a]?.(b)));
  clearInterval(window.__talonCheck);
  const recheck = () => {
    if (!location.hash.includes(v)) return clearInterval(window.__talonCheck);
    checkButtons(v, d).catch(() => {});
  };
  recheck();
  let lastBoundaryPassed = Number((d.queueState || [])[1] ?? 0n) <= Date.now() / 1000;
  window.__talonCheck = setInterval(() => {
    const passed = Number((d.queueState || [])[1] ?? 0n) <= Date.now() / 1000;
    if (passed !== lastBoundaryPassed || Date.now() % 15000 < 1000) recheck();
    lastBoundaryPassed = passed;
  }, 1000);

  async function quoteExit() {
    const el = $("#exitQuote");
    if (!el) return;
    const sh = toShares(num("#exitAmt") || "0");
    if (!sh || !d.lastPrice) return (el.textContent = "");
    const gross = valueOf(sh, d.lastPrice);
    const fee = d.phase === 4n ? 0n : (gross * BigInt(d.config.exitFeeBps) + 9999n) / 10000n;
    el.textContent = `≈ $${usd(gross - fee)} after a $${usd(fee)} fee (at most; the live price may be lower)`;
  }
  $("#exitAmt")?.addEventListener("input", quoteExit);

  async function currentOrder() {
    const perp = Number($("#oMkt").value);
    const m = net().markets.find((x) => x.perp === perp);
    const px = (await perpPrices())[perp];
    return buildOrder({
      perp, szDecimals: m.szDecimals, oraclePx: px.oraclePx, isBuy: $("#oSide").value === "buy",
      usdValue: Number(num("#oUsd")), bandBps: Number(d.config.rules.priceBandBps), reduceOnly: $("#oReduce").checked,
    });
  }
  const quoteOrder = async () => {
    try {
      const o = await currentOrder();
      $("#oQuote").textContent = `${o.display.coins} ${net().markets.find((x) => x.perp === o.perp).name}, IOC limit ${o.display.limit} (≈ $${o.display.notional.toFixed(2)})`;
    } catch {
      $("#oQuote").textContent = "";
    }
  };
  ["#oMkt", "#oSide", "#oUsd"].forEach((s) => $(s)?.addEventListener("input", quoteOrder));
}

async function createPage() {
  if (!dep().vaultFactory) return (app.innerHTML = needDeploy());
  app.innerHTML = `
  <h1>Create a vault</h1>
  <div class="card">
    <p class="muted">Every choice below is written into the vault's code and can never change. You trade it; you can never move its USDC.</p>
    <div class="form">
      <label>Name <input id="cName" placeholder="Momentum Fund" maxlength="32"></label>
      <label>Ticker <input id="cTicker" placeholder="MOMO" maxlength="8" style="text-transform:uppercase"><small>Share symbol: tn + ticker</small></label>
      <fieldset><legend>Markets</legend>${net().markets.map((m, i) => `<label class="check"><input type="checkbox" class="cMkt" value="${i}" ${i < 2 ? "checked" : ""}> ${m.name}</label>`).join("")}</fieldset>
      <label>Max leverage (x, up to 10) <input id="cLev" value="3" inputmode="decimal"></label>
      <label>Price band (%, 0.5 – 1) <input id="cBand" value="1" inputmode="decimal"></label>
      <label>Notional cap (USD) <input id="cNotional" value="1000000" inputmode="decimal"></label>
      <label>Turnover cap (x equity per epoch, up to 10) <input id="cTurn" value="5" inputmode="decimal"></label>
      <label>Drawdown limit (%, up to 25) <input id="cDd" value="15" inputmode="decimal"></label>
      <label>At the drawdown limit
        <select id="cMode"><option value="0">reduce-only, for good</option><option value="1">close positions, reopen once after 24 h</option></select></label>
      <label>Performance fee (%, 5 – 30) <input id="cPerf" value="20" inputmode="decimal"></label>
      <label>Instant-exit buffer (%, 1 – 5) <input id="cBuf" value="2" inputmode="decimal"></label>
      <label>Exit fee (%, ≥ 1% per 1x leverage, ≤ 5) <input id="cExit" value="3" inputmode="decimal"><small id="cExitMin"></small></label>
      <label>Your seed deposit (USDC, min 10) <input id="cSeed" value="10" inputmode="decimal"><small>Stays in the vault while it trades. Paid from your USDC on HyperEVM<span id="cBal"></span>; USDC on Hyperliquid can be moved here on <a href="#/portfolio">Portfolio</a>.</small></label>
    </div>
    <div class="go-row"><button id="cGo" ${account ? "" : "disabled"}>${account ? "Create vault" : "Connect a wallet first"}</button>
      <span class="info"><button type="button" class="info-btn" aria-label="What happens after creation" aria-describedby="cInfo">i</button>
        <span id="cInfo" role="tooltip" class="info-tip">After creation: <b>Activate</b> (sends 2 USDC from your Hyperliquid account to the vault's address there, creating its account), then <b>Open</b> in a later block.</span></span></div>
    <p id="cErr" class="form-err" role="alert"></p>
  </div>`;
  usdcBalances().then((b) => b && $("#cBal") && ($("#cBal").textContent = ` (you have ${usd(b.evm)})`)).catch(() => {});
  const bps = (id) => Math.round(Number($(id).value) * 100);
  const showMin = () => ($("#cExitMin").textContent = `minimum for this leverage: ${pct(minExitFeeBps(bps("#cLev") * 100))}`);
  // point the info bubble's tail at the icon, wherever the button's width puts it
  const aimTip = () => { const i = $(".info-btn"), row = $(".go-row"); if (i && row) $("#cInfo").style.setProperty("--tail", `${i.offsetLeft + i.offsetWidth / 2 - 7}px`); };
  ["pointerenter", "focusin"].forEach((ev) => $(".info").addEventListener(ev, aimTip));
  $("#cLev").addEventListener("input", showMin);
  showMin();
  $("#cGo").addEventListener("click", async (e) => {
    const markets = [...app.querySelectorAll(".cMkt:checked")].reduce((acc, el) => acc | (1 << Number(el.value)), 0);
    const config = {
      manager: account,
      reopens: $("#cMode").value === "1",
      performanceFeeBps: bps("#cPerf"),
      exitBufferBps: bps("#cBuf"),
      exitFeeBps: bps("#cExit"),
      markets,
      rules: {
        priceBandBps: bps("#cBand"),
        maxDrawdownBps: bps("#cDd"),
        maxLeverageBps: Math.round(Number($("#cLev").value) * 10000),
        maxTurnoverBps: Math.round(Number($("#cTurn").value) * 10000),
        notionalCapUsd: toUsdc($("#cNotional").value),
      },
    };
    const seed = toUsdc($("#cSeed").value);
    const name = $("#cName").value.trim();
    const ticker = $("#cTicker").value.trim().toUpperCase();
    $("#cTicker").value = ticker;
    // The factory's own checks, run here first so nothing is approved or signed for a vault it would refuse.
    const r = config.rules;
    const problems = [
      [!/^[A-Za-z0-9]+([ -][A-Za-z0-9]+)*$/.test(name) || name.length < 3 || name.length > 32, "Name: 3–32 letters or digits, with single spaces or hyphens only between them."],
      [!/^[A-Z0-9]{2,8}$/.test(ticker), "Ticker: 2–8 capital letters or digits."],
      [markets === 0, "Pick at least one market."],
      [!(r.maxLeverageBps > 0 && r.maxLeverageBps <= 100000), "Max leverage: above 0 and at most 10x."],
      [!(r.priceBandBps >= 50 && r.priceBandBps <= 100), "Price band: 0.5% – 1%."],
      [!(r.maxTurnoverBps > 0 && r.maxTurnoverBps <= 100000), "Turnover cap: above 0 and at most 10x."],
      [!(r.maxDrawdownBps > 0 && r.maxDrawdownBps <= 2500), "Drawdown limit: above 0 and at most 25%."],
      [!(r.notionalCapUsd > 0n), "Notional cap: above 0."],
      [!(config.performanceFeeBps >= 500 && config.performanceFeeBps <= 3000), "Performance fee: 5% – 30%."],
      [!(config.exitBufferBps >= 100 && config.exitBufferBps <= 500), "Instant-exit buffer: 1% – 5%."],
      [!(config.exitFeeBps >= minExitFeeBps(r.maxLeverageBps) && config.exitFeeBps <= 500), `Exit fee: ${pct(minExitFeeBps(r.maxLeverageBps))} – 5% for this leverage.`],
      [!(seed >= 10_000_000n), "Seed: at least 10 USDC."],
    ].filter(([bad]) => bad).map(([, msg]) => msg);
    const btn = e.currentTarget;
    const showErr = (msgs) => ($("#cErr").innerHTML = msgs.map((m) => `<span>${esc(m)}</span>`).join(""));
    showErr([]);
    const done = busy(btn, "Checking…");
    let steps;
    try {
      const b = await usdcBalances().catch(() => null);
      if (b && b.evm < seed) problems.push(`You have ${usd(b.evm)} USDC on HyperEVM; move some from HyperCore on the Portfolio page first.`);
      if (problems.length) return showErr(problems);
      const f = dep().vaultFactory;
      steps = await withApproval(f, seed, { address: f, abi: ABI.factory, functionName: "createVault", args: [config, seed, name, ticker] });
    } catch (err) {
      return showErr([explain(err)]);
    } finally {
      done();
    }
    if (!(await act(btn, "Create vault", steps))) return;
    const list = await vaultList();
    location.hash = `#/vault/${list[list.length - 1]}`;
  });
}

async function portfolioPage() {
  if (!dep().vaultFactory) return (app.innerHTML = needDeploy());
  if (!account) return (app.innerHTML = `<div class="card"><p>Connect a wallet to see your positions.</p></div>`);
  const rows = [];
  for (const v of await vaultList()) {
    const d = await loadVault(v);
    const u = await loadUser(v, d);
    if (u.balance > 0n || u.deposits.length || u.redeems.length || u.owed > 0n || getAddress(d.config.manager) === account) rows.push({ d, u });
  }
  const total = rows.reduce((s, { d, u }) => s + (d.lastPrice ? valueOf(u.balance, d.lastPrice) : 0n), 0n);
  const bal = await usdcBalances().catch(() => null);
  app.innerHTML = `
    <h1>Portfolio</h1>
    <div class="grid4"><div class="stat"><label>Value of your shares</label><b>$${usd(total)}</b></div>
      <div class="stat"><label>USDC on HyperEVM</label><b>${bal ? usd(bal.evm) : "–"}</b></div>
      <div class="stat"><label>USDC on HyperCore spot</label><b>${bal ? bal.spot.toFixed(2) : "–"}</b></div>
      <div class="stat"><label>USDC on HyperCore perp</label><b>${bal ? bal.perp.toFixed(2) : "–"}</b></div></div>
    <div class="card">
      <h2>Move your USDC</h2>
      <div class="row move"><input id="toEvmAmt" placeholder="USDC" inputmode="decimal"><button id="toEvm">HyperCore → HyperEVM</button></div>
      <div class="row move"><input id="toCoreAmt" placeholder="USDC" inputmode="decimal"><button id="toCore">HyperEVM → HyperCore spot</button></div>
    </div>
    <table><thead><tr><th>Vault</th><th>Phase</th><th>Shares</th><th>Value</th><th>Queued</th><th>Ready to collect</th><th></th></tr></thead><tbody>
    ${rows.map(({ d, u }) => `<tr>
      <td><b>${esc(d.name)}</b> <span class="muted">${esc(d.symbol)}</span>${getAddress(d.config.manager) === account ? ` <span class="tag">manager</span>` : ""}</td>
      <td>${d.phaseName}</td><td>${shares(u.balance)}</td><td>$${d.lastPrice ? usd(valueOf(u.balance, d.lastPrice)) : "–"}</td>
      <td>${u.deposits.filter((x) => !x.settled).length + u.redeems.filter((x) => x.assets === 0n).length}</td>
      <td>${u.deposits.filter((x) => x.settled).length + u.redeems.filter((x) => x.assets > 0n).length + (u.owed > 0n ? 1 : 0)}</td>
      <td><a href="#/vault/${d.address}">open</a></td></tr>`).join("") || `<tr><td colspan="7" class="muted">Nothing here yet.</td></tr>`}
    </tbody></table>`;
  $("#toEvm").addEventListener("click", async (e) => {
    const amt = Number($("#toEvmAmt").value);
    if (!(amt > 0)) return toast("Enter an amount.", true);
    e.target.disabled = true;
    try {
      const before = (await usdcBalances()).evm;
      await hlUsdcToEvm(amt);
      toast(`Sent ${amt} USDC to HyperEVM; waiting for it to arrive…`);
      for (let i = 0; i < 20 && (await usdcBalances()).evm === before; i++) await new Promise((r) => setTimeout(r, 3000));
      route(true);
    } catch (err) {
      toast(explain(err), true);
      e.target.disabled = false;
    }
  });
  $("#toCore").addEventListener("click", async (e) => {
    const amount = toUsdc($("#toCoreAmt").value || "0");
    if (amount <= 0n) return toast("Enter an amount.", true);
    const steps = await withApproval(net().coreDepositWallet, amount, { address: net().coreDepositWallet, abi: CDW_ABI, functionName: "deposit", args: [amount, SPOT_DEX] });
    await act(e.target, "Deposit to HyperCore", steps);
  });
}

async function tokenPage() {
  const D = dep();
  const ElyRead = (address, abi, functionName, args = []) => ely.readContract({ address, abi, functionName, args });
  const [supply, burned, spent, nextBuy, undistributed, routerUsdc, senderUsdc, senderHype, senderBurner] = await Promise.all([
    D.talonToken ? ElyRead(D.talonToken, ABI.token, "totalSupply").catch(() => null) : null,
    D.buybackBurner ? ElyRead(D.buybackBurner, ABI.burner, "totalTalonBurned").catch(() => null) : null,
    D.buybackBurner ? ElyRead(D.buybackBurner, ABI.burner, "totalHypeSpent").catch(() => null) : null,
    D.buybackBurner ? ElyRead(D.buybackBurner, ABI.burner, "nextBuy").catch(() => null) : null,
    D.feeRouter ? read(D.feeRouter, ABI.router, "undistributed").catch(() => null) : null,
    D.feeRouter ? read(D.feeRouter, ABI.router, "totalOwed").catch(() => null) : null,
    D.buybackSender ? read(net().usdc, ERC20, "balanceOf", [D.buybackSender]).catch(() => null) : null,
    D.buybackSender ? evm.getBalance({ address: D.buybackSender }).catch(() => null) : null,
    D.buybackSender ? read(D.buybackSender, ABI.sender, "burner").catch(() => null) : null,
  ]);
  const noBurner = senderBurner != null && /^0x0+$/.test(senderBurner);
  const fmtT = (x) => (x == null ? "–" : Number(formatEther(x)).toLocaleString(undefined, { maximumFractionDigits: 0 }));
  app.innerHTML = `
    <h1>$TALON</h1>
    <div class="grid4">
      <div class="stat"><label>Supply</label><b>${fmtT(supply)}</b></div>
      <div class="stat"><label>Burned by buybacks</label><b>${fmtT(burned)}</b></div>
      <div class="stat"><label>HYPE spent on buybacks</label><b>${spent == null ? "–" : Number(formatEther(spent)).toFixed(4)}</b></div>
      <div class="stat"><label>FeeRouter to split <span class="tip" tabindex="0" aria-label="Owed, unpaid: $${routerUsdc == null ? "–" : usd(routerUsdc)}">i<span class="tip-msg" role="tooltip">owed, unpaid $${routerUsdc == null ? "–" : usd(routerUsdc)}</span></span></label><b>$${undistributed == null ? "–" : usd(undistributed)}</b></div>
    </div>
    <div class="cols">
      <div class="card">
        <h2>Where platform fees go</h2>
        <p>20% of every performance fee and exit fee goes to the FeeRouter, which splits it: <b>50% buyback and burn</b>, 20% reserve, 30% operations.</p>
        <p>Buyback: each step is a separate call anyone can make.</p>
        <ol class="steps">
          ${[
            [D.feeRouter, "distribute", "Split the fees", "", "Split fees"],
            [D.buybackSender, "depositUsdc", "USDC to HyperCore spot", "", "Move USDC"],
            [D.buybackSender, "buyHype", "Buy HYPE", "", "Buy HYPE"],
            [D.buybackSender, "returnHype", "HYPE to HyperEVM", "", "Bring HYPE back"],
            [D.buybackSender, "sendToBurner", "HYPE to the Elysium burner", "", "Send to burner"],
            [D.buybackBurner, "buy", "Buy and burn $TALON on Elysium", "in the HYPE/TALON pool, at most a 1% price rise per call, every 10 min", "Buy and burn"],
          ].filter(([a]) => a).map(([, fn, title, note, label]) => `<li><div><b>${title}</b>${note ? `<small>${note}</small>` : ""}</div><button data-s="${fn}" disabled>${label}</button></li>`).join("")}
        </ol>
        ${noBurner ? `<p class="muted">No burner yet: $TALON hasn't launched. The HYPE waits in the BuybackSender until the burner is connected (once), then all of it buys and burns $TALON.</p>` : ""}
        ${nextBuy ? `<p class="muted">Next burner buy would spend ${Number(formatEther(nextBuy[1])).toFixed(6)} HYPE.</p>` : ""}
      </div>
      <div class="card">
        <h2>Contracts on ${net().label}</h2>
        <dl class="mono">
          ${[["VaultFactory", D.vaultFactory], ["TradingVault", D.tradingVault], ["FeeRouter", D.feeRouter], ["BuybackSender", D.buybackSender], ["Security (cap brake)", D.security], ["Reserve", D.reserve], ["Operations", D.operations], ["Treasury", D.treasury]]
            .map(([k, a]) => `<dt>${k}</dt><dd>${a ? `<a href="${explorerAddr(a)}" target="_blank" rel="noopener">${short(a)}</a>` : "–"}</dd>`).join("")}
          ${[["$TALON (Elysium)", D.talonToken], ["BuybackBurner (Elysium)", D.buybackBurner]]
            .map(([k, a]) => `<dt>${k}</dt><dd>${a ? `<a href="${explorerAddr(a, "elysium")}" target="_blank" rel="noopener">${short(a)}</a>` : "–"}</dd>`).join("")}
        </dl>
      </div>
    </div>`;
  const step = {
    distribute: [D.feeRouter, ABI.router], depositUsdc: [D.buybackSender, ABI.sender], buyHype: [D.buybackSender, ABI.sender],
    returnHype: [D.buybackSender, ABI.sender], sendToBurner: [D.buybackSender, ABI.sender], buy: [D.buybackBurner, ABI.burner, "elysium"],
  };
  // each step is enabled only if the contract would accept it right now (a dry run, as the wallet or a neutral address)
  const caller = account || ZERO_CALLER;
  app.querySelectorAll("[data-s]").forEach((b) => {
    const [address, abi, side] = step[b.dataset.s];
    (side === "elysium" ? ely : evm).simulateContract({ account: caller, address, abi, functionName: b.dataset.s })
      // distribute() never refuses, it just does nothing with $0 to split
      .then(() => (b.disabled = b.dataset.s === "distribute" && undistributed === 0n), () => (b.disabled = true));
    b.addEventListener("click", () => act(b, b.textContent, [{ address, abi, functionName: b.dataset.s, side }]));
  });
}

applyLinks();
initTips();
renderHeader();
route();
