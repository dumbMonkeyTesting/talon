// A1 · 01 How it works: one vault plate is built while the four steps scroll past.
// Scroll gives P in [0,4] (Create, Activate, Open, Trade). The stage is CSS-sticky; the page scrolls normally.
// Idea from argovault's sticky "hull" illustration; drawn here with Talon's own mark: orders literally pass the keyhole.
(() => {
  const { reduce, C, clamp, ease, plate, usd } = T;
  const canvas = document.querySelector(".story-canvas");
  if (!canvas) return;
  const PLATE = new Path2D(T.PLATE), KEY = new Path2D(T.KEY), MARK = new Path2D(T.MARK);
  const hIn = document.querySelector(".h-in"), hPx = document.querySelector(".h-out"), hOrd = document.querySelector(".h-ord");
  const steps = [...document.querySelectorAll(".step")];
  let P = 0; // scroll progress through the steps, 0..4

  const RULES = [["markets", "BTC · ETH · HYPE"], ["band", "±0.8%"], ["leverage", "3x"], ["notional", "$200k"], ["turnover", "4x / epoch"], ["drawdown", "15%"]];
  const ERRS = ["MarketNotAllowed", "PriceOutsideBand", "LeverageCapExceeded", "NotionalCapExceeded", "TurnoverCapExceeded", "OnlyReducing"];
  // the order's route through the keyhole, in mark units: the bow, down the neck, along the curl
  const ROUTE = [[44, 24], [44, 31], [43, 46], [45, 59], [53, 68], [64, 75], [76, 79.5]];
  const deposits = [], orders = [];
  let sent = 0, refused = 0, nextOrder = 0, nextDep = 0, flash = 0, lastT = 0, popups = [];

  function along(pts, k) { // point at fraction k of a polyline
    const seg = []; let L = 0;
    for (let i = 1; i < pts.length; i++) { const d = Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]); seg.push(d); L += d; }
    let d = clamp(k) * L;
    for (let i = 0; i < seg.length; i++) { if (d <= seg[i]) { const f = d / seg[i]; return [pts[i][0] + (pts[i + 1][0] - pts[i][0]) * f, pts[i][1] + (pts[i + 1][1] - pts[i][1]) * f]; } d -= seg[i]; }
    return pts[pts.length - 1];
  }

  const st = T.stage(canvas, (s, t) => {
    const { ctx, W, H } = s;
    const dt = Math.min(0.05, t - lastT); lastT = t;
    const small = W < 560;
    const e1 = clamp(P), e2 = clamp(P - 1), e3 = clamp(P - 2), e4 = clamp(P - 3);
    const S = Math.min(W * (small ? 0.46 : 0.5), H * 0.6);
    const cx = W * (small ? 0.47 : 0.5), cy = H * 0.5;
    const x0 = cx - S / 2, y0 = cy - S / 2, k = S / 84;
    const toPx = (u, v) => [x0 + (u - 8) * k, y0 + (v - 8) * k];
    const font = (sz, w = 400) => `${w} ${sz}px "IBM Plex Mono", monospace`;
    const fs = small ? 9.5 : 11;

    // ── HyperCore, the far side (always faintly there, so the plate has somewhere to send orders)
    const hw = small ? 66 : 104, hh = small ? 46 : 62, hx = W - hw - 6, hy = cy - hh / 2;
    ctx.lineWidth = 1;
    plate(ctx, hx, hy, hw, hh, 0.16);
    if (e2 > 0.85) { ctx.fillStyle = C.ink; ctx.fill(); }
    ctx.setLineDash(e2 > 0.85 ? [] : [3, 4]); ctx.strokeStyle = e2 > 0.85 ? C.ink : C.grey; ctx.stroke(); ctx.setLineDash([]);
    ctx.font = font(fs, 500); ctx.textAlign = "center";
    ctx.fillStyle = e2 > 0.85 ? C.paper : C.ink3; ctx.fillText("HyperCore", hx + hw / 2, hy + hh / 2 - (e2 > 0.85 ? 3 : -4));
    if (e2 > 0.85) { ctx.font = font(fs - 1.5); ctx.fillStyle = C.grey; ctx.fillText("account open", hx + hw / 2, hy + hh / 2 + 12); }
    ctx.textAlign = "left";

    // ── step 2: the link to HyperCore and the 2 USDC that opens the account
    const lx0 = x0 + S + 4, lx1 = hx - 4;
    if (e2 > 0) {
      ctx.strokeStyle = C.ink; ctx.lineWidth = 1;
      ctx.beginPath(); ctx.moveTo(lx0, cy); ctx.lineTo(lx0 + (lx1 - lx0) * ease(e2 / 0.5), cy); ctx.stroke();
      const pk = clamp((e2 - 0.3) / 0.5);
      if (pk > 0 && pk < 1) {
        const px = lx0 + (lx1 - lx0) * pk;
        plate(ctx, px - 15, cy - 9, 30, 18, 0.25); ctx.fillStyle = C.rust; ctx.fill();
        ctx.font = font(9, 500); ctx.fillStyle = "#fff"; ctx.textAlign = "center"; ctx.fillText("2 USDC", px, cy + 3); ctx.textAlign = "left";
      }
    }

    // ── the plate: outline draws, then fills; the keyhole is cut last
    ctx.save(); ctx.translate(x0, y0); ctx.scale(k, k); ctx.translate(-8, -8);
    if (e1 > 0.45) { ctx.globalAlpha = ease((e1 - 0.45) / 0.4); ctx.fillStyle = C.plate; ctx.fill(MARK, "evenodd"); ctx.globalAlpha = 1; }
    // step 3: deposits fill the plate from the bottom (clipped to the plate, the keyhole stays open)
    if (e3 > 0) {
      const level = 92 - (6 + ease(e3) * 46);
      ctx.save(); ctx.clip(MARK, "evenodd");
      ctx.fillStyle = C.ink; ctx.beginPath(); ctx.moveTo(0, 100);
      for (let u = 0; u <= 100; u += 4) ctx.lineTo(u, level + (reduce ? 0 : Math.sin(u * 0.18 + t * 2.2) * 0.7));
      ctx.lineTo(100, 100); ctx.closePath(); ctx.fill();
      ctx.restore();
    }
    ctx.lineWidth = 1.2 / k; ctx.strokeStyle = C.ink;
    ctx.setLineDash([308 * ease(e1 / 0.6), 400]); ctx.stroke(PLATE); ctx.setLineDash([]);
    if (e1 > 0.6) {
      ctx.globalAlpha = ease((e1 - 0.6) / 0.3);
      ctx.strokeStyle = flash > 0 ? T.mix(C.ink, C.rust, flash) : C.ink; ctx.lineWidth = (1.2 + flash * 1.6) / k; ctx.stroke(KEY);
      ctx.globalAlpha = 1;
    }
    ctx.restore();

    // ── step 1: the six rules, engraved one by one along the plate's left side
    const rx = small ? 4 : 8, rowH = small ? 17 : 22, ry0 = cy - rowH * 3 + rowH / 2;
    RULES.forEach(([a, b], i) => {
      const r = clamp((e1 - 0.12 - i * 0.08) / 0.18); if (r <= 0) return;
      const y = ry0 + i * rowH;
      ctx.globalAlpha = ease(r);
      ctx.font = font(fs); ctx.fillStyle = C.ink3; ctx.fillText(a, rx, y + 4);
      if (!small) { ctx.font = font(fs, 500); ctx.fillStyle = C.ink; ctx.fillText(b, rx + 66, y + 4); }
      const tx = small ? rx + ctx.measureText(a).width + 6 : rx + 66 + ctx.measureText(b).width + 8;
      ctx.strokeStyle = C.line; ctx.beginPath(); ctx.moveTo(tx, y); ctx.lineTo(tx + (x0 - 6 - tx) * ease(r), y); ctx.stroke();
      ctx.globalAlpha = 1;
    });
    // the manager's seed drops in and stays (top-left of the plate)
    const sd = clamp((e1 - 0.7) / 0.3);
    if (sd > 0) {
      const [sx, sy] = toPx(18, 16);
      const yy = sy - (1 - ease(sd)) * 40;
      ctx.globalAlpha = ease(sd); plate(ctx, sx, yy, 46, 18, 0.25); ctx.strokeStyle = C.ink; ctx.stroke();
      ctx.font = font(9, 500); ctx.fillStyle = C.ink; ctx.fillText("seed 10", sx + 5, yy + 12.5); ctx.globalAlpha = 1;
    }

    // ── step 3: depositors at the bottom left, USDC streams into the plate
    const dx = small ? 6 : 10, dy = H - 26;
    if (e3 > 0) {
      ctx.globalAlpha = ease(e3 * 2);
      ctx.font = font(fs); ctx.fillStyle = C.ink3; ctx.fillText("depositors", dx, dy + 16);
      for (let i = 0; i < 5; i++) { plate(ctx, dx + i * 13, dy - 4, 9, 9, 0.2); ctx.fillStyle = C.ink2; ctx.fill(); }
      ctx.globalAlpha = 1;
      if (!reduce && P > 2.05 && t > nextDep) { deposits.push({ b: 0, a: Math.random() }); nextDep = t + 0.22 + Math.random() * 0.3; }
    }
    const [inX, inY] = toPx(22, 90);
    for (let i = deposits.length - 1; i >= 0; i--) {
      const d = deposits[i]; d.b += dt * 0.9;
      if (d.b >= 1) { deposits.splice(i, 1); continue; }
      const sx = dx + 30 + d.a * 30, sy = dy - 6, mx = (sx + inX) / 2 - 20, my = Math.min(sy, inY) - 30;
      const q = ease(d.b), x = (1 - q) * (1 - q) * sx + 2 * (1 - q) * q * mx + q * q * inX, y = (1 - q) * (1 - q) * sy + 2 * (1 - q) * q * my + q * q * inY;
      ctx.fillStyle = C.ink; ctx.globalAlpha = 1 - d.b * 0.4; ctx.fillRect(x - 2.5, y - 2.5, 5, 5); ctx.globalAlpha = 1;
    }

    // ── step 4: the manager sends orders; they pass the keyhole or are refused at it
    const mgx = small ? 6 : 10, mgy = 22;
    const [kx, ky] = toPx(44, 24);
    if (e4 > 0) {
      ctx.globalAlpha = ease(e4 * 2);
      ctx.font = font(fs); ctx.fillStyle = C.ink3; ctx.fillText("manager · orders", mgx, mgy);
      ctx.strokeStyle = C.line; ctx.setLineDash([2, 4]); ctx.beginPath(); ctx.moveTo(mgx + 4, mgy + 8); ctx.quadraticCurveTo(kx - 40, mgy + 8, kx, ky - 8); ctx.stroke(); ctx.setLineDash([]);
      // USDC has one way out: home (dashed path from the plate back to the depositors)
      const [hx0, hy0] = toPx(8, 84);
      ctx.strokeStyle = C.rust; ctx.setLineDash([3, 4]); ctx.beginPath(); ctx.moveTo(hx0 - 4, hy0); ctx.quadraticCurveTo(dx + 70, hy0, dx + 70, dy - 14); ctx.stroke(); ctx.setLineDash([]);
      ctx.font = font(fs, 500); ctx.fillStyle = C.rustText; ctx.fillText("USDC: only home", dx + 76, dy - 18 - (small ? 0 : 4));
      ctx.globalAlpha = 1;
      if (!reduce && P > 3.05 && t > nextOrder) {
        const bad = Math.random() < 0.3;
        orders.push({ b: 0, bad, err: ERRS[(refused + sent) % 6] }); nextOrder = t + 0.7 + Math.random() * 0.5;
      }
    }
    const route = ROUTE.map(([u, v]) => toPx(u, v)), wire = [[lx0, cy], [hx - 6, cy]];
    for (let i = orders.length - 1; i >= 0; i--) {
      const o = orders[i]; o.b += dt * (o.dead ? 1.2 : 0.42);
      let x, y;
      if (o.b < 0.35) { // manager → keyhole
        const q = ease(o.b / 0.35); const sx = mgx + 4, sy = mgy + 8;
        const mx = kx - 40, my = mgy + 8;
        x = (1 - q) * (1 - q) * sx + 2 * (1 - q) * q * mx + q * q * kx; y = (1 - q) * (1 - q) * sy + 2 * (1 - q) * q * my + q * q * (ky - 8);
      } else if (o.bad) { // refused at the bow of the keyhole: drop and fade
        if (!o.dead) { o.dead = true; o.b = 0.35; flash = 1; refused++; popups = [{ t, err: o.err, x: kx, y: ky }]; }
        const f = (o.b - 0.35) / 0.65; x = kx - f * 18; y = ky - 4 + f * f * 60;
        if (f >= 1) { orders.splice(i, 1); continue; }
        ctx.globalAlpha = 1 - f; ctx.fillStyle = C.rust; ctx.fillRect(x - 4, y - 4, 8, 8); ctx.globalAlpha = 1; continue;
      } else {
        const f = (o.b - 0.35) / 0.65; if (f >= 1) { orders.splice(i, 1); sent++; continue; }
        // down the keyhole, then out along the wire to HyperCore (the plate's inside is solid once filled)
        if (f < 0.62) [x, y] = along(route, f / 0.62); else if (f < 0.68) continue; else [x, y] = along(wire, (f - 0.68) / 0.32);
      }
      ctx.fillStyle = C.rust; ctx.save(); ctx.translate(x, y); ctx.rotate(Math.PI / 4); ctx.fillRect(-3.5, -3.5, 7, 7); ctx.restore();
    }
    flash = Math.max(0, flash - dt * 2.2);
    // refusal labels, in the contract's own error names
    popups = popups.filter((p) => t - p.t < 1.8);
    for (const p of popups) {
      const a = t - p.t, f = clamp(a / 1.8);
      ctx.globalAlpha = 1 - f * f; ctx.font = font(fs + 1, 500); ctx.fillStyle = C.rustText;
      // above the plate, right of the bow, clear of the seed chip and the manager's line
      ctx.fillText("✕ " + p.err, p.x + 14, y0 - 12 - a * 12); ctx.globalAlpha = 1;
    }
    // static stand-ins when motion is reduced: one passing order mid-route
    if (reduce && e4 > 0.5) { const [x, y] = along(route, 0.5); ctx.fillStyle = C.rust; ctx.fillRect(x - 4, y - 4, 8, 8); }

    // HUD
    const usdcIn = (e1 > 0.7 ? 10 : 0) + ease(e3) * 48110.55;
    hIn.textContent = usd(usdcIn, 2).slice(1);
    hPx.textContent = P < 2 ? "–" : (1 + ease(e4) * 0.0213).toFixed(4);
    hOrd.textContent = `sent ${sent} · refused ${refused}`;
  });

  function setP(p) {
    P = p;
    const a = Math.min(3, Math.floor(p + 0.15));
    steps.forEach((el, i) => el.classList.toggle("on", i === a));
    st.redraw();
  }
  if (window.gsap && window.ScrollTrigger && !reduce) {
    gsap.registerPlugin(ScrollTrigger);
    // P follows the step whose text is on the reading line: mid-screen on desktop, and on phones the middle of
    // the space left under the sticky stage, so the picture always matches the paragraph being read.
    const stage = document.querySelector(".story-stage");
    const proxy = { p: 0 };
    const to = gsap.quickTo(proxy, "p", { duration: 0.55, ease: "power2.out", onUpdate: () => setP(proxy.p) });
    const target = () => {
      const sb = stage.getBoundingClientRect();
      const stacked = sb.width > innerWidth * 0.8; // phone layout: stage above the text
      const line = stacked ? sb.bottom + (innerHeight - sb.bottom) * 0.42 : innerHeight * 0.56;
      let p = 0;
      steps.forEach((el, i) => {
        const r = el.getBoundingClientRect();
        if (line >= r.top) p = i + clamp((line - r.top) / r.height);
      });
      return Math.min(4, p);
    };
    ScrollTrigger.create({ trigger: ".story-steps", start: "top bottom", end: "bottom top", onUpdate: () => to(target()), onRefresh: () => to(target()) });
  } else {
    // reduced motion: each step shows its finished state as it comes into view
    const io = new IntersectionObserver((en) => en.forEach((e) => e.isIntersecting && setP(+e.target.dataset.step + 1)), { rootMargin: "-45% 0px -45% 0px" });
    steps.forEach((s) => io.observe(s));
  }
  setP(0);
  T.ok("story");
})();
