// A1 · 04 Ways out: $1,000 of shares follows the chosen door along a timeline (now → next settlement → +24 h).
(() => {
  const doors = [...document.querySelectorAll(".door")];
  if (!doors.length) return;
  const rail = document.querySelector(".rail"), fill = rail.querySelector(".fill"), token = rail.querySelector(".coin"), tb = token.querySelector("b");
  const lgs = [...document.querySelectorAll(".lg")];
  const gs = window.gsap && !T.reduce;
  let tl = null, cur = -1, auto = true, timer = 0;

  function go(d) {
    if (d === cur) return; cur = d;
    doors.forEach((b, i) => { b.classList.toggle("on", i === d); b.setAttribute("aria-selected", i === d); });
    lgs.forEach((l, i) => (l.hidden = i !== d));
    rail.dataset.d = d;
    if (tl) tl.kill();
    const end = [0.42, 0, 0.86][d];
    if (!gs) { fill.style.transform = `scaleX(${end})`; token.style.left = end * 100 + "%"; tb.textContent = d === 1 ? "$970" : "$1,000"; return; }
    tl = gsap.timeline();
    tl.set(token, { left: "0%", y: 0, opacity: 1 }).set(fill, { scaleX: 0 }).call(() => (tb.textContent = "$1,000"));
    if (d === 0) {
      // escrow, wait for the turn, paid at the settled price
      tl.to(token, { left: "42%", duration: 1.6, ease: "power2.inOut" }, 0.2).to(fill, { scaleX: 0.42, duration: 1.6, ease: "power2.inOut" }, 0.2)
        .to(token, { y: -6, duration: 0.15, yoyo: true, repeat: 1 });
    } else if (d === 1) {
      // paid now, 3% off: the token splits on the spot
      tl.to(token, { y: -10, duration: 0.25, ease: "power2.out" }, 0.25).call(() => (tb.textContent = "$970"))
        .to(token, { y: 0, duration: 0.5, ease: "bounce.out" });
    } else {
      // the turn passes unpaid, a day later anyone may unwind, then it's paid as positions close
      tl.to(token, { left: "42%", duration: 1.2, ease: "power2.inOut" }, 0.2).to(fill, { scaleX: 0.42, duration: 1.2, ease: "power2.inOut" }, 0.2)
        .to(token, { x: 4, duration: 0.06, repeat: 5, yoyo: true })
        .to(token, { left: "86%", duration: 1.6, ease: "power1.inOut" }).to(fill, { scaleX: 0.86, duration: 1.6, ease: "power1.inOut" }, "<");
    }
  }
  doors.forEach((b, i) => b.addEventListener("click", () => { auto = false; clearInterval(timer); go(i); }));
  new IntersectionObserver(([e]) => {
    clearInterval(timer);
    if (e.isIntersecting && auto && !T.reduce) { const c = cur; cur = -1; go(Math.max(0, c)); timer = setInterval(() => go((cur + 1) % 3), 5200); }
  }, { threshold: 0.4 }).observe(rail);
  go(0);
  T.ok("exits");
})();
