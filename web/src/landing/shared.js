// Shared helpers for A1 (classic script, exposes window.T). Colours are the identity's Ink / Paper / Rust.
window.T = (() => {
  const reduce = matchMedia("(prefers-reduced-motion: reduce)").matches;
  const C = { paper: "#f6f7f9", plate: "#e6e9ee", line: "#dde1e6", ink: "#1b1f24", ink2: "#4a5059", ink3: "#6b7280", grey: "#9aa1ab", rust: "#c0662a", rustText: "#a8541f" };
  // the mark (plate-k4), 100-unit box, the plate spans 8..92
  const MARK = "M20 8H80L92 20V80L80 92H20L8 80V20ZM50.5 41.26A13 13 0 1 0 37.5 41.26L34 56A36 36 0 0 0 78 80A34 34 0 0 1 52 54Z";
  const PLATE = "M20 8H80L92 20V80L80 92H20L8 80V20Z";
  const KEY = "M50.5 41.26A13 13 0 1 0 37.5 41.26L34 56A36 36 0 0 0 78 80A34 34 0 0 1 52 54Z";
  const rnd = (i) => { const x = Math.sin(i * 127.1 + 311.7) * 43758.5453; return x - Math.floor(x); };
  const clamp = (v, a = 0, b = 1) => Math.min(b, Math.max(a, v));
  const ease = (k) => 1 - Math.pow(1 - clamp(k), 3);
  const pad = (n) => String(n).padStart(2, "0");
  const usd = (v, d = 0) => "$" + v.toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: d });
  const EPOCH = 8 * 3600 * 1000;
  const hms = (ms) => { const s = Math.max(0, Math.floor(ms / 1000)); return `${pad(Math.floor(s / 3600))}:${pad(Math.floor(s / 60) % 60)}:${pad(s % 60)}`; };
  const hm = (t) => { const d = new Date(t); return `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`; };

  // chamfered square (the plate silhouette), chamfer 14% of the side
  function plate(ctx, x, y, w, h = w, k = 0.14) {
    const c = Math.min(w, h) * k;
    ctx.beginPath();
    ctx.moveTo(x + c, y); ctx.lineTo(x + w - c, y); ctx.lineTo(x + w, y + c); ctx.lineTo(x + w, y + h - c);
    ctx.lineTo(x + w - c, y + h); ctx.lineTo(x + c, y + h); ctx.lineTo(x, y + h - c); ctx.lineTo(x, y + c); ctx.closePath();
  }
  const hex = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
  const cache = {};
  const mix = (a, b, k) => { const x = cache[a] || (cache[a] = hex(a)), y = cache[b] || (cache[b] = hex(b)); return `rgb(${x.map((v, i) => Math.round(v + (y[i] - v) * clamp(k))).join(",")})`; };

  // a DPR-aware canvas that redraws on resize and only animates while on screen
  function stage(canvas, draw, { animate = true } = {}) {
    const ctx = canvas.getContext("2d");
    const s = { ctx, W: 0, H: 0, dpr: 1, visible: false, t0: performance.now(), raf: 0 };
    function fit() {
      s.dpr = Math.min(devicePixelRatio || 1, 2);
      s.W = canvas.clientWidth; s.H = canvas.clientHeight;
      canvas.width = Math.round(s.W * s.dpr); canvas.height = Math.round(s.H * s.dpr);
    }
    function paint(now) {
      ctx.setTransform(s.dpr, 0, 0, s.dpr, 0, 0);
      ctx.clearRect(0, 0, s.W, s.H);
      draw(s, (now - s.t0) / 1000, now);
    }
    function loop(now) {
      paint(now);
      if (animate && !reduce && s.visible) s.raf = requestAnimationFrame(loop);
    }
    // one-off repaint (for static modes or input changes); the running loop picks changes up by itself
    s.redraw = () => { if (!s.visible || reduce || !animate) paint(performance.now()); };
    new IntersectionObserver(([e]) => {
      s.visible = e.isIntersecting;
      cancelAnimationFrame(s.raf);
      if (s.visible) s.raf = requestAnimationFrame(loop);
    }, { rootMargin: "100px" }).observe(canvas);
    new ResizeObserver(() => { fit(); paint(performance.now()); }).observe(canvas);
    fit();
    return s;
  }
  const ok = (k) => (window.__ok = Object.assign(window.__ok || {}, { [k]: true }));
  return { reduce, C, MARK, PLATE, KEY, rnd, clamp, ease, pad, usd, EPOCH, hms, hm, plate, mix, stage, ok };
})();
