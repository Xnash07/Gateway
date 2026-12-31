// Shared: 3D tilt, scroll reveal, toast, fetch helper.
const $ = (s) => document.querySelector(s);
const calm = matchMedia("(prefers-reduced-motion: reduce)").matches;

async function api(url, method = "GET", body) {
  const r = await fetch(url, { method, headers: body ? { "content-type": "application/json" } : {}, body: body ? JSON.stringify(body) : undefined });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(d.error || "Request failed"), { status: r.status });
  return d;
}
function toast(msg, err) {
  let t = $(".toast");
  if (!t) { t = document.createElement("div"); t.setAttribute("role", "status"); document.body.append(t); }
  t.textContent = msg; t.className = "toast" + (err ? " err" : "");
  requestAnimationFrame(() => t.classList.add("show"));
  clearTimeout(t.timer); t.timer = setTimeout(() => t.classList.remove("show"), 3500);
}
function copy(text) {
  // Clipboard needs HTTPS or localhost; otherwise show the text so it can be copied by hand.
  const manual = () => prompt("Copy this:", text);
  navigator.clipboard ? navigator.clipboard.writeText(text).then(() => toast("Copied"), manual) : manual();
}

document.querySelectorAll(".year").forEach((el) => (el.textContent = new Date().getFullYear()));

(() => {
  if (!calm) document.querySelectorAll(".tilt").forEach((el) => {
    el.addEventListener("pointermove", (e) => {
      const r = el.getBoundingClientRect();
      el.style.transform = `perspective(900px) rotateY(${((e.clientX - r.left) / r.width - .5) * 6}deg) rotateX(${(.5 - (e.clientY - r.top) / r.height) * 6}deg)`;
    });
    el.addEventListener("pointerleave", () => (el.style.transform = ""));
  });
  // 3D hero: the whole scene follows the pointer.
  const scene = document.querySelector(".scene"), stage = document.querySelector(".stage");
  if (scene && !calm) {
    scene.addEventListener("pointermove", (e) => {
      const r = scene.getBoundingClientRect();
      stage.style.transform = `rotateY(${((e.clientX - r.left) / r.width - .5) * 34}deg) rotateX(${(.5 - (e.clientY - r.top) / r.height) * 22}deg)`;
    });
    scene.addEventListener("pointerleave", () => (stage.style.transform = ""));
  }
  const io = new IntersectionObserver((list) => list.forEach((e) => { if (e.isIntersecting) { e.target.classList.add("in"); io.unobserve(e.target); } }), { threshold: .08 });
  document.querySelectorAll(".reveal").forEach((el) => io.observe(el));
})();

// Step animations: data-s on the root drives the CSS.
document.querySelectorAll("[data-cycle]").forEach((root) => {
  const n = +root.dataset.cycle, items = root.querySelectorAll(".rail li");
  let s = 0, timer;
  const show = (v) => {
    root.dataset.s = s = v;
    items.forEach((li, i) => li.classList.toggle("on", i < v));
    root.querySelectorAll("[data-at]").forEach((e) => e.classList.toggle("on", +e.dataset.at === v));
  };
  const play = () => { clearInterval(timer); timer = setInterval(() => show(s % n + 1), 3600); };
  show(calm ? n : 1);
  if (!calm) play();
  items.forEach((li, i) => (li.onclick = () => { show(i + 1); clearInterval(timer); }));
});
document.querySelectorAll("[data-go]").forEach((b) => (b.onclick = () => {
  const t = document.querySelector(`[data-tab="${b.dataset.go}"]`);
  t.click(); t.scrollIntoView({ behavior: "smooth", block: "start" });
}));

// Shows the FamPay logo once public/fampay.png exists; until then the name stands alone.
document.querySelectorAll(".fplogo").forEach((img) => {
  img.onload = () => (img.hidden = false);
  if (img.dataset.src) img.src = img.dataset.src;
});

// Demo activity feed (sample data). Runs only while it is on screen.
(() => {
  const feed = $("#feed");
  if (!feed) return;
  const steps = [["Order created", "new"], ["QR opened by customer", "new"], ["Gmail alert received", "mail"], ["DKIM and amount matched", "mail"], ["Payment verified", "ok"], ["Webhook delivered", "ok"]];
  let n = 0, seen = true;
  const add = () => {
    const [text, kind] = steps[n % steps.length], order = Math.floor(n / steps.length);
    const li = document.createElement("li");
    li.className = kind;
    li.textContent = `Sample order ${(order % 9) + 1}: ${text}`;
    feed.prepend(li);
    if (feed.children.length > 5) feed.lastChild.remove();
    n++;
  };
  for (let i = 0; i < 5; i++) add();
  new IntersectionObserver(([e]) => (seen = e.isIntersecting)).observe(feed);
  if (!calm) setInterval(() => seen && !document.hidden && add(), 1800);
})();
// Pause animations that are off screen so scrolling stays light.
const pauser = new IntersectionObserver((list) => list.forEach((e) => e.target.classList.toggle("off", !e.isIntersecting)));
document.querySelectorAll(".demo, .scene, .orbit").forEach((el) => pauser.observe(el));
