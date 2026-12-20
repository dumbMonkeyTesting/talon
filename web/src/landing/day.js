// A1 · 03 Every 8 hours: one UTC day as a ruler. Deposits (below) and withdrawal requests (above) gather in the open
// round; at 00:00 / 08:00 / 16:00 they all settle at one price. Live = real UTC. Drag the marker, or play the day.
(() => {
  const { reduce, C, rnd, clamp, ease, plate, pad, hms, hm, EPOCH, usd } = T;
  const canvas = document.querySelector(".day-canvas");
  if (!canvas) return;
  const DAY = 86400000, CUT = 30 * 60000;
  const $ = (s) => document.querySelector(s);
  const ui = { round: $(".d-round"), q: $(".d-q"), cut: $(".d-cut"), cd: $(".cd-day"), play: $(".day .play"), live: $(".day .live") };
  let mode = "live", viewT = Date.now(), playFrom = 0, playStart = 0, lastView = viewT;
  const settledAt = new Map(); // boundary → performance.now() when the view crossed it
  const SPEED = DAY / 18000;   // a day in 18 s
  // each vault counts its own rounds from when it opened; the example vault opened 2026-11-01 (illustrative)
  const R0 = Math.floor(Date.UTC(2026, 10, 1) / EPOCH) - 1;

  // illustrative flow per round, seeded by the round number so it is stable while scrubbing
  const cache = new Map();
  function round(r) {
    if (cache.has(r)) return cache.get(r);
    const start = r * EPOCH, n = 6 + Math.floor(rnd(r) * 8), m = 2 + Math.floor(rnd(r + 0.5) * 3);
    const dep = [], red = [];
    for (let i = 0; i < n; i++) {
      const at = start + rnd(r * 31 + i) * (EPOCH - 6 * 60000);
      const amt = Math.round(10 * Math.pow(10, rnd(r * 17 + i) * 2.9));      // $10 … ~$8k
      const cancel = rnd(r * 7 + i) > 0.88 ? at + (r * EPOCH + EPOCH - CUT - at) * rnd(i + r) : 0; // cancelled before the cut-off
      dep.push({ at, amt, cancel });
    }
    for (let i = 0; i < m; i++) red.push({ at: start + rnd(r * 13 + i + 3) * (EPOCH - 6 * 60000), amt: Math.round(50 * Math.pow(10, rnd(r * 5 + i) * 2.2)) });
    const o = { r, start, end: start + EPOCH, dep, red, price: 1.09 + rnd(r * 3.3) * 0.012 };
    cache.set(r, o); return o;
  }

  let geom = null;
  const st = T.stage(canvas, (s) => {
    const { ctx, W, H } = s;
    const now = performance.now();
    if (mode === "live") viewT = Date.now();
    else if (mode === "play") {
      viewT = playFrom + (now - playStart) * SPEED;
      if (viewT - playFrom >= DAY) { goLive(); }
    }
    // mark boundaries crossed since the last frame (forward only), for the settle animation
    const b0 = Math.floor(lastView / EPOCH), b1 = Math.floor(viewT / EPOCH);
    if (b1 > b0 && viewT - lastView < EPOCH) settledAt.set(b1 * EPOCH, now);
    lastView = viewT;

    const small = W < 620;
    const padX = small ? 14 : 28, bandY = Math.round(H * 0.5);
    // a rolling tape: "now" sits at 60%, settled rounds on the left, the coming turns on the right
    const span = small ? DAY * 0.75 : DAY, tA = viewT - span * 0.6, tB = tA + span;
    const X = (t) => padX + ((t - tA) / span) * (W - padX * 2);
    geom = { padX, W, span };
    const font = (sz, w = 400) => `${w} ${sz}px "IBM Plex Mono", monospace`;

    // ruler: hour ticks, labels every 4 h, the past in ink
    ctx.lineWidth = 1;
    for (let h = Math.ceil(tA / 3600000); h * 3600000 <= tB; h++) {
      const t = h * 3600000, x = Math.round(X(t)) + 0.5, major = h % 4 === 0;
      ctx.strokeStyle = C.line; ctx.beginPath(); ctx.moveTo(x, bandY - (major ? 7 : 4)); ctx.lineTo(x, bandY + (major ? 7 : 4)); ctx.stroke();
      if (major && h % 8 !== 0) { ctx.font = font(small ? 9 : 10); ctx.fillStyle = C.grey; ctx.textAlign = "center"; ctx.fillText(hm(t), x, bandY + (small ? 84 : 96)); }
    }
    ctx.fillStyle = C.line; ctx.fillRect(padX, bandY - 0.5, W - padX * 2, 1);
    ctx.fillStyle = C.ink; ctx.fillRect(padX, bandY - 1, X(viewT) - padX, 2);
    ctx.save(); ctx.beginPath(); ctx.rect(padX - 20, 0, W - padX * 2 + 40, H); ctx.clip();

    for (let r = Math.floor(tA / EPOCH); r * EPOCH < tB; r++) {
      const R = round(r);
      const settled = R.end <= viewT;
      // cancel cut-off: the last 30 min before each turn
      { const xa = X(R.end - CUT), xb = X(R.end); ctx.fillStyle = "rgba(192,102,42,.16)"; ctx.fillRect(xa, bandY - 10, xb - xa, 20); }
      const since = settledAt.has(R.end) ? (now - settledAt.get(R.end)) / 1000 : 9;
      const post = X(R.end);
      const items = [...R.dep.map((d, i) => ({ ...d, kind: "dep", i })), ...R.red.map((d, i) => ({ ...d, kind: "red", i }))];
      for (const it of items) {
        if (it.at > viewT || it.at < tA) continue;
        const x = X(it.at), sz = (small ? 6 : 7) + Math.min(11, Math.log10(it.amt) * 3);
        const lane = it.kind === "dep" ? bandY + 16 + (it.i % 4) * 15 : bandY - 16 - sz - (it.i % 2) * 15;
        const cancelled = it.cancel && it.cancel <= viewT;
        if (settled && since < 1.4 && !cancelled) { // the settle: every request in the round is drawn to the post
          const q = ease(since / 1.1);
          ctx.strokeStyle = it.kind === "dep" ? C.ink : C.grey; ctx.globalAlpha = 1 - q;
          ctx.beginPath(); ctx.moveTo(x + sz / 2, lane + sz / 2); ctx.lineTo(x + sz / 2 + (post - x - sz / 2) * q, lane + sz / 2 + (bandY - lane - sz / 2) * q); ctx.stroke();
          ctx.globalAlpha = 1;
        }
        plate(ctx, x, lane, sz, sz, 0.22);
        if (cancelled) { ctx.setLineDash([2, 2]); ctx.strokeStyle = C.grey; ctx.stroke(); ctx.setLineDash([]); continue; }
        if (it.kind === "dep") { ctx.fillStyle = settled ? C.ink : C.paper; ctx.fill(); ctx.strokeStyle = C.ink; ctx.stroke(); }
        else { ctx.fillStyle = settled ? C.grey : C.paper; ctx.fill(); ctx.strokeStyle = C.grey; ctx.stroke(); }
      }
      // the boundary post
      ctx.fillStyle = C.ink; ctx.fillRect(Math.round(post) - 1, bandY - 26, 2, 52);
      ctx.font = font(small ? 9.5 : 11, 500); ctx.textAlign = "center"; ctx.fillStyle = C.ink;
      ctx.fillText(hm(R.end), post, bandY + (small ? 84 : 96));
      if (settled) {
        ctx.font = font(small ? 9.5 : 11); ctx.fillStyle = C.ink2;
        ctx.fillText(`#${R.r - R0} · ${R.price.toFixed(4)}`, post, bandY - (small ? 72 : 84));
        if (since < 2.6 && !reduce) { // the stamp lands at the post for a moment (round-1/C's rust stamp)
          const a = since < 0.18 ? since / 0.18 : 1 - clamp((since - 1.8) / 0.8), z = 1 + (1 - ease(since / 0.25)) * 0.5;
          ctx.save(); ctx.translate(post, bandY - (small ? 44 : 50)); ctx.rotate(-0.12); ctx.scale(z, z);
          ctx.globalAlpha = a; ctx.strokeStyle = C.rust; ctx.lineWidth = 2; ctx.strokeRect(-40, -11, 80, 22);
          ctx.fillStyle = C.rust; ctx.font = font(10, 600); ctx.fillText("SETTLED", 0, 4); ctx.restore(); ctx.globalAlpha = 1; ctx.lineWidth = 1;
        }
      } else if (R.start <= viewT) {
        ctx.font = font(small ? 9.5 : 11); ctx.fillStyle = C.ink3; ctx.fillText("next turn", post, bandY - (small ? 72 : 84));
      }
    }
    ctx.restore();
    ctx.font = font(small ? 9 : 10); ctx.fillStyle = C.ink3; ctx.textAlign = "right";
    if (!small) { ctx.fillText("↑ withdrawal requests", W - padX, bandY - 20); ctx.fillText("↓ deposits", W - padX, bandY + 30); }
    // the marker: real UTC (or the scrubbed time)
    const mx = X(viewT);
    ctx.fillStyle = C.rust; ctx.fillRect(Math.round(mx) - 1, bandY - 34, 2, 68);
    plate(ctx, mx - 7, bandY - 46, 14, 14, 0.28); ctx.fill();
    ctx.font = font(small ? 10 : 11, 500); ctx.fillStyle = C.rustText; ctx.textAlign = "center";
    const d = new Date(viewT);
    ctx.fillText(`${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())} UTC`, mx, bandY - 54);
    ctx.textAlign = "left";

    // readout
    const cur = round(Math.floor(viewT / EPOCH));
    const live = cur.dep.filter((x) => x.at <= viewT && !(x.cancel && x.cancel <= viewT));
    ui.round.innerHTML = `tnMOMO round <b>#${cur.r - R0}</b> open`;
    ui.q.innerHTML = `<b>${usd(live.reduce((a, x) => a + x.amt, 0))}</b> from ${live.length} deposit${live.length === 1 ? "" : "s"} · ${cur.red.filter((x) => x.at <= viewT).length} withdrawals`;
    ui.cut.innerHTML = viewT < cur.end - CUT ? `cancel until <b>${hm(cur.end - CUT)}</b>` : `<b class="r">cancel window closed</b>`;
    ui.cd.textContent = hms(cur.end - viewT);
  });

  function goLive() { mode = "live"; ui.live.disabled = true; ui.play.disabled = false; ui.play.textContent = "Play the day"; st.redraw(); }
  ui.live.addEventListener("click", goLive);
  ui.play.addEventListener("click", () => {
    if (reduce) return;
    mode = "play"; playFrom = viewT; playStart = performance.now(); lastView = viewT;
    ui.play.disabled = true; ui.play.textContent = "Playing…"; ui.live.disabled = false;
  });
  let drag = false;
  // drag the tape: left = forward in time
  let x0 = 0, v0 = 0;
  canvas.addEventListener("pointerdown", (ev) => { drag = true; canvas.setPointerCapture(ev.pointerId); mode = "scrub"; x0 = ev.clientX; v0 = viewT; ui.live.disabled = false; ui.play.disabled = false; ui.play.textContent = "Play the day"; });
  canvas.addEventListener("pointermove", (ev) => { if (!drag) return; viewT = v0 - ((ev.clientX - x0) / (geom.W - geom.padX * 2)) * geom.span; st.redraw(); });
  canvas.addEventListener("pointerup", () => (drag = false));
  if (reduce) setInterval(() => mode === "live" && st.redraw(), 1000);
  T.ok("day");
})();
