// One floating message bubble for every small "i" icon (.tip with a hidden .tip-msg inside).
// It lives on <body>, so cards with cut (clip-path) corners can't clip it. Shows on hover, keyboard focus or tap.
let layer;
let current = null;

function show(tip) {
  const msg = tip.querySelector(".tip-msg");
  if (!msg) return;
  layer ??= Object.assign(document.body.appendChild(document.createElement("div")), { id: "tipLayer", role: "tooltip" });
  layer.innerHTML = msg.innerHTML;
  current = tip;
  const r = tip.getBoundingClientRect();
  const w = layer.offsetWidth;
  const h = layer.offsetHeight;
  const vw = document.documentElement.clientWidth;
  const left = Math.min(Math.max(12, r.left + r.width / 2 - 25), vw - w - 12);
  const above = r.top - h - 10 > 8;
  layer.style.left = `${left}px`;
  layer.style.top = `${above ? r.top - h - 10 : r.bottom + 10}px`;
  layer.style.setProperty("--tail", `${Math.max(8, Math.min(w - 22, r.left + r.width / 2 - left - 7))}px`);
  layer.classList.toggle("below", !above);
  layer.classList.add("on");
}

function hide() {
  current = null;
  layer?.classList.remove("on");
}

export function initTips() {
  document.addEventListener("pointerover", (e) => { const t = e.target.closest?.(".tip"); if (t && t !== current) show(t); else if (!t && current && e.pointerType === "mouse") hide(); });
  document.addEventListener("focusin", (e) => { const t = e.target.closest?.(".tip"); t ? show(t) : hide(); });
  document.addEventListener("focusout", (e) => { if (e.target.closest?.(".tip")) hide(); });
  document.addEventListener("click", (e) => { const t = e.target.closest?.(".tip"); if (t) show(t); else hide(); });
  addEventListener("scroll", hide, { passive: true });
  addEventListener("resize", hide);
}
