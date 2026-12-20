// A1 · the hero wall (kept from round-1/A), the real UTC clock, nav, and the light reveals.
(() => {
  const { reduce, C, rnd, plate, mix, pad, hms, EPOCH } = T;
  const MARK = new Path2D(T.MARK);
  // placeholder vaults (names invented; MOMO is the docs' own example)
  const NAMES = ["MOMO", "BASIS", "DELTA", "ORCA", "KITE", "GRIT", "NORTH", "FLUX", "OAK", "VOLT", "TIDE", "EMBER", "SLATE", "HALO", "RUNE", "PIKE"];
  const MK = ["BTC", "ETH", "SOL", "HYPE", "BNB", "XRP"];

  function Wall(canvas, o) {
    const card = o.card;
    let cols, rows, cell, size, ox, oy, brand, plates = [], hover = -1;
    function layout(W, H) {
      cell = W < 520 ? 44 : o.cell; size = cell * 0.8;
      cols = Math.ceil(W / cell) + 1; rows = Math.ceil(H / cell) + 1;
      ox = (W - cols * cell) / 2 + (cell - size) / 2; oy = (H - rows * cell) / 2 + (cell - size) / 2;
      const bc = Math.round(cols * o.brandAt[0]), br = Math.round(rows * o.brandAt[1]);
      brand = o.noBrand ? -1 : br * cols + bc;
      plates = [];
      for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) {
        const i = r * cols + c;
        plates.push({ c, r, i, d: Math.hypot(c - bc, r - br), heat: 0, tick: rnd(i) * 9 });
      }
    }
    let lastW = 0, lastH = 0;
    const st = T.stage(canvas, (s, t) => {
      const { ctx, W, H } = s;
      if (W !== lastW || H !== lastH) { layout(W, H); lastW = W; lastH = H; }
      const sweepCol = (((t - 2.2) % 7 + 7) % 7) / 7 * (cols + 6) - 3;
      for (const p of plates) {
        const x = ox + p.c * cell, y = oy + p.r * cell;
        const k = reduce ? 1 : Math.min(1, Math.max(0, (t * 9 - p.d) / 3));
        if (k <= 0) continue;
        const e = 1 - Math.pow(1 - k, 3);
        const sz = size * (0.35 + 0.65 * e);
        const sx = x + (size - sz) / 2, sy = y + (size - sz) / 2;
        if (p.i === brand) {
          ctx.save(); ctx.translate(sx, sy); ctx.scale(sz / 84, sz / 84); ctx.translate(-8, -8);
          ctx.fillStyle = C.rust; ctx.fill(MARK, "evenodd"); ctx.restore();
          continue;
        }
        const pulse = reduce ? 0 : Math.max(0, 1 - Math.abs(((t + p.tick) % 9) - 4.5) * 2.2) * (rnd(p.i + 7) > 0.72 ? 1 : 0);
        const sw = reduce ? 0 : Math.max(0, 1 - Math.abs(p.c - sweepCol) / 1.6);
        p.heat += ((p.i === hover ? 1 : 0) - p.heat) * 0.2;
        ctx.globalAlpha = 0.55 + 0.45 * e;
        ctx.fillStyle = mix(o.plate, o.hot, Math.min(1, pulse * 0.55 + sw * 0.35 + p.heat));
        plate(ctx, sx, sy, sz); ctx.fill();
        if (sw > 0.6 && !reduce) { ctx.fillStyle = o.tick; ctx.fillRect(sx + sz * 0.2, sy + sz * 0.78, sz * 0.6 * (sw - 0.6) / 0.4, 1.5); }
        ctx.globalAlpha = 1;
      }
    });
    if (card) {
      const host = canvas.parentElement;
      host.addEventListener("pointermove", (ev) => {
        const r = canvas.getBoundingClientRect();
        const c = Math.floor((ev.clientX - r.left - ox + (cell - size) / 2) / cell), rr = Math.floor((ev.clientY - r.top - oy + (cell - size) / 2) / cell);
        const i = rr * cols + c;
        if (c < 0 || rr < 0 || c >= cols || rr >= rows || i === brand) { hover = -1; card.hidden = true; st.redraw(); return; }
        if (i !== hover) {
          hover = i;
          const lev = 1 + Math.floor(rnd(i) * 6), mk = MK.filter((_, j) => rnd(i * 3 + j) > 0.45).slice(0, 3);
          card.querySelector(".wc-name").textContent = "tn" + NAMES[i % NAMES.length];
          card.querySelector(".wc-tvl").textContent = "$" + Math.round(8000 + rnd(i + 1) * 240000).toLocaleString("en-US");
          card.querySelector(".wc-lev").textContent = lev + "x";
          card.querySelector(".wc-mk").textContent = (mk.length ? mk : ["BTC"]).join(" ");
          st.redraw();
        }
        card.hidden = false;
        card.style.left = Math.min(ox + c * cell + size + 10, r.width - 210) + "px";
        card.style.top = Math.min(oy + rr * cell, r.height - 120) + "px";
      });
      host.addEventListener("pointerleave", () => { hover = -1; card.hidden = true; st.redraw(); });
    }
    T.ok("wall");
  }
  Wall(document.querySelector(".wall-hero"), { cell: 58, brandAt: [0.62, 0.42], plate: C.plate, hot: C.ink, tick: C.ink, card: document.querySelector(".wall-card") });
  Wall(document.querySelector(".wall-foot"), { cell: 40, brandAt: [0.5, 0.5], noBrand: true, plate: "#22272e", hot: "#3a414b", tick: "#3a414b" });

  // the real UTC clock: boundaries at 00:00 / 08:00 / 16:00
  function clock() {
    const now = Date.now();
    const s = hms(Math.ceil(now / EPOCH) * EPOCH - now);
    document.querySelectorAll(".cd").forEach((el) => (el.textContent = s));
    const nx = document.querySelector(".nx"); if (nx) nx.textContent = T.hm(Math.ceil(now / EPOCH) * EPOCH) + " UTC";
  }
  clock(); setInterval(clock, 1000);

  const nav = document.querySelector(".nav");
  addEventListener("scroll", () => nav.classList.toggle("scrolled", scrollY > 20), { passive: true });

  if (reduce || !window.gsap) return;
  gsap.registerPlugin(ScrollTrigger, SplitText);
  const split = SplitText.create(".display .l", { type: "lines", mask: "lines" });
  gsap.from(split.lines, { yPercent: 110, duration: 1.15, ease: "expo.out", stagger: 0.12, delay: 0.15 });
  gsap.from(".hero .lede, .hero .ctas", { opacity: 0, y: 14, duration: 0.9, ease: "power3.out", stagger: 0.08, delay: 0.55 });
  // section headings: the h2 rises from a mask once, nothing else moves on its own
  document.querySelectorAll(".sec-head h2").forEach((h) => {
    const s = SplitText.create(h, { type: "lines", mask: "lines" });
    gsap.from(s.lines, { yPercent: 105, duration: 1, ease: "expo.out", stagger: 0.07, scrollTrigger: { trigger: h, start: "top 85%" } });
  });
})();
