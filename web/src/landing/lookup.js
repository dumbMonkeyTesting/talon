// A1 · 06 The contract: every write function of TradingVault (+ the factory's cap lever), grouped by who may call it.
// Search filters the list; searching for something that isn't there says so plainly, with the reason from the docs.
// Replaces round-1's "No owner. No pause. No upgrade." slogan list: same facts, shown as checkable evidence.
(() => {
  const input = document.querySelector(".lookup input");
  if (!input) return;
  const answer = document.querySelector(".lookup .answer");
  // from contracts/vault/TradingVault.sol and contracts/factory/VaultFactory.sol (function names are real)
  const FN = [
    ["you", "requestDeposit(assets)", "join the open round"],
    ["you", "cancelDeposit(round)", "until 30 min before the turn"],
    ["you", "claimDeposit(round)", "collect your shares"],
    ["you", "requestRedeem(shares)", "leave at the next turn"],
    ["you", "claimRedeem(round, maxRounds)", "collect your USDC"],
    ["you", "instantExit(shares, minAssets)", "leave now, 1–5% fee"],
    ["you", "collect(creditor)", "anything owed to you"],
    ["anyone", "open()", "first price, queue opens"],
    ["anyone", "settleEpoch()", "after the turn, 0.006 USDC tip"],
    ["anyone", "checkDrawdown()", "enforce the drawdown rule"],
    ["anyone", "rebalance()", "move cash to where it's owed"],
    ["anyone", "forceUnwind()", "after 24 h unpaid"],
    ["anyone", "redeemClosed(shares)", "exit a closed vault"],
    ["you", "releaseRedeem(round)", "closed vault: shares back"],
    ["manager", "submitOrders(orders)", "checked against the six rules"],
    ["manager", "close()", "end the vault, all paid out"],
    ["manager", "reopen()", "once, after a drawdown breach"],
    ["manager", "releaseStake()", "seed shares back, once closed"],
    ["security", "lowerCap(vault, newCap)", "VaultFactory · at once"],
    ["security", "announceRaise(vault, newCap)", "VaultFactory · waits 7 days"],
  ];
  // what people search for when they're worried, and the honest answer
  const WORRY = [
    [/paus|freez|halt|stop|suspend/, "No pause function. Nothing can freeze deposits or withdrawals. The manager can close() a vault, which ends it: positions unwind and every share is paid out."],
    [/upgrad|proxy|implement|migrat/, "No upgrade path. Each vault is a fixed clone of one implementation, and no function swaps it."],
    [/own|admin|govern|role/, "No owner and no admin. The closest thing is the security address, which can only lower a deposit cap, or raise it after 7 days. It moves no money."],
    [/withdraw|sweep|rescue|drain|emergenc|transfer|move|send/, "No function sends USDC anywhere but home. On HyperCore the vault can only send USDC to its own HyperEVM address (action 13), and from there only to depositors."],
    [/rule|setlev|setmark|setcap|setband|config|param|set/, "No setter for the rules. They are fixed once, in createVault(), and readable by anyone with config()."],
    [/mint/, "$TALON has no mint function. Supply is 1,000,000,000 and only goes down."],
    [/fee|setfee/, "Fees are set at creation: performance 5–30% above the high-water mark, exit 1–5%. No function changes them later."],
  ];
  const cols = {};
  document.querySelectorAll(".fn-col").forEach((c) => (cols[c.dataset.who] = c.querySelector("ul")));
  const lis = FN.map(([who, sig, note]) => {
    const li = document.createElement("li");
    const name = sig.slice(0, sig.indexOf("("));
    li.innerHTML = `<code><b>${name}</b>${sig.slice(name.length)}</code><span>${note}</span>`;
    li.dataset.k = (name + " " + note).toLowerCase();
    cols[who].appendChild(li);
    return li;
  });
  function run() {
    const q = input.value.trim().toLowerCase().replace(/[()]/g, "");
    let hits = 0;
    lis.forEach((li) => { hits += !q || li.dataset.k.includes(q) ? 1 : 0; });
    // dim the non-matches only when something matched; a miss keeps the whole list readable as the evidence
    lis.forEach((li) => { const on = !q || li.dataset.k.includes(q); li.classList.toggle("dim", !!hits && !on); li.classList.toggle("hit", !!q && on); });
    if (!q) { answer.innerHTML = "&nbsp;"; answer.dataset.s = ""; return; }
    if (hits) { answer.textContent = `${hits} function${hits > 1 ? "s" : ""} match “${q}”.`; answer.dataset.s = "hit"; return; }
    const w = WORRY.find(([re]) => re.test(q));
    answer.textContent = `“${q}”: not in the contract. ` + (w ? w[1] : "No function by that name exists in TradingVault or VaultFactory.");
    answer.dataset.s = "none";
  }
  input.addEventListener("input", run);
  // type a first worry by itself when the section comes into view, once (so the idea is obvious without a click)
  if (!T.reduce) {
    let done = false;
    new IntersectionObserver(([e]) => {
      if (!e.isIntersecting || done || input.value) return; done = true;
      const word = "pause"; let i = 0;
      const tick = setInterval(() => { if (document.activeElement === input) return clearInterval(tick); input.value = word.slice(0, ++i); run(); if (i >= word.length) clearInterval(tick); }, 130);
    }, { threshold: 0.6 }).observe(input);
  }
  T.ok("lookup");
})();
