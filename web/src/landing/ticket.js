// A1 · 02 Six rules: an order ticket checked against an example vault, rule by rule, in the contract's order.
// The first rule that fails stops the check (the contract reverts there); the row and the verdict show the error. (Round 3: stamp removed on request.)
// Until the visitor touches the ticket, it plays a set of example orders, one per rule.
(() => {
  const form = document.querySelector(".ticket");
  if (!form) return;
  const rows = [...document.querySelectorAll(".rules .rule-table tbody tr")];
  const verdict = document.querySelector(".verdict"), vText = verdict.querySelector(".v-text");
  const auto = form.querySelector(".auto");
  // the example vault (tnMOMO): numbers are illustrative, the rules and error names are the contract's
  const V = { markets: ["BTC", "ETH", "HYPE"], band: 0.8, lev: 3, notional: 200000, turnover: 4, dd: 15, equity: 84210, open: 120000, traded: 290000 };
  const fmt = (v) => "$" + Math.round(v).toLocaleString("en-US");

  function read() {
    const f = new FormData(form);
    return { mk: f.get("mk"), side: f.get("side"), size: +f.get("size"), off: +f.get("off"), ro: f.get("ro") === "on", dd: +f.get("dd") };
  }
  function check(o) {
    const expo = V.open + o.size;
    const out = [
      V.markets.includes(o.mk) ? ["ok", o.mk] : ["no", "MarketNotAllowed"],
      Math.abs(o.off) <= V.band ? ["ok", (o.off >= 0 ? "+" : "") + o.off.toFixed(1) + "%"] : ["no", "PriceOutsideBand"],
      o.ro ? ["skip", "skipped, reduce-only"] : expo / V.equity <= V.lev ? ["ok", (expo / V.equity).toFixed(2) + "x after fill"] : ["no", "LeverageCapExceeded"],
      o.ro ? ["skip", "skipped, reduce-only"] : expo <= V.notional ? ["ok", fmt(expo)] : ["no", "NotionalCapExceeded"],
      o.ro ? ["skip", "skipped, reduce-only"] : V.traded + o.size <= V.turnover * V.equity ? ["ok", fmt(V.traded + o.size) + " of " + fmt(V.turnover * V.equity)] : ["no", "TurnoverCapExceeded"],
      o.dd < V.dd || o.ro ? ["ok", o.dd.toFixed(1) + "% of 15%"] : ["no", "OnlyReducing"],
    ];
    // the contract stops at the first failure: later rules are never reached
    const first = out.findIndex(([s]) => s === "no");
    if (first >= 0) for (let i = first + 1; i < 6; i++) out[i] = ["na", "not reached"];
    return { out, first };
  }
  let lastErr = "";
  function render() {
    const o = read();
    form.querySelector(".v-size").textContent = fmt(o.size);
    form.querySelector(".v-off").textContent = (o.off >= 0 ? "+" : "") + o.off.toFixed(1) + "%";
    form.querySelector(".v-dd").textContent = o.dd.toFixed(1) + "%";
    const { out, first } = check(o);
    rows.forEach((tr, i) => {
      const [s, txt] = out[i];
      tr.dataset.s = s;
      tr.querySelector(".res").textContent = (s === "ok" ? "✓ " : s === "no" ? "✕ " : "") + txt;
    });
    if (first < 0) {
      verdict.dataset.s = "ok";
      vText.textContent = `Passes all six. Sent to HyperCore: ${o.side} ${o.mk} ${fmt(o.size)}, IOC${o.ro ? ", reduce-only" : ""}.`;
      lastErr = "";
    } else {
      const err = out[first][1];
      verdict.dataset.s = "no";
      vText.textContent = `Reverted at rule ${first + 1} with ${err}. Nothing reaches the book.`;
      lastErr = err;
    }
  }
  function set(o) {
    form.querySelector(`[name=mk][value=${o.mk}]`).checked = true;
    form.querySelector(`[name=side][value=${o.side}]`).checked = true;
    form.size.value = o.size; form.off.value = o.off; form.ro.checked = !!o.ro; form.dd.value = o.dd ?? 4;
    render();
  }
  // example orders, one per outcome
  const DEMO = [
    { mk: "BTC", side: "long", size: 30000, off: 0.2 },
    { mk: "SOL", side: "long", size: 20000, off: 0.1 },
    { mk: "ETH", side: "short", size: 25000, off: -1.4 },
    { mk: "HYPE", side: "long", size: 140000, off: 0.3 },
    { mk: "BTC", side: "long", size: 90000, off: 0.4 },
    { mk: "ETH", side: "long", size: 55000, off: -0.2 },
    { mk: "BTC", side: "long", size: 10000, off: 0.1, dd: 16 },
    { mk: "BTC", side: "short", size: 40000, off: -0.3, ro: true, dd: 16 },
  ];
  let di = 0, timer = 0, playing = false;
  const step = () => { set(DEMO[di++ % DEMO.length]); };
  function play() { if (playing || T.reduce) return; playing = true; step(); timer = setInterval(step, 3200); }
  function stop() { playing = false; clearInterval(timer); auto.textContent = "yours"; auto.classList.add("off"); }
  form.addEventListener("input", () => { stop(); render(); });
  form.addEventListener("pointerdown", stop, { once: true });
  // only run the demo while the section is on screen
  new IntersectionObserver(([e]) => {
    if (auto.classList.contains("off")) return;
    if (e.isIntersecting) play(); else { playing = false; clearInterval(timer); }
  }, { threshold: 0.35 }).observe(form.closest(".ticket-grid"));
  render();
  T.ok("ticket");
})();
