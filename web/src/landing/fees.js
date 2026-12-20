// A1 · 05 $TALON: the platform's cut flows through the FeeRouter and splits 50 / 20 / 30.
// The 50% buys HYPE on HyperCore, crosses to Elysium, waits at the burner's gate (≤1% price move per 10 min) and burns.
// The slider sets the monthly earnings; the particle rate and the numbers follow it. All amounts are illustrative.
(() => {
  const { reduce, C, clamp, ease, plate, usd } = T;
  const canvas = document.querySelector(".fee-canvas");
  if (!canvas) return;
  const slider = document.querySelector("[name=rev]");
  const out = { v: document.querySelector(".v-rev"), burn: document.querySelector(".o-burn"), res: document.querySelector(".o-res"), ops: document.querySelector(".o-ops"), step: document.querySelector(".o-step") };
  // slider 0..100 → $0 … $1M a month, log-ish
  const rev = () => { const v = +slider.value; return v === 0 ? 0 : Math.round(Math.pow(10, 3 + v / 100 * 3) / 1000) * 1000; };
  const STEPS = 30 * 24 * 6; // 10-minute buys in a month
  function numbers() {
    const r = rev();
    out.v.textContent = usd(r);
    out.burn.textContent = usd(r * 0.5); out.res.textContent = usd(r * 0.2); out.ops.textContent = usd(r * 0.3);
    out.step.textContent = r ? "≈ " + usd(r * 0.5 / STEPS, 2) : "$0";
  }
  slider.addEventListener("input", () => { numbers(); st.redraw(); });
  numbers();

  const parts = []; let nextP = 0, gateOpen = 0, burned = 0, lastT = 0, flashes = [];
  const st = T.stage(canvas, (s, t) => {
    const { ctx, W, H } = s;
    const dt = Math.min(0.05, t - lastT); lastT = t;
    const small = W < 640;
    const font = (sz, w = 400) => `${w} ${sz}px "IBM Plex Mono", monospace`;
    const fs = small ? 9 : 11;
    // nodes
    const srcX = small ? 8 : 16, rtX = W * (small ? 0.24 : 0.26), y0 = H * 0.5;
    const yB = H * 0.22, yR = H * 0.56, yO = H * 0.84;
    const hypeX = W * 0.44, chainX = W * 0.56, gateX = W * 0.7, burnX = W - (small ? 44 : 70);
    const endX = W - (small ? 70 : 110);
    // ribbons (width by share)
    const ribbon = (pts, w, col) => { ctx.strokeStyle = col; ctx.lineWidth = w; ctx.lineCap = "butt"; ctx.beginPath(); ctx.moveTo(...pts[0]); for (let i = 1; i < pts.length; i++) { const [a, b] = pts[i - 1], [c, d] = pts[i]; ctx.bezierCurveTo((a + c) / 2, b, (a + c) / 2, d, c, d); } ctx.stroke(); ctx.lineWidth = 1; };
    const rB = [[rtX + 30, y0], [hypeX, yB], [burnX, yB]], rR = [[rtX + 30, y0], [W * 0.5, yR], [endX, yR]], rO = [[rtX + 30, y0], [W * 0.5, yO], [endX, yO]];
    ribbon([[srcX + 40, y0], [rtX - 30, y0]], 12, C.plate);
    ribbon(rB, 10, C.plate); ribbon(rR, 4, C.plate); ribbon(rO, 6, C.plate);
    // HyperEVM | Elysium chain boundary on the burn path
    ctx.strokeStyle = C.line; ctx.setLineDash([3, 4]); ctx.beginPath(); ctx.moveTo(chainX, yB - 46); ctx.lineTo(chainX, yB + 30); ctx.stroke(); ctx.setLineDash([]);
    ctx.font = font(fs - 1); ctx.fillStyle = C.ink3; ctx.textAlign = "right"; ctx.fillText("HyperEVM", chainX - 6, yB - 36); ctx.textAlign = "left"; ctx.fillText("Elysium", chainX + 6, yB - 36);
    // labels
    const lab = (x, y, a, b, align = "left") => { ctx.textAlign = align; ctx.font = font(fs, 500); ctx.fillStyle = C.ink; ctx.fillText(a, x, y); if (b) { ctx.font = font(fs - 1); ctx.fillStyle = C.ink3; ctx.fillText(b, x, y + fs + 4); } ctx.textAlign = "left"; };
    for (let i = 0; i < 4; i++) { plate(ctx, srcX + (i % 2) * 18, y0 - 18 + Math.floor(i / 2) * 18, 13, 13, 0.22); ctx.fillStyle = C.ink2; ctx.fill(); }
    lab(srcX, y0 + 36, "vaults", small ? "" : "1/5 of fees");
    plate(ctx, rtX - 30, y0 - 22, 60, 44, 0.18); ctx.fillStyle = C.ink; ctx.fill();
    ctx.font = font(fs - 1, 500); ctx.fillStyle = C.paper; ctx.textAlign = "center"; ctx.fillText("Fee", rtX, y0 - 2); ctx.fillText("Router", rtX, y0 + 11); ctx.textAlign = "left";
    lab(rtX - 30, y0 + 40, small ? "" : "distribute()", small ? "" : "anyone");
    lab(hypeX - 30, yB + 26, "USDC → HYPE", small ? "" : "on HyperCore");
    lab(endX + 6, yR + 4, "20%", "reserve"); lab(endX + 6, yO + 4, "30%", "ops");
    lab(W * 0.31, yB - 16, "50%", "buyback");
    // the burner's gate
    ctx.fillStyle = C.ink; ctx.fillRect(gateX - 1, yB - 16, 2, 32);
    const open = gateOpen > 0;
    ctx.fillStyle = open ? C.rust : C.ink; ctx.fillRect(gateX - 5, yB - (open ? 24 : 16), 10, 6);
    lab(gateX - 30, yB + 32, "burner", small ? "≤1%/10m" : "≤ 1% / 10 min");
    // the burn plate (the mark's plate, outlined, rust when something burns)
    const bh = flashes.length ? 1 : 0;
    plate(ctx, burnX - 18, yB - 18, 36, 36, 0.2); ctx.strokeStyle = bh ? C.rust : C.ink; ctx.lineWidth = 1.5; ctx.stroke(); ctx.lineWidth = 1;
    lab(burnX, yB + 34, "burn", small ? "" : "$TALON", "center");

    // particles: spawn by monthly earnings
    const r = rev(), rate = r ? 1.5 + Math.log10(r) * 2.2 : 0; // per second
    if (!reduce && rate && t > nextP) { const u = Math.random(); parts.push({ b: 0, ch: u < 0.5 ? 0 : u < 0.7 ? 1 : 2, q: false, jitter: (Math.random() - 0.5) * 6 }); nextP = t + 1 / rate * (0.6 + Math.random() * 0.8); }
    gateOpen = Math.max(0, gateOpen - dt);
    if (!reduce && t % 1.6 < dt) gateOpen = 0.35; // one 10-minute buy, sped up
    const along = (pts, f) => { // position on the bezier ribbon
      const segs = pts.length - 1, sf = clamp(f) * segs, i = Math.min(segs - 1, Math.floor(sf)), k = sf - i;
      const [a, b] = pts[i], [c, d] = pts[i + 1], mx = (a + c) / 2, q = 1 - k;
      return [q * q * q * a + 3 * q * q * k * mx + 3 * q * k * k * mx + k * k * k * c, q * q * q * b + 3 * q * q * k * b + 3 * q * k * k * d + k * k * k * d];
    };
    let queued = 0;
    for (let i = parts.length - 1; i >= 0; i--) {
      const p = parts[i];
      let x, y;
      if (p.b < 1) { p.b += dt * 1.4; x = srcX + 40 + (rtX - 30 - srcX - 40) * clamp(p.b); y = y0 + p.jitter * 0.6; }
      else {
        const path = [rB, rR, rO][p.ch];
        const gateF = 0.5 + 0.5 * (gateX - hypeX) / (burnX - hypeX) - 0.02;
        p.f = (p.f || 0) + dt * 0.32;
        if (p.ch === 0 && p.f > gateF - queued * 0.012 && !p.through) {
          // wait at the gate until a 10-minute window opens; only a few pass per window
          if (gateOpen > 0 && Math.random() < 0.25) p.through = true; else { p.f = gateF - queued * 0.012; queued++; }
        }
        if (p.f >= 1) { parts.splice(i, 1); if (p.ch === 0) { burned++; flashes.push(t); } continue; }
        [x, y] = along(path, p.f); y += p.jitter * (1 - p.f) * 0.5;
      }
      const burnLeg = p.ch === 0 && p.b >= 1 && (p.f || 0) > 0.25;
      ctx.fillStyle = burnLeg ? C.rust : C.ink;
      ctx.fillRect(x - 2.5, y - 2.5, 5, 5);
    }
    flashes = flashes.filter((f) => t - f < 0.35);
    for (const f of flashes) { const a = (t - f) / 0.35; ctx.strokeStyle = C.rust; ctx.globalAlpha = 1 - a; plate(ctx, burnX - 18 - a * 10, yB - 18 - a * 10, 36 + a * 20, 36 + a * 20, 0.2); ctx.stroke(); ctx.globalAlpha = 1; }
  });
  T.ok("fees");
})();
