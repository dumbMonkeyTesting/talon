// The Docs: a small docs site inside the app (#/docs/<page>). Left: the page list in three groups. Right: the
// sections of the current page, highlighted while you scroll. Each page ends with previous / next.
// The diagrams are SVG built here; most respond to hover, focus or a tap, and a few are small calculators.
// Everything is static except the epoch clock (the time) and the contract list (this network's addresses).
import { TALON_CA } from "./links.js";
import { dep, net, explorerAddr } from "./chain.js";

const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
const money = (v, d = 2) => "$" + Number(v).toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: d });

// ───────── SVG pieces ─────────

/// A node: a plate with cut corners, one text line per "\n". `id` links it to its description and its arrows.
const node = (id, x, y, w, h, text, cls = "") => {
  const c = 7;
  const lines = text.split("\n");
  const mid = y + h / 2;
  return `<g class="n ${cls}" data-id="${id}" tabindex="0" role="button" aria-label="${esc(lines.join(" "))}">
    <polygon points="${x + c},${y} ${x + w - c},${y} ${x + w},${y + c} ${x + w},${y + h - c} ${x + w - c},${y + h} ${x + c},${y + h} ${x},${y + h - c} ${x},${y + c}"/>
    ${lines.map((l, i) => `<text x="${x + w / 2}" y="${mid + (i - (lines.length - 1) / 2) * 15 + 4}" class="${i ? "sub" : ""}">${l}</text>`).join("")}</g>`;
};

/// An arrow from node a to node b through the given points, with an optional label.
const edge = (a, b, pts, label = "", lx = 0, ly = 0, cls = "") =>
  `<g class="e ${cls}" data-a="${a}" data-b="${b}"><polyline points="${pts.map((p) => p.join(",")).join(" ")}" marker-end="url(#ah)"/>${
    label ? label.split("\n").map((l, i) => `<text class="lbl" x="${lx}" y="${ly + i * 13}">${l}</text>`).join("") : ""}</g>`;

const zone = (x, y, w, h, title) =>
  `<g class="zone"><rect x="${x}" y="${y}" width="${w}" height="${h}"/><text x="${x + 12}" y="${y + 20}">${title}</text></g>`;

const svg = (w, h, body, title) =>
  `<svg class="dg" viewBox="0 0 ${w} ${h}" role="group" aria-label="${title}">
    <defs><marker id="ah" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0,0 L10,5 L0,10 z"/></marker></defs>
    ${body}</svg>`;

/// A diagram with a description box under it: hovering, focusing or tapping a node shows that node's text
/// and lights up its arrows. `info` maps node id → [title, text].
const figure = (id, drawing, info, hint, caption) => `
  <figure class="fig" data-fig="${id}">
    <div class="fig-scroll">${drawing}</div>
    <div class="fig-info" aria-live="polite"><b>${hint}</b><span></span></div>
    ${caption ? `<figcaption>${caption}</figcaption>` : ""}
  </figure>`;
const FIG_INFO = {};

// ───────── pages ─────────

const PAGES = [
  { slug: "overview", group: "Start", title: "What Talon is" },
  { slug: "how-it-works", group: "Start", title: "How it works" },
  { slug: "deposit-withdraw", group: "Using Talon", title: "Deposit and withdraw" },
  { slug: "fees", group: "Using Talon", title: "Fees" },
  { slug: "running-a-vault", group: "Using Talon", title: "Running a vault" },
  { slug: "phases", group: "Under the hood", title: "Phases and limits" },
  { slug: "upkeep", group: "Under the hood", title: "Upkeep anyone can run" },
  { slug: "talon", group: "Under the hood", title: "$TALON and the buyback" },
  { slug: "contracts", group: "Under the hood", title: "Contracts and safety" },
];

const sec = (id, title, body) => `<section class="doc-sec" id="d-${id}"><h2>${title}</h2>${body}</section>`;
const note = (text, cls = "") => `<aside class="callout ${cls}">${text}</aside>`;
const steps = (items) => `<ol class="tl">${items.map(([when, title, text]) => `<li><span class="tl-when">${when}</span><div><b>${title}</b><p>${text}</p></div></li>`).join("")}</ol>`;
const table = (head, rows, cls = "") => `<div class="tscroll"><table class="doc-t ${cls}"><thead><tr>${head.map((h) => `<th>${h}</th>`).join("")}</tr></thead><tbody>${
  rows.map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join("")}</tr>`).join("")}</tbody></table></div>`;
const keys = (items) => `<div class="keys">${items.map(([v, k]) => `<div><b>${v}</b><span>${k}</span></div>`).join("")}</div>`;

// ── What Talon is ──

FIG_INFO.money = {
  wallet: ["Your wallet", "You deposit USDC on HyperEVM and get the vault's shares back, an ERC-20 token named tn + ticker. You withdraw by handing shares back."],
  vault: ["The vault contract", "Keeps the books: shares, the deposit and withdrawal queue, the fees and the rules. It checks every order before it reaches Hyperliquid. Nothing in it lets anyone send its money elsewhere."],
  cash: ["USDC kept on HyperEVM", "The instant-exit buffer (1–5% of the vault) plus what the queue needs. Exit now is paid from here, at once."],
  core: ["The vault's Hyperliquid account", "The vault's own address is also an account on Hyperliquid. That is where the margin and positions are. It can only send USDC back to the vault itself."],
  book: ["Hyperliquid order book", "Orders are immediate-or-cancel: they fill now or not at all, so nothing can fill later outside the checks made now."],
  router: ["FeeRouter", "Receives the platform's share of fees and splits it: 50% buyback and burn of $TALON, 20% reserve, 30% operations."],
};
const moneyMap = svg(900, 330,
  zone(10, 10, 560, 310, "HYPEREVM · CONTRACTS") + zone(600, 10, 290, 310, "HYPERCORE · TRADING") +
  node("wallet", 30, 70, 150, 54, "Your wallet\nUSDC · shares", "user") +
  node("vault", 260, 60, 220, 74, "Vault contract\nshares · queue · rules · fees") +
  node("cash", 260, 200, 220, 54, "USDC kept here\nbuffer + queue") +
  node("router", 30, 240, 150, 54, "FeeRouter\nplatform's share", "fee") +
  node("core", 630, 60, 230, 74, "Vault's own account\nmargin · positions", "core") +
  node("book", 630, 230, 230, 54, "Order book\nimmediate-or-cancel", "core") +
  edge("wallet", "vault", [[180, 90], [258, 90]], "deposit", 219, 82) +
  edge("vault", "wallet", [[258, 112], [182, 112]], "withdraw", 219, 128) +
  edge("vault", "cash", [[370, 134], [370, 198]], "holds", 395, 170) +
  edge("vault", "core", [[480, 80], [628, 80]], "orders, checked first", 554, 72, "dash") +
  edge("cash", "core", [[480, 215], [540, 215], [540, 120], [628, 120]], "rebalance", 572, 205) +
  edge("core", "book", [[745, 134], [745, 228]], "orders", 775, 185) +
  edge("cash", "router", [[258, 240], [182, 262]], "fees", 220, 238),
  "Where the money is");

function overview() {
  return `
  ${sec("intro", "In one minute", `
    <p>Talon is a set of trading vaults on Hyperliquid. Anyone can create one and trade perpetuals with it; anyone can deposit USDC and get the vault's shares back.</p>
    <ul class="bl">
      <li><b>The manager can only trade.</b> Every order is checked against the vault's rules on-chain before it is sent. The manager can never move the vault's USDC.</li>
      <li><b>The rules are fixed at creation.</b> Leverage, markets, drawdown limit and fees are written into the vault and can't be changed, by anyone.</li>
      <li><b>No owner, no pause, no upgrade.</b> Nobody can freeze the vaults or change their code.</li>
      <li><b>Fees buy back $TALON.</b> Half of the platform's share of every fee buys $TALON and burns it.</li>
    </ul>
    ${keys([["6", "rules checked on every order"], ["8 h", "between settlements"], ["10 USDC", "the manager's minimum seed"], ["0", "owners, pauses or upgrades"]])}`)}
  ${sec("money", "Where the money is", `
    <p>A vault lives on two sides of Hyperliquid. The contract and part of the USDC are on HyperEVM; the trading happens on HyperCore, in an account that belongs to the vault's own address.</p>
    ${figure("money", moneyMap, FIG_INFO.money, "Tap or hover a box", "Dashed: orders the vault sends after checking them.")}`)}
  ${sec("ca", "$TALON contract", `
    <div class="ca"><span class="ca-k">$TALON CA</span>${TALON_CA
      ? `<code class="ca-v">${esc(TALON_CA)}</code><button class="small ghost" id="caCopy" type="button">Copy</button>`
      : `<b class="ca-v">soon</b>`}</div>`)}
  ${sec("next", "Where to go next", `
    <div class="nextcards">
      ${[["how-it-works", "How it works", "The life of a vault, and the 8-hour epochs."], ["deposit-withdraw", "Deposit and withdraw", "Two ways out, with the numbers."], ["running-a-vault", "Running a vault", "What a manager chooses, and the six rules."]]
        .map(([s, t, d]) => `<a href="#/docs/${s}"><b>${t}</b><span>${d}</span></a>`).join("")}
    </div>`)}`;
}

// ── How it works ──

function howItWorks() {
  return `
  ${sec("life", "The life of a vault", steps([
    ["Day 0", "Create", "The manager picks the rules and fees, a name and a ticker, and puts in a seed of at least 10 USDC. The seed stays locked in the vault while it trades."],
    ["Seconds later", "Activate", "Anyone sends 2 USDC from their Hyperliquid account to the vault's address. Hyperliquid keeps 1 USDC as its new-account fee; now the vault has an account there."],
    ["A block later", "Open", "Anyone opens the vault. Deposits are taken from now on, and its first settlement is at the next epoch turn."],
    ["Every 8 hours", "Settle", "The vault is valued, the share price is set, and the queued deposits and withdrawals are settled at that one price."],
    ["Any time", "Trade", "The manager sends orders; each one passes the six rules first."],
  ]))}
  ${sec("epochs", "Epochs", `
    <p>Everything that changes the number of shares happens at one price, once per epoch. Epochs turn at <b>00:00, 08:00 and 16:00 UTC</b>.</p>
    <div class="clock" data-clock>
      <div class="clock-top"><span class="label">Now</span><b data-now>--:--:--</b><span class="label">UTC · next settlement in</span><b data-left>--:--:--</b></div>
      <div class="clock-bar"><i data-fill></i><em data-mark></em>
        ${[0, 8, 16, 24].map((h) => `<span class="tick" style="left:${(h / 24) * 100}%"><s></s>${String(h % 24).padStart(2, "0")}:00</span>`).join("")}
        ${[8, 16, 24].map((h) => `<span class="pausez" style="left:calc(${(h / 24) * 100}% - 6px)" title="orders pause"></span>`).join("")}
      </div>
      <p class="clock-foot"><span class="sw pause"></span>orders pause from 10 s before each turn until someone settles it</p>
    </div>
    ${steps([
      ["During the epoch", "Requests wait", "Deposits and withdrawals join the open round. A deposit can be cancelled until 30 minutes before its settlement."],
      ["At the turn", "Anyone settles", "The first person to call it is paid a 0.006 USDC tip. On mainnet a keeper does it within seconds."],
      ["After", "Each person collects", "Shares for a deposit, USDC for a withdrawal. Collecting is separate, so settling costs the same however many people are in the round."],
    ])}
    ${note("A request made after a turn but before it is settled joins the round after. So nobody can deposit at a price they can already see.")}`)}
  ${sec("price", "The share price", `
    <p>The price of a share is the vault's net assets divided by its shares. The first share costs 1 USDC.</p>
    <p class="formula">share price = (net assets + 1) ÷ (shares + 10<sup>6</sup> share units)</p>
    <p><b>Net assets</b> = USDC on HyperEVM + USDC on its way to Hyperliquid + the Hyperliquid account's value − what the vault owes (tips and fees). USDC sent to the vault by mistake isn't counted.</p>
    ${note("The +1 and +10<sup>6</sup> make the classic “first depositor inflates the price” trick unprofitable. Every division rounds against the person collecting.", "quiet")}`)}`;
}

// ── Deposit and withdraw ──

function depositWithdraw() {
  return `
  ${sec("deposit", "Deposit", `
    ${steps([
      ["Now", "Request", "Send at least $10 of USDC from HyperEVM. It joins the open round."],
      ["Until 30 min before", "Cancel if you like", "Your USDC comes back in full."],
      ["Next turn", "Priced", "The round settles; your USDC buys shares at that settlement's price."],
      ["After", "Collect", "Collect your shares on the vault page. They are an ERC-20 token, tn + ticker."],
    ])}
    ${note("Deposits beyond the vault's cap are refunded at settlement. The cap grows with the vault's age: $100k for the first 14 days, $3M until 90 days, $5M until 270 days, then $10M.", "quiet")}`)}
  ${sec("withdraw", "Two ways out", `
    <p>Wait for the next settlement and pay no fee, or leave now from the USDC the vault keeps on HyperEVM and pay the exit fee.</p>
    <div class="calc" data-calc="exit">
      <div class="calc-in">
        <label><span class="lt">Your shares are worth</span><span class="pre">$</span><input data-k="v" value="1000" inputmode="decimal"></label>
        <label><span class="lt">Vault's exit fee</span><select data-k="f">${[1, 2, 3, 4, 5].map((f) => `<option value="${f}" ${f === 3 ? "selected" : ""}>${f}%</option>`).join("")}</select></label>
      </div>
      <div class="calc-out two">
        <div><span class="label">Withdraw at settlement</span><b data-o="slow"></b><small data-o="slowNote"></small></div>
        <div><span class="label">Exit now</span><b data-o="fast"></b><small data-o="fastNote"></small></div>
      </div>
    </div>
    ${table(["", "Withdraw at settlement", "Exit now"], [
      ["Fee", "none", "1–5%, set by the vault (no fee while it is unwinding)"],
      ["When", "at the next turn, then collect", "at once"],
      ["Price", "that settlement's price", "the lower of the last settled price and the live price"],
      ["Limit", "pro-rata if cash is short; the rest joins the next round", "“Payable right now” on the vault page, shared first come, first served"],
    ])}
    ${note("The exit fee is at least 1% per 1x of the vault's leverage cap: a 3x vault charges at least 3%, a 5x vault 5%. Of the fee, one fifth goes to the platform; the rest stays in the vault for the people who stay.")}`)}
  ${sec("unpaid", "If a withdrawal isn't paid", `
    <p>When the vault is short of cash, a withdrawal is paid pro-rata and the rest joins the next round. If part of it is still unpaid after <b>24 hours</b>, anyone can force-close a slice of the vault's positions (once a minute) until there is enough cash.</p>`)}
  ${sec("moving", "Moving USDC", `
    <p>Deposits are paid with USDC on HyperEVM. USDC you hold on Hyperliquid can be moved over on the Portfolio page, both ways.</p>
    ${table(["Direction", "How", "Takes"], [
      ["Hyperliquid → HyperEVM", "one signature in your wallet, no gas", "seconds"],
      ["HyperEVM → Hyperliquid", "two transactions: approve, then Circle's deposit wallet", "about a minute"],
    ])}`)}`;
}

// ── Fees ──

FIG_INFO.fees = {
  perf: ["Performance fee · 5–30%", "Only on gains above the vault's highest share price so far (the high-water mark), which never goes down. Held for 3 epochs and given back per share if the price falls meanwhile."],
  exit: ["Exit fee · 1–5%", "Paid by whoever uses Exit now. At least 1% per 1x of the leverage cap."],
  stay: ["Stays in the vault", "Four fifths of every exit fee stay in the vault, for the depositors who stay."],
  mgr: ["Manager · 80%", "The manager's part of the performance fee, once it is released after the 3-epoch hold."],
  router: ["FeeRouter · 20% / one fifth", "The platform's share: 20% of the performance fee and one fifth of the exit fee. It has no owner; anyone can make it split what it holds."],
  burn: ["Buyback and burn · 50%", "Buys HYPE, sends it to Elysium, buys $TALON there and burns it."],
  reserve: ["Reserve · 20%", "Kept as a reserve."],
  ops: ["Operations · 30%", "Pays for running the platform."],
};
const feeMap = svg(900, 300,
  node("exit", 20, 30, 200, 54, "Exit fee 1–5%\nwhoever uses Exit now", "fee") +
  node("perf", 20, 200, 200, 54, "Performance fee 5–30%\non new highs only", "fee") +
  node("stay", 300, 14, 200, 48, "Stays in the vault\nfor those who stay", "ok") +
  node("mgr", 300, 222, 170, 48, "Manager", "user") +
  node("router", 540, 110, 160, 54, "FeeRouter\nthe platform") +
  node("burn", 750, 30, 140, 50, "Buy back and\nburn $TALON", "fee") +
  node("reserve", 750, 118, 140, 40, "Reserve") +
  node("ops", 750, 196, 140, 40, "Operations") +
  edge("exit", "stay", [[220, 48], [298, 38]], "4/5", 258, 36) +
  edge("exit", "router", [[220, 66], [538, 128]], "1/5", 390, 88) +
  edge("perf", "mgr", [[220, 238], [298, 244]], "80%", 258, 234) +
  edge("perf", "router", [[220, 216], [538, 150]], "20%", 390, 172) +
  edge("router", "burn", [[700, 122], [748, 60]], "50%", 712, 84) +
  edge("router", "reserve", [[700, 137], [748, 137]], "20%", 724, 130) +
  edge("router", "ops", [[700, 152], [748, 212]], "30%", 712, 196),
  "Where fees go");

function fees() {
  return `
  ${sec("two", "Two fees, fixed forever", `
    <p>A vault has two fees, both chosen by its manager at creation and never changed. There is no management fee.</p>
    ${table(["Fee", "Range", "Charged", "Who gets it"], [
      ["<b>Performance</b>", "5–30%", "on gains above the high-water mark, at a settlement", "80% manager · 20% platform"],
      ["<b>Exit</b>", "1–5%, ≥ 1% per 1x leverage", "when someone uses Exit now", "4/5 the vault · 1/5 platform"],
    ])}
    ${figure("fees", feeMap, FIG_INFO.fees, "Tap or hover a box to follow the money")}`)}
  ${sec("calc", "Try it", `
    <div class="calc" data-calc="fee">
      <div class="calc-in">
        <label><span class="lt">Vault value at the last high</span><span class="pre">$</span><input data-k="v" value="100000" inputmode="decimal"></label>
        <label><span class="lt">Gain above that high</span><input data-k="g" value="10" inputmode="decimal"><span class="post">%</span></label>
        <label><span class="lt">Performance fee</span><input data-k="r" value="20" inputmode="decimal"><span class="post">%</span></label>
      </div>
      <div class="calc-out">
        <div><span class="label">Fee charged</span><b data-o="fee"></b></div>
        <div><span class="label">Manager</span><b data-o="mgr"></b></div>
        <div><span class="label">Platform</span><b data-o="plat"></b></div>
      </div>
      <div class="bars" data-o="bars"></div>
    </div>`)}
  ${sec("hwm", "High-water mark and the hold", `
    <ul class="bl">
      <li><b>Only new highs pay.</b> The fee is charged at a settlement that sets a new highest share price, on the gain above the old one. The mark never goes down, not even when a vault reopens.</li>
      <li><b>Held for 3 epochs (24 h).</b> If the price falls during the hold, each share gets back the fee on what it fell by.</li>
      <li><b>Later depositors pay nothing for earlier gains.</b> Only the shares that were charged count for the refund.</li>
    </ul>
    ${note("Example: the high was 1.20 and a settlement sets 1.32. With a 20% fee, each share pays 20% of the 0.12 gain, so 0.024. If the price then falls during the next 3 epochs, the fee on the part it fell by goes back to the shares.", "quiet")}`)}`;
}

// ── Running a vault ──

function runningAVault() {
  return `
  ${sec("choose", "What you choose", `
    <p>Everything below is written into the vault at creation and can never change.</p>
    ${table(["Setting", "Allowed", "What it means"], [
      ["Markets", "1–6 of the platform's six", "The perps the vault may trade."],
      ["Max leverage", "up to 10x", "Open positions ≤ leverage × equity. Above 5x is flagged high-risk."],
      ["Price band", "0.5–1%", "How far from the market price an order may be."],
      ["Notional cap", "any USD amount", "The most the vault may have in open positions."],
      ["Turnover cap", "up to 10x per epoch", "The most the vault may trade per epoch, as a multiple of its equity."],
      ["Drawdown limit", "up to 25%", "How far the share price may fall from its high."],
      ["At the drawdown limit", "reduce-only, or close and reopen once", "What happens past the limit (see Phases and limits)."],
      ["Performance fee", "5–30%", "On new highs only."],
      ["Instant-exit buffer", "1–5%", "USDC kept on HyperEVM for Exit now."],
      ["Exit fee", "≥ 1% per 1x leverage, ≤ 5%", "Paid by people using Exit now."],
      ["Seed", "≥ 10 USDC", "Your own money, locked in the vault while it trades."],
    ])}`)}
  ${sec("rules", "The six rules", `
    <p>Every order passes all six on-chain before it is sent. Orders are immediate-or-cancel: they fill now or never.</p>
    ${table(["#", "Rule", "Check"], [
      ["1", "<b>Allowed markets</b>", "the market is one of the vault's"],
      ["2", "<b>Price band</b>", "the order price is within the band of the market price, both sides"],
      ["3", "<b>Leverage cap</b>", "open + pending + this order ≤ cap × equity"],
      ["4", "<b>Notional cap</b>", "total open positions after the order ≤ the cap"],
      ["5", "<b>Turnover cap</b>", "traded this epoch, this order included ≤ cap × equity"],
      ["6", "<b>Drawdown limit</b>", "past it: reduce-only for good, or close and reopen once"],
    ])}
    ${note("Orders that only shrink a position skip the caps, because cutting risk must always work. Orders also count as filled from the moment they are sent, so the checks err toward refusing.", "quiet")}`)}
  ${sec("check", "Check an order", `
    <p>A simplified version of rules 3–5. The vault page runs the real check before you sign anything.</p>
    <div class="calc" data-calc="order">
      <div class="calc-in four">
        <label><span class="lt">Vault equity</span><span class="pre">$</span><input data-k="eq" value="10000" inputmode="decimal"></label>
        <label><span class="lt">Open positions</span><span class="pre">$</span><input data-k="open" value="15000" inputmode="decimal"></label>
        <label><span class="lt">Traded this epoch</span><span class="pre">$</span><input data-k="tr" value="30000" inputmode="decimal"></label>
        <label><span class="lt">New order</span><span class="pre">$</span><input data-k="o" value="20000" inputmode="decimal"></label>
        <label><span class="lt">Max leverage</span><input data-k="lev" value="3" inputmode="decimal"><span class="post">x</span></label>
        <label><span class="lt">Notional cap</span><span class="pre">$</span><input data-k="cap" value="1000000" inputmode="decimal"></label>
        <label><span class="lt">Turnover cap</span><input data-k="turn" value="5" inputmode="decimal"><span class="post">x</span></label>
      </div>
      <ul class="checks" data-o="checks"></ul>
    </div>`)}
  ${sec("start", "Getting it live", steps([
    ["1", "Create", "On the Create page. You sign one transaction (two if USDC needs approving)."],
    ["2", "Activate", "Sends 2 USDC from your Hyperliquid account to the vault's address, creating its account there."],
    ["3", "Open", "In a later block. Then deposits are taken and you can trade."],
  ]))}`;
}

// ── Phases and limits ──

const PHASE_INFO = {
  created: ["Created", "Waiting to be activated and opened.", ["–", "–", "–", "–", "–"]],
  open: ["Open", "Normal life: deposits, withdrawals and trading.", ["yes", "yes", "yes, with the fee", "yes, all six rules", "only after an unpaid withdrawal (24 h)"]],
  reduce: ["Reduce-only", "Past the drawdown limit, in a reduce-only vault. For good.", ["no", "yes", "yes, with the fee", "closing only", "only after an unpaid withdrawal (24 h)"]],
  unwind: ["Unwinding", "Past the drawdown limit, in a close-and-reopen vault. Positions are closed and a 24 h fee-free exit window opens.", ["no", "yes", "yes, no fee", "closing only", "yes, once a minute"]],
  closed: ["Closed", "Ended by the manager, a second breach, or a share worth under 1% of its start. Each share is paid its part of what is left.", ["no (queued ones can be cancelled)", "redeem what is left", "no", "no", "yes, until nothing is open"]],
};
const phaseMap = svg(900, 250,
  node("created", 20, 98, 130, 54, "Created\nseed ≥ 10 USDC") +
  node("open", 250, 98, 130, 54, "Open\ntrading", "ok") +
  node("reduce", 480, 20, 170, 54, "Reduce-only\nfor good", "fee") +
  node("unwind", 480, 176, 170, 54, "Unwinding\n24 h fee-free exit", "fee") +
  node("closed", 750, 98, 130, 54, "Closed\nredeem what's left", "bad") +
  edge("created", "open", [[150, 125], [248, 125]], "activate + open", 199, 116) +
  edge("open", "reduce", [[380, 108], [478, 52]], "drawdown hit", 410, 70) +
  edge("open", "unwind", [[380, 142], [478, 198]], "drawdown hit", 410, 192) +
  edge("unwind", "open", [[480, 220], [315, 220], [315, 154]], "reopen once, after 24 h", 395, 240) +
  edge("open", "closed", [[380, 125], [748, 125]], "manager closes, or share < 1%", 565, 117) +
  edge("reduce", "closed", [[650, 47], [748, 108]], "manager closes", 712, 62) +
  edge("unwind", "closed", [[650, 203], [748, 142]], "second breach", 715, 192),
  "Vault phases");

function phases() {
  return `
  ${sec("map", "The five phases", `
    <p>Click a phase to see what works in it.</p>
    <figure class="fig" data-fig="phases">
      <div class="fig-scroll">${phaseMap}</div>
      <div class="phase-panel" aria-live="polite"></div>
    </figure>`)}
  ${sec("drawdown", "The drawdown limit", `
    <p>Anyone can check the limit at any time; it doesn't wait for the manager's next order, because a liquidation on Hyperliquid would take the whole account.</p>
    ${table(["The vault chose", "Past the limit"], [
      ["<b>Reduce-only</b>", "Moves to Reduce-only for good: only orders that close positions."],
      ["<b>Close and reopen</b>", "Moves to Unwinding: positions are closed and a 24 h fee-free exit window opens. Then the manager may reopen once. The drawdown counter restarts, the high-water mark doesn't. A second breach closes the vault."],
    ])}
    ${note("A share worth less than 1% of where it started, or a negative Hyperliquid balance, closes the vault for good.", "warn")}`)}
  ${sec("closed", "When a vault closes", `
    <ul class="bl">
      <li>All positions are closed.</li>
      <li>Each share is paid its part of the USDC, once nothing reachable is left on Hyperliquid.</li>
      <li>Queued deposits can be cancelled at any time.</li>
      <li>The manager gets the seed shares back.</li>
    </ul>`)}`;
}

// ── Upkeep ──

function upkeep() {
  return `
  ${sec("why", "Why anyone can", `
    <p>A vault never depends on one person showing up. These calls can be made by anyone; none of them can move money to the caller, apart from the settlement tip.</p>
    <p>On the vault page each one is a button, greyed out whenever the contract would refuse it.</p>`)}
  ${sec("list", "The calls", table(["Button", "What it does", "When it works"], [
    ["<b>Settle epoch</b>", "Sets the share price at a turn and settles the queue. Pays the caller 0.006 USDC.", "From each 8-hour turn until someone settles it."],
    ["<b>Check drawdown</b>", "Compares the share price with its high and applies the limit.", "Any time."],
    ["<b>Move USDC</b>", "Keeps the right amount of USDC on HyperEVM and moves the rest to or from Hyperliquid, one transfer at a time.", "Not in the last minute before a turn."],
    ["<b>Force unwind</b>", "Closes one slice of a position at the edge of the price band.", "Once a minute, after a withdrawal has been unpaid 24 h, or while Unwinding or Closed."],
    ["<b>Pay platform fees</b>", "Sends what the vault owes the FeeRouter.", "When something is owed and the vault has the cash."],
  ]))}
  ${sec("transfers", "USDC in flight", `
    <p>A transfer between HyperEVM and Hyperliquid is on neither side for a moment. So the vault allows one at a time, and sets no share price while one is on its way. A transfer that never left fails after a minute; one that left but hasn't arrived is only given up after 8 hours.</p>`)}`;
}

// ── $TALON ──

FIG_INFO.buyback = {
  s1: ["1 · Split fees", "The FeeRouter splits what it received: 50% to the buyback, 20% reserve, 30% operations."],
  s2: ["2 · Move USDC", "The BuybackSender moves all its USDC to its own Hyperliquid spot account."],
  s3: ["3 · Buy HYPE", "Buys HYPE with an immediate-or-cancel order, at most 0.5% above the oracle price and $1,000 a minute."],
  s4: ["4 · Bring HYPE back", "Sends the HYPE back to HyperEVM, keeping a little on Hyperliquid for transfer fees."],
  s5: ["5 · Send to burner", "Sends the HYPE over the bridge to the burner on Elysium."],
  s6: ["6 · Buy and burn", "Every 10 minutes, buys $TALON in the HYPE/TALON pool, moving the price up at most 1%, and burns all of it in the same transaction."],
};
const buybackMap = svg(900, 260,
  zone(10, 10, 270, 240, "HYPEREVM") + zone(300, 10, 290, 240, "HYPERCORE") + zone(610, 10, 280, 240, "ELYSIUM") +
  node("s1", 30, 50, 230, 50, "1 · Split fees\nFeeRouter") +
  node("s2", 30, 170, 230, 50, "2 · Move USDC\nBuybackSender") +
  node("s3", 330, 50, 230, 50, "3 · Buy HYPE\non the spot market", "core") +
  node("s4", 330, 170, 230, 50, "4 · Bring HYPE back\nto HyperEVM", "core") +
  node("s5", 640, 50, 230, 50, "5 · Send to burner\nover the bridge") +
  node("s6", 640, 170, 230, 50, "6 · Buy and burn\n$TALON", "fee") +
  edge("s1", "s2", [[145, 100], [145, 168]], "50%", 165, 138) +
  edge("s2", "s3", [[260, 185], [295, 185], [295, 75], [328, 75]]) +
  edge("s3", "s4", [[445, 100], [445, 168]]) +
  edge("s4", "s5", [[560, 205], [600, 205], [600, 75], [638, 75]]) +
  edge("s5", "s6", [[755, 100], [755, 168]]),
  "The buyback");

function talon() {
  return `
  ${sec("token", "The token", `
    ${keys([["1,000,000,000", "fixed supply"], ["0", "can ever be minted"], ["50%", "of the platform's fees buy it back"]])}
    <p>$TALON has a fixed supply and can only shrink, by burning. It gives no vote, revenue share or claim on any vault.</p>`)}
  ${sec("buyback", "The buyback, step by step", `
    <p>Each step is a separate call that anyone can make, on the $TALON page. Each one acts only on the balance it finds at that moment, and the caller chooses nothing.</p>
    ${figure("buyback", buybackMap, FIG_INFO.buyback, "Tap or hover a step")}
    ${note("Until $TALON launches there is no burner. Steps 1–4 run as usual and the HYPE waits; once the burner is connected (once, for good), all of it buys and burns $TALON.", "quiet")}`)}
  ${sec("why", "Why the HYPE travels", `
    <p>Hyperliquid can only send HYPE to the sender's own address on HyperEVM, and the bridge to Elysium starts on HyperEVM. So the HYPE is bought on Hyperliquid, crosses HyperEVM, and ends on Elysium, where the burner spends it.</p>
    <p>Each burner buy is small on purpose: with the pool's 2% fee each way, front-running one costs 4% to gain 1%.</p>`)}`;
}

// ── Contracts ──

function contracts() {
  const D = dep();
  const rows = [
    ["VaultFactory", D.vaultFactory, "Creates vaults, stores their names and the deposit caps"],
    ["TradingVault", D.tradingVault, "The code every vault runs: shares, queue, fees, rules"],
    ["FeeRouter", D.feeRouter, "Splits platform revenue 50 / 20 / 30"],
    ["BuybackSender", D.buybackSender, "USDC → HYPE → Elysium"],
    ["Security", D.security, "Can lower a vault's deposit cap at once, raise it after 7 days"],
    ["Reserve", D.reserve, "Receives 20% of platform revenue"],
    ["Operations", D.operations, "Receives 30% of platform revenue"],
    ["Treasury", D.treasury, "Connects the burner, once"],
  ].map(([k, a, d]) => [`<b>${k}</b>`, a ? `<a class="mono" href="${explorerAddr(a)}" target="_blank" rel="noopener">${a.slice(0, 6)}…${a.slice(-4)}</a>` : "–", d]);
  const ely = [["$TALON", D.talonToken, "The token"], ["BuybackBurner", D.buybackBurner, "Buys $TALON and burns it"]]
    .map(([k, a, d]) => [`<b>${k}</b>`, a ? `<a class="mono" href="${explorerAddr(a, "elysium")}" target="_blank" rel="noopener">${a.slice(0, 6)}…${a.slice(-4)}</a>` : "not deployed yet", d]);
  return `
  ${sec("list", `Contracts on ${esc(net().label)}`, `
    <h3>HyperEVM</h3>${table(["Contract", "Address", "Role"], rows)}
    <h3>Elysium</h3>${table(["Contract", "Address", "Role"], ely)}`)}
  ${sec("can", "What a vault can send to Hyperliquid", `
    <p>The vault can only build these actions, with every sensitive part fixed in its code. Actions that could give the account away (agent keys, transfers to others) can't be built at all.</p>
    ${table(["Action", "Used for", "Fixed"], [
      ["Limit order", "manager orders, forced unwinds", "always immediate-or-cancel"],
      ["Move between margin and spot", "rebalancing", "own account only"],
      ["Send USDC", "bringing USDC back", "only to the vault itself on HyperEVM"],
      ["Set account mode", "once, when it opens", "standard mode"],
    ])}`)}
  ${sec("threats", "Threats and defences", table(["Threat", "Defence"], [
    ["Manager takes the money", "Only the fixed actions above exist; USDC can only go to the vault's own Hyperliquid account and back."],
    ["Manager trades wildly", "Six on-chain rules on every order, all immediate-or-cancel; caps measured as if pending orders had filled."],
    ["Price set with money in flight", "One transfer at a time; no settlement while one is pending; orders pause 10 s before a turn."],
    ["Front-running a settlement", "Requests after the turn join the next round; cancelling stops 30 min before."],
    ["A fee on a gain that disappears", "3-epoch hold with refunds per share; the high-water mark never resets."],
    ["Unpaid withdrawals", "Paid pro-rata; after 24 h anyone can force-close positions."],
    ["Admin abuse", "No owner, no pause, no upgrade. The only lever is lowering deposit caps."],
  ]))}
  ${note("The contracts are a port of ArgoVault's verified, MIT-licensed source. They have had in-house and AI-assisted review, not an external audit.", "warn")}`;
}

const RENDER = { overview, "how-it-works": howItWorks, "deposit-withdraw": depositWithdraw, fees, "running-a-vault": runningAVault, phases, upkeep, talon, contracts };

// ───────── behaviour ─────────

function wireFigures(root) {
  root.querySelectorAll(".fig[data-fig]").forEach((fig) => {
    const id = fig.dataset.fig;
    const nodes = [...fig.querySelectorAll(".n")];
    const edges = [...fig.querySelectorAll(".e")];
    const pick = (n) => {
      const k = n.dataset.id;
      nodes.forEach((x) => x.classList.toggle("on", x === n));
      edges.forEach((e) => e.classList.toggle("on", e.dataset.a === k || e.dataset.b === k));
      fig.classList.add("focus");
      if (id === "phases") return showPhase(fig, k);
      const [t, d] = FIG_INFO[id]?.[k] || [];
      const box = fig.querySelector(".fig-info");
      if (box && t) { box.querySelector("b").textContent = t; box.querySelector("span").textContent = d; }
    };
    nodes.forEach((n) => {
      n.addEventListener("pointerenter", () => pick(n));
      n.addEventListener("focus", () => pick(n));
      n.addEventListener("click", () => pick(n));
      n.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); pick(n); } });
    });
    if (id === "phases") pick(nodes.find((n) => n.dataset.id === "open"));
  });
}

function showPhase(fig, k) {
  const [title, text, can] = PHASE_INFO[k];
  const labels = ["Deposit", "Withdraw at settlement", "Exit now", "Manager orders", "Force unwind (anyone)"];
  fig.querySelector(".phase-panel").innerHTML = `<b>${title}</b><p>${text}</p><dl>${labels.map((l, i) =>
    `<div class="${/^(no|–)/.test(can[i]) ? "x" : "y"}"><dt>${l}</dt><dd>${can[i]}</dd></div>`).join("")}</dl>`;
}

const num = (el) => { const v = parseFloat(String(el.value).replace(/[, ]/g, "")); return Number.isFinite(v) && v >= 0 ? v : 0; };

function wireCalcs(root) {
  root.querySelectorAll(".calc[data-calc]").forEach((c) => {
    const k = (n) => num(c.querySelector(`[data-k="${n}"]`));
    const o = (n) => c.querySelector(`[data-o="${n}"]`);
    const run = {
      exit() {
        const v = k("v"), f = k("f") / 100;
        o("slow").textContent = money(v);
        o("slowNote").textContent = `no fee · at the next turn, in ${hm(nextTurn() - Date.now() / 1000)}`;
        o("fast").textContent = money(v * (1 - f));
        o("fastNote").textContent = `${money(v * f)} fee: ${money(v * f * 0.8)} stays in the vault, ${money(v * f * 0.2)} to the platform`;
      },
      fee() {
        const v = k("v"), g = k("g") / 100, r = Math.min(k("r"), 30) / 100;
        const fee = v * g * r, mgr = fee * 0.8, plat = fee * 0.2;
        o("fee").textContent = money(fee); o("mgr").textContent = money(mgr); o("plat").textContent = money(plat);
        const parts = [["Manager", mgr, "m"], ["Buyback and burn", plat * 0.5, "b"], ["Reserve", plat * 0.2, "r"], ["Operations", plat * 0.3, "o"]];
        o("bars").innerHTML = `<div class="bar">${parts.map(([, x, cl]) => `<i class="${cl}" style="flex:${fee ? x / fee : 0.25}"></i>`).join("")}</div>
          <div class="bar-k">${parts.map(([l, x, cl]) => `<span><s class="${cl}"></s>${l} ${money(x)}</span>`).join("")}</div>`;
      },
      order() {
        const eq = k("eq"), open = k("open"), tr = k("tr"), ord = k("o"), lev = k("lev"), cap = k("cap"), turn = k("turn");
        const rows = [
          ["Leverage", open + ord, lev * eq, `${money(open + ord, 0)} open after the order, limit ${money(lev * eq, 0)} (${lev}x × ${money(eq, 0)})`, "LeverageCapExceeded"],
          ["Notional cap", open + ord, cap, `${money(open + ord, 0)} open after the order, cap ${money(cap, 0)}`],
          ["Turnover", tr + ord, turn * eq, `${money(tr + ord, 0)} traded this epoch, limit ${money(turn * eq, 0)} (${turn}x × ${money(eq, 0)})`],
        ];
        o("checks").innerHTML = rows.map(([n, have, max, d]) => `<li class="${have <= max ? "ok" : "no"}"><b>${have <= max ? "Passes" : "Refused"}</b><span>${n}</span><small>${d}</small></li>`).join("");
      },
    }[c.dataset.calc];
    c.addEventListener("input", run);
    run();
  });
}

const nextTurn = () => Math.ceil(Date.now() / 1000 / 28800) * 28800;
const hm = (s) => { s = Math.max(0, Math.floor(s)); return `${Math.floor(s / 3600)} h ${String(Math.floor((s % 3600) / 60)).padStart(2, "0")} min`; };
const hms = (s) => { s = Math.max(0, Math.floor(s)); return [s / 3600, (s % 3600) / 60, s % 60].map((x) => String(Math.floor(x)).padStart(2, "0")).join(":"); };

function wireClock(root) {
  const c = root.querySelector("[data-clock]");
  if (!c) return;
  const tick = () => {
    if (!c.isConnected) return clearInterval(timer);
    const now = Date.now() / 1000;
    const day = now % 86400;
    c.querySelector("[data-now]").textContent = hms(day);
    c.querySelector("[data-left]").textContent = hms(nextTurn() - now);
    const pct = (day / 86400) * 100;
    c.querySelector("[data-fill]").style.width = `${pct}%`;
    c.querySelector("[data-mark]").style.left = `${pct}%`;
  };
  const timer = setInterval(tick, 1000);
  tick();
}

/// The right-hand list: the section you're reading is highlighted.
function wireSpy(root) {
  const links = [...root.querySelectorAll(".otp a")];
  const secs = links.map((a) => root.querySelector(a.dataset.to));
  links.forEach((a, i) => a.addEventListener("click", (e) => { e.preventDefault(); secs[i].scrollIntoView({ behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" }); }));
  const io = new IntersectionObserver(() => {
    if (!root.isConnected) return io.disconnect();
    let cur = 0;
    secs.forEach((s, i) => { if (s.getBoundingClientRect().top < innerHeight * 0.35) cur = i; });
    links.forEach((a, i) => a.classList.toggle("on", i === cur));
  }, { rootMargin: "0px 0px -60% 0px", threshold: [0, 1] });
  secs.forEach((s) => io.observe(s));
  links[0]?.classList.add("on");
}

let lastSlug = null;
export function docsPage(app, slug) {
  const i = Math.max(0, PAGES.findIndex((p) => p.slug === slug));
  const page = PAGES[i];
  const prev = PAGES[i - 1];
  const next = PAGES[i + 1];
  const body = RENDER[page.slug]();
  const groups = [...new Set(PAGES.map((p) => p.group))];
  app.innerHTML = `
  <div class="docs">
    <aside class="docs-nav" aria-label="Docs pages">
      ${groups.map((g) => `<div class="dn-group"><span class="label">${g}</span>${PAGES.filter((p) => p.group === g)
        .map((p) => `<a href="#/docs/${p.slug}" class="${p === page ? "on" : ""}" ${p === page ? 'aria-current="page"' : ""}>${p.title}</a>`).join("")}</div>`).join("")}
    </aside>
    <article class="docs-main">
      <p class="label">${page.group}</p>
      <h1>${page.title}</h1>
      ${body}
      <nav class="pn">
        ${prev ? `<a href="#/docs/${prev.slug}" class="prev"><span class="label">Previous</span><b>${prev.title}</b></a>` : "<span></span>"}
        ${next ? `<a href="#/docs/${next.slug}" class="next"><span class="label">Next</span><b>${next.title}</b></a>` : ""}
      </nav>
    </article>
    <nav class="otp" aria-label="On this page"><span class="label">On this page</span>
      ${[...body.matchAll(/<section class="doc-sec" id="(d-[^"]+)"><h2>([^<]+)<\/h2>/g)].map(([, id, t]) => `<a href="#/docs/${page.slug}" data-to="#${id}">${t}</a>`).join("")}
    </nav>
  </div>`;
  if (lastSlug !== page.slug) scrollTo(0, 0);
  lastSlug = page.slug;
  wireFigures(app);
  wireCalcs(app);
  wireClock(app);
  wireSpy(app);
  app.querySelector("#caCopy")?.addEventListener("click", (e) => {
    navigator.clipboard.writeText(TALON_CA).then(() => (e.target.textContent = "Copied"), () => {});
  });
}
