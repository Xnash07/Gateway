// Colombus Autopay Gateway — multi-merchant FamPay / UPI checkout. Run: node server.js  (Node 18+, no npm install)
const http = require("node:http");
const https = require("node:https");
const dns = require("node:dns");
const net = require("node:net");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const QR = require("./lib/qr");
const { fetchAlerts } = require("./lib/mail");

const PORT = Number(process.env.PORT || 3000);
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, "data");
const PUBLIC_DIR = path.join(__dirname, "public");
const BASE_URL = String(process.env.BASE_URL || "").replace(/\/+$/, "");
const SIGNUP_OPEN = process.env.SIGNUP_OPEN !== "false";
const TRUST_PROXY = process.env.TRUST_PROXY === "true";
const GRACE_MS = 5 * 60_000;
fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });

// ---------- Storage ----------
const DB_FILE = path.join(DATA_DIR, "db.json");
const SECRET_FILE = path.join(DATA_DIR, "secret.key");
if (!process.env.SESSION_SECRET && !fs.existsSync(SECRET_FILE))
  fs.writeFileSync(SECRET_FILE, crypto.randomBytes(32).toString("hex"), { mode: 0o600 });
const KEY = crypto.createHash("sha256").update(process.env.SESSION_SECRET || fs.readFileSync(SECRET_FILE, "utf8")).digest();
// A corrupt database must stop the server, never be silently replaced by an empty one.
const db = fs.existsSync(DB_FILE) ? JSON.parse(fs.readFileSync(DB_FILE, "utf8")) : { merchants: [], sessions: [], orders: [], links: [], used: [] };
const { SUPABASE_URL, SUPABASE_SECRET_KEY, SUPABASE_ANON_KEY } = process.env;
const store = SUPABASE_URL && SUPABASE_SECRET_KEY ? require("./lib/store").createStore(SUPABASE_URL, SUPABASE_SECRET_KEY) : null;
function save() {
  if (store) return store.save();
  fs.writeFileSync(DB_FILE + ".tmp", JSON.stringify(db), { mode: 0o600 });
  fs.renameSync(DB_FILE + ".tmp", DB_FILE);
}

// ---------- Helpers ----------
const sha = (s) => crypto.createHash("sha256").update(String(s)).digest("hex");
const rid = (n = 12) => crypto.randomBytes(n).toString("hex");
function encrypt(text) {
  const iv = crypto.randomBytes(12), c = crypto.createCipheriv("aes-256-gcm", KEY, iv);
  const enc = Buffer.concat([c.update(text, "utf8"), c.final()]);
  return [iv, c.getAuthTag(), enc].map((b) => b.toString("base64")).join(":");
}
function decrypt(payload) {
  try {
    const [iv, tag, enc] = String(payload).split(":").map((p) => Buffer.from(p, "base64"));
    const d = crypto.createDecipheriv("aes-256-gcm", KEY, iv); d.setAuthTag(tag);
    return Buffer.concat([d.update(enc), d.final()]).toString("utf8");
  } catch { return ""; }
}
const hashPassword = (pw, salt = rid(16)) => `${salt}:${crypto.scryptSync(pw, salt, 64).toString("hex")}`;
function checkPassword(pw, stored) {
  const [salt] = stored.split(":");
  return crypto.timingSafeEqual(Buffer.from(hashPassword(pw, salt)), Buffer.from(stored));
}
class HttpError extends Error { constructor(status, msg) { super(msg); this.status = status; } }
const bad = (msg, status = 400) => { throw new HttpError(status, msg); };
const str = (v, max) => String(v ?? "").trim().slice(0, max);
function httpUrl(v, label, httpsOnly = false) {
  const s = str(v, 500);
  if (!s) return "";
  let u; try { u = new URL(s); } catch { bad(`${label} is not a valid URL`); }
  if (u.protocol !== "https:" && (httpsOnly || u.protocol !== "http:")) bad(`${label} must start with ${httpsOnly ? "https://" : "http(s)://"}`);
  return u.href;
}

const hits = new Map();
function limit(key, max, windowMs) {
  const now = Date.now(), h = hits.get(key);
  if (!h || h.reset < now) return void hits.set(key, { n: 1, reset: now + windowMs });
  if (++h.n > max) bad("Too many requests. Please try again shortly.", 429);
}
setInterval(() => { for (const [k, v] of hits) if (v.reset < Date.now()) hits.delete(k); }, 60_000).unref();

// ---------- Merchants ----------
const trustedDomains = (m) => m.gmail.domains.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
const configured = (m) => Boolean(m.upiId);
const autoVerify = (m) => Boolean(m.gmail.user && m.gmail.passwordEnc);
const profile = (m) => ({
  email: m.email, business: m.business, upiId: m.upiId, supportTelegram: m.supportTelegram,
  expiryMinutes: m.expiryMinutes, minAmount: m.minAmount, webhookUrl: m.webhookUrl, webhookSecret: m.webhookSecret,
  keyHint: m.keyHint, hasStaticQr: Boolean(m.staticQr),
  gmail: { user: m.gmail.user, domains: m.gmail.domains, hasPassword: Boolean(m.gmail.passwordEnc), lastRunAt: m.gmail.lastRunAt, lastError: m.gmail.lastError },
});
function newApiKey(m) {
  const key = "clb_live_" + rid(24);
  m.keyHash = sha(key); m.keyHint = key.slice(0, 13) + "…" + key.slice(-4);
  return key;
}

// ---------- Orders ----------
function expire() {
  const now = Date.now();
  let changed = false;
  for (const o of db.orders) if (o.status === "pending" && o.expiresAt <= now) { o.status = "expired"; changed = true; }
  if (changed) save();
}
// Orders that could still receive money for the same UPI ID or inbox must not share an amount.
function pickAmount(m, base) {
  const peers = new Set(db.merchants.filter((x) => x.id === m.id || x.upiId.toLowerCase() === m.upiId.toLowerCase() ||
    (m.gmail.user && x.gmail.user.toLowerCase() === m.gmail.user.toLowerCase())).map((x) => x.id));
  const taken = new Set(db.orders.filter((o) => peers.has(o.merchantId) && o.status !== "paid" && o.expiresAt + GRACE_MS > Date.now()).map((o) => o.payable));
  const free = [];
  for (let p = 1; p <= 99; p++) { const paise = base * 100 + p; if (!taken.has(paise)) free.push(paise); }
  if (!free.length) bad("Too many pending orders for this amount. Please try again shortly.", 409);
  return free[crypto.randomInt(free.length)];
}
function createOrder(m, { amount, note, customerRef, redirectUrl, linkId }) {
  expire();
  if (!configured(m)) bad("The merchant has not set up a UPI ID yet.");
  const base = Number(amount);
  if (!Number.isInteger(base) || base < m.minAmount || base > 100_000) bad(`Amount must be a whole number between ₹${m.minAmount} and ₹1,00,000.`);
  if (db.orders.filter((o) => o.merchantId === m.id && o.status === "pending").length >= 500) bad("Too many pending orders", 429);
  const payable = pickAmount(m, base);
  const code = "CLB-" + rid(4).toUpperCase();
  const q = new URLSearchParams({ pa: m.upiId, pn: m.business, am: (payable / 100).toFixed(2), cu: "INR", tn: code });
  const now = Date.now();
  const order = {
    id: rid(12), code, merchantId: m.id, linkId: linkId || "", base, payable,
    upiUri: "upi://pay?" + q.toString().replace(/\+/g, "%20").replace("%40", "@"),
    status: "pending", utr: "", submittedUtr: "", source: "",
    note: str(note, 120), customerRef: str(customerRef, 80), redirectUrl: httpUrl(redirectUrl, "redirect_url"),
    createdAt: now, expiresAt: now + m.expiryMinutes * 60_000, paidAt: null,
  };
  db.orders.unshift(order);
  if (db.orders.length > 5000) db.orders.length = 5000;
  save();
  return order;
}
function orderView(o, origin) {
  return {
    id: o.id, order_code: o.code, status: o.status, amount: o.base, payable_amount: (o.payable / 100).toFixed(2),
    payment_url: `${origin}/pay/${o.id}`, qr_url: `${origin}/qr/${o.id}.png`, qr_svg_url: `${origin}/qr/${o.id}.svg`,
    upi_uri: o.upiUri, utr: o.utr, note: o.note, customer_ref: o.customerRef, verified_by: o.source,
    created_at: new Date(o.createdAt).toISOString(), expires_at: new Date(o.expiresAt).toISOString(),
    paid_at: o.paidAt ? new Date(o.paidAt).toISOString() : null,
  };
}
function markPaid(o, m, source, utr) {
  o.status = "paid"; o.source = source; o.utr = utr || o.submittedUtr || ""; o.paidAt = Date.now();
  save();
  sendWebhook(m, o);
}

// ---------- Webhooks (SSRF-safe) ----------
const blocked = new net.BlockList();
for (const [a, p] of [["0.0.0.0",8],["10.0.0.0",8],["100.64.0.0",10],["127.0.0.0",8],["169.254.0.0",16],["172.16.0.0",12],["192.168.0.0",16],["224.0.0.0",3]]) blocked.addSubnet(a, p);
for (const [a, p] of [["::",128],["::1",128],["fc00::",7],["fe80::",10],["ff00::",8],["64:ff9b::",96],["2002::",16]]) blocked.addSubnet(a, p, "ipv6");
const isBlocked = (ip) => blocked.check(ip, net.isIPv6(ip) ? "ipv6" : "ipv4");
function safeLookup(host, opts, cb) {
  dns.lookup(host, { all: true }, (err, list) => {
    if (err) return cb(err);
    if (list.some((a) => isBlocked(a.address))) return cb(new Error("Private address blocked"));
    opts.all ? cb(null, list) : cb(null, list[0].address, list[0].family);
  });
}
const hooks = [];
function sendWebhook(m, o, attempt = 1) {
  if (!m.webhookUrl) return;
  const url = new URL(m.webhookUrl);
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (net.isIP(host) && isBlocked(host)) return;
  const body = JSON.stringify({ event: "payment.success", data: orderView(o, BASE_URL) });
  const t = Math.floor(Date.now() / 1000);
  const sig = crypto.createHmac("sha256", m.webhookSecret).update(`${t}.${body}`).digest("hex");
  let done = false, finish;
  hooks.push(new Promise((r) => (finish = r)));
  const result = (ok) => { o.hookFails = ok ? 0 : (o.hookFails || 0) + 1; save(); finish(); };
  const retry = () => { if (!done) result(false);
    if (!done && attempt < 4 && !process.env.VERCEL) setTimeout(() => sendWebhook(m, o, attempt + 1), attempt * 15_000).unref(); done = true; };
  const req = https.request(url, { method: "POST", lookup: safeLookup, timeout: 8000, headers: {
    "content-type": "application/json", "content-length": Buffer.byteLength(body), "x-colombus-signature": `t=${t},v1=${sig}`,
  } }, (res) => { res.resume(); if (res.statusCode >= 300) retry(); else if (!done) { done = true; result(true); } });
  req.on("timeout", () => req.destroy(new Error("timeout")));
  req.on("error", retry);
  req.end(body);
}

// ---------- Auto verification ----------
function applyAlerts(m, alerts) {
  let matched = 0;
  const inbox = m.gmail.user.toLowerCase();
  for (const a of [...alerts].reverse()) {
    const c = a.credit;
    if (!c || !a.trustedSender) continue;
    const key = sha(inbox + c.key);
    if (db.used.some((u) => u.key === key || (c.utr && u.utr === c.utr && u.inbox === inbox))) continue;
    const paise = Math.round(c.amount * 100);
    const owners = new Set(db.merchants.filter((x) => x.gmail.user.toLowerCase() === inbox && x.upiId.toLowerCase() === m.upiId.toLowerCase()).map((x) => x.id));
    const found = db.orders.filter((o) => owners.has(o.merchantId) && (o.status === "pending" || o.status === "expired") &&
      o.payable === paise && c.date >= o.createdAt - 60_000 && c.date <= o.expiresAt + GRACE_MS);
    if (found.length !== 1) continue; // ambiguous: leave for manual review
    const o = found[0];
    db.used.unshift({ key, utr: c.utr, inbox });
    if (db.used.length > 10000) db.used.length = 10000;
    markPaid(o, db.merchants.find((x) => x.id === o.merchantId), "gmail_auto", c.utr);
    matched++;
  }
  return matched;
}
const syncing = new Map(), lastSync = new Map();
function sync(m) {
  if (!autoVerify(m)) return Promise.resolve();
  if (syncing.has(m.id)) return syncing.get(m.id);
  if (Date.now() - Math.max(lastSync.get(m.id) || 0, m.gmail.lastRunAt || 0) < 8000) return Promise.resolve();
  lastSync.set(m.id, Date.now());
  const job = fetchAlerts({ user: m.gmail.user, password: decrypt(m.gmail.passwordEnc), trusted: trustedDomains(m) })
    .then((alerts) => { applyAlerts(m, alerts); m.gmail.lastError = ""; })
    .catch((e) => { m.gmail.lastError = str(e.message, 200); })
    .finally(() => { m.gmail.lastRunAt = Date.now(); syncing.delete(m.id); save(); });
  syncing.set(m.id, job);
  return job;
}
const background = setInterval(() => {
  expire();
  const now = Date.now();
  const waiting = new Set(db.orders.filter((o) => o.status !== "paid" && now < o.expiresAt + GRACE_MS).map((o) => o.merchantId));
  for (const m of db.merchants) if (waiting.has(m.id)) void sync(m);
}, 12_000).unref();
if (process.env.VERCEL) clearInterval(background); // Vercel: work happens inside requests

// ---------- HTTP ----------
const CSP = "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; font-src 'self'; script-src 'self' https://esm.sh; connect-src 'self' https://*.supabase.co https://esm.sh; frame-ancestors 'none'; base-uri 'none'; form-action 'self'";
function send(res, status, body, type = "application/json; charset=utf-8", extra = {}) {
  res.writeHead(status, {
    "content-type": type, "x-content-type-options": "nosniff", "referrer-policy": "no-referrer",
    "content-security-policy": CSP, "cache-control": "no-store", ...extra,
  });
  res.end(type.startsWith("application/json") ? JSON.stringify(body) : body);
}
function readJson(req) {
  return new Promise((resolve, reject) => {
    if (!String(req.headers["content-type"] || "").startsWith("application/json")) return reject(new HttpError(415, "Send Content-Type: application/json"));
    let size = 0; const chunks = [];
    req.on("data", (c) => { size += c.length; if (size > 2_500_000) { reject(new HttpError(413, "Body too large")); req.destroy(); } else chunks.push(c); });
    req.on("end", () => {
      try { const v = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"); v && typeof v === "object" ? resolve(v) : reject(new HttpError(400, "Invalid JSON")); }
      catch { reject(new HttpError(400, "Invalid JSON")); }
    });
    req.on("error", reject);
  });
}
const cookie = (req, name) => String(req.headers.cookie || "").split(/;\s*/).find((c) => c.startsWith(name + "="))?.slice(name.length + 1) || "";
const originOf = (req) => BASE_URL || `${TRUST_PROXY && req.headers["x-forwarded-proto"] === "https" ? "https" : "http"}://${req.headers.host}`;
const ipOf = (req) => (TRUST_PROXY && String(req.headers["x-forwarded-for"] || "").split(",").pop().trim()) || req.socket.remoteAddress;

function sessionMerchant(req) {
  const h = sha(cookie(req, "clb_session"));
  const s = db.sessions.find((x) => x.hash === h && x.exp > Date.now());
  return (s && db.merchants.find((m) => m.id === s.merchantId)) || bad("Please sign in", 401);
}
function apiMerchant(req) {
  const h = sha(String(req.headers.authorization || "").replace(/^Bearer\s+/i, ""));
  return db.merchants.find((m) => m.keyHash === h) || bad("Invalid API key", 401);
}
function startSession(req, res, m, extra = {}) {
  const token = rid(32);
  db.sessions = db.sessions.filter((s) => s.exp > Date.now()).slice(-2000);
  db.sessions.push({ hash: sha(token), merchantId: m.id, exp: Date.now() + 7 * 86400_000 });
  save();
  const secure = originOf(req).startsWith("https") ? "; Secure" : "";
  send(res, 200, { merchant: profile(m), ...extra }, undefined, { "set-cookie": `clb_session=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=604800${secure}` });
}

const routes = [];
const route = (method, pattern, handler) => routes.push({ method, re: new RegExp("^" + pattern + "$"), handler });
const ID = "([a-f0-9]{24})", SLUG = "([a-f0-9]{12})";

// Auth
route("GET", "/api/auth/config", (req, res) => {
  if (!SUPABASE_URL || !SUPABASE_ANON_KEY) bad("Google sign-in is not configured: add SUPABASE_ANON_KEY in Vercel", 503);
  send(res, 200, { supabaseUrl: SUPABASE_URL, anonKey: SUPABASE_ANON_KEY });
});
route("POST", "/api/auth/google/session", async (req, res) => {
  limit("google:" + ipOf(req), 12, 15 * 60_000);
  if (!SUPABASE_URL || !SUPABASE_ANON_KEY) bad("Google sign-in is not configured", 503);
  const b = await readJson(req);
  const accessToken = str(b.access_token, 8192);
  if (!accessToken) bad("Google sign-in token is missing", 400);
  let response;
  try {
    response = await fetch(SUPABASE_URL.replace(/\/+$/, "") + "/auth/v1/user", {
      headers: { apikey: SUPABASE_ANON_KEY, authorization: "Bearer " + accessToken },
      signal: AbortSignal.timeout(12000),
    });
  } catch { bad("Could not verify Google sign-in with Supabase. Please try again.", 503); }
  if (!response.ok) bad("Google sign-in could not be verified. Please sign in again.", 401);
  const user = await response.json();
  const isGoogle = user.app_metadata?.provider === "google" || (Array.isArray(user.identities) && user.identities.some((x) => x.provider === "google"));
  const email = str(user.email, 120).toLowerCase();
  const verified = Boolean(user.email_confirmed_at || user.confirmed_at || user.email_verified);
  if (!isGoogle || !verified || !/^[^\\s@]+@[^\\s@]+\.[^\\s@]+$/.test(email)) bad("Use a verified Google account to continue.", 401);
  let m = db.merchants.find((x) => x.email === email);
  if (m && m.googleSub && m.googleSub !== user.id) bad("This email is linked to another Google account.", 409);
  let apiKey = "";
  if (!m) {
    if (!SIGNUP_OPEN) bad("Signups are closed", 403);
    const business = str(b.business, 40);
    if (!business) bad("Enter your business name before continuing with Google.", 400);
    m = { id: rid(8), email, password: hashPassword(rid(32)), googleSub: user.id, business, upiId: "", supportTelegram: "", expiryMinutes: 10, minAmount: 1,
      webhookUrl: "", webhookSecret: "whsec_" + rid(24), staticQr: "", keyHash: "", keyHint: "", createdAt: Date.now(),
      gmail: { user: "", passwordEnc: "", domains: "famapp.in, fampay.in", lastRunAt: null, lastError: "" } };
    apiKey = newApiKey(m);
    db.merchants.push(m);
  } else {
    // A verified Google identity may be linked to an existing email account once.
    m.googleSub = user.id;
  }
  startSession(req, res, m, apiKey ? { apiKey } : {});
});
route("POST", "/api/auth/signup", async (req, res) => {
  if (!SIGNUP_OPEN) bad("Signups are closed", 403);
  limit("signup:" + ipOf(req), 5, 3600_000);
  const b = await readJson(req);
  const email = str(b.email, 120).toLowerCase(), password = String(b.password || ""), business = str(b.business, 40);
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) bad("Enter a valid email address");
  if (password.length < 8 || password.length > 200) bad("Password must be at least 8 characters");
  if (!business) bad("Enter your business name");
  if (db.merchants.some((m) => m.email === email)) bad("This email is already registered", 409);
  const m = { id: rid(8), email, password: hashPassword(password), business, upiId: "", supportTelegram: "", expiryMinutes: 10, minAmount: 1,
    webhookUrl: "", webhookSecret: "whsec_" + rid(24), staticQr: "", keyHash: "", keyHint: "", createdAt: Date.now(),
    gmail: { user: "", passwordEnc: "", domains: "famapp.in, fampay.in", lastRunAt: null, lastError: "" } };
  const apiKey = newApiKey(m);
  db.merchants.push(m);
  startSession(req, res, m, { apiKey });
});
route("POST", "/api/auth/login", async (req, res) => {
  limit("login:" + ipOf(req), 10, 15 * 60_000);
  const b = await readJson(req);
  const m = db.merchants.find((x) => x.email === str(b.email, 120).toLowerCase());
  if (!m || !checkPassword(String(b.password || "").slice(0, 200), m.password)) bad("Incorrect email or password", 401);
  startSession(req, res, m);
});
route("POST", "/api/auth/logout", async (req, res) => {
  await readJson(req);
  const h = sha(cookie(req, "clb_session"));
  db.sessions = db.sessions.filter((s) => s.hash !== h); save();
  send(res, 200, { ok: true }, undefined, { "set-cookie": "clb_session=; HttpOnly; Path=/; Max-Age=0" });
});

// Dashboard
route("GET", "/api/me", (req, res) => {
  const m = sessionMerchant(req); expire();
  const mine = db.orders.filter((o) => o.merchantId === m.id), paid = mine.filter((o) => o.status === "paid");
  const day = (t) => new Date(t + 330 * 60_000).toISOString().slice(0, 10); // IST
  const daily = Array.from({ length: 30 }, (_, i) => {
    const date = day(Date.now() - (29 - i) * 86400_000);
    return { date, amount: paid.filter((o) => day(o.paidAt) === date).reduce((s, o) => s + o.payable, 0) / 100 };
  });
  // Periods follow IST calendar dates; weeks start on Monday.
  const back = (n) => day(Date.now() - n * 86400_000), today = back(0);
  const dow = (new Date(today).getUTCDay() + 6) % 7, month = today.slice(0, 7);
  const lastMonth = back(Number(today.slice(8))).slice(0, 7);
  const sum = (test) => { const l = paid.filter((o) => test(day(o.paidAt))); return { count: l.length, amount: l.reduce((s, o) => s + o.payable, 0) / 100 }; };
  const range = (from, to) => sum((d) => d >= from && d <= to);
  const periods = [
    ["Today", range(today, today), "Yesterday", range(back(1), back(1))],
    ["This week", range(back(dow), today), "Last week", range(back(dow + 7), back(dow + 1))],
    ["This month", sum((d) => d.startsWith(month)), "Last month", sum((d) => d.startsWith(lastMonth))],
  ];
  send(res, 200, {
    periods, daily, merchant: profile(m),
    stats: { revenue: paid.reduce((s, o) => s + o.payable, 0) / 100, paid: paid.length, pending: mine.filter((o) => o.status === "pending").length, total: mine.length },
    orders: mine.slice(0, 100).map((o) => ({ ...orderView(o, originOf(req)), submitted_utr: o.submittedUtr })),
    links: db.links.filter((l) => l.merchantId === m.id).map((l) => ({ ...l, url: `${originOf(req)}/l/${l.id}` })),
  });
});
route("PUT", "/api/me/settings", async (req, res) => {
  const m = sessionMerchant(req), b = await readJson(req);
  const next = {};
  if (b.business !== undefined) next.business = str(b.business, 40) || bad("Business name cannot be empty");
  if (b.upiId !== undefined) { next.upiId = str(b.upiId, 80); if (next.upiId && !/^[\w.-]{2,}@[A-Za-z][A-Za-z0-9]+$/.test(next.upiId)) bad("Enter the UPI ID like name@fam"); }
  if (b.supportTelegram !== undefined) { const t = str(b.supportTelegram, 33).replace(/^@/, ""); if (t && !/^\w{5,32}$/.test(t)) bad("Invalid Telegram username"); next.supportTelegram = t; }
  if (b.expiryMinutes !== undefined) next.expiryMinutes = Math.min(60, Math.max(3, Math.round(Number(b.expiryMinutes)) || 10));
  if (b.minAmount !== undefined) next.minAmount = Math.min(100_000, Math.max(1, Math.round(Number(b.minAmount)) || 1));
  if (b.webhookUrl !== undefined) next.webhookUrl = httpUrl(b.webhookUrl, "Webhook URL", true);
  if (b.clearStaticQr) next.staticQr = "";
  if (b.staticQr) {
    if (!/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(b.staticQr) || b.staticQr.length > 2_000_000) bad("QR image must be PNG, JPG or WebP and under 1.4 MB");
    next.staticQr = b.staticQr;
  }
  Object.assign(m, next); save();
  send(res, 200, { merchant: profile(m) });
});
route("PUT", "/api/me/gmail", async (req, res) => {
  const m = sessionMerchant(req), b = await readJson(req);
  if (b.clear) Object.assign(m.gmail, { user: "", passwordEnc: "", lastError: "" });
  else {
    const user = str(b.user, 120), domains = str(b.domains, 200).toLowerCase() || "famapp.in, fampay.in";
    if (!/^[^\s@"]+@[^\s@"]+\.[^\s@"]+$/.test(user)) bad("Enter a valid Gmail address");
    const list = domains.split(",").map((s) => s.trim()).filter(Boolean);
    const open = ["gmail.com", "googlemail.com", "outlook.com", "hotmail.com", "yahoo.com", "proton.me", "icloud.com"];
    if (!list.length || list.some((d) => !/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(d) || open.includes(d))) bad("Sender domain must be your FamPay or bank domain, not a public mail provider");
    const password = String(b.password || "").replace(/\s+/g, "");
    if (password && password.length !== 16) bad("A Google App Password is 16 characters");
    if (!password && (!m.gmail.passwordEnc || user !== m.gmail.user)) bad("Enter the App Password");
    Object.assign(m.gmail, { user, domains: list.join(", "), lastError: "" });
    if (password) m.gmail.passwordEnc = encrypt(password);
  }
  save();
  send(res, 200, { merchant: profile(m) });
});
route("POST", "/api/me/gmail/test", async (req, res) => {
  const m = sessionMerchant(req); await readJson(req);
  if (!autoVerify(m)) bad("Save your Gmail details first");
  limit("test:" + m.id, 6, 60_000);
  try {
    const list = await fetchAlerts({ user: m.gmail.user, password: decrypt(m.gmail.passwordEnc), trusted: trustedDomains(m), lookbackHours: 72, max: 8, onlyTrusted: false });
    send(res, 200, { emails: list.map((a) => ({ from: a.from, subject: a.subject, trusted: a.trustedSender, amount: a.credit?.amount ?? null })) });
  } catch (e) { bad("Could not connect to Gmail: " + e.message); }
});
route("POST", "/api/me/key", async (req, res) => {
  const m = sessionMerchant(req); await readJson(req);
  const apiKey = newApiKey(m); save();
  send(res, 200, { apiKey, merchant: profile(m) });
});
route("POST", "/api/me/orders", async (req, res) => {
  const m = sessionMerchant(req), b = await readJson(req);
  send(res, 201, orderView(createOrder(m, { amount: b.amount, note: b.note }), originOf(req)));
});
route("POST", `/api/me/orders/${ID}/(approve|reject)`, async (req, res, [id, action]) => {
  const m = sessionMerchant(req); await readJson(req);
  const o = db.orders.find((x) => x.id === id && x.merchantId === m.id) || bad("Order not found", 404);
  if (o.status === "paid") bad("Order is already paid", 409);
  if (action === "approve") markPaid(o, m, "manual", o.submittedUtr);
  else { o.status = "rejected"; save(); }
  send(res, 200, orderView(o, originOf(req)));
});
route("POST", "/api/me/links", async (req, res) => {
  const m = sessionMerchant(req), b = await readJson(req);
  if (db.links.filter((l) => l.merchantId === m.id).length >= 100) bad("Maximum 100 links");
  const amount = b.amount === "" || b.amount == null ? null : Number(b.amount);
  if (amount !== null && (!Number.isInteger(amount) || amount < m.minAmount || amount > 100_000)) bad("Invalid amount");
  const link = { id: rid(6), merchantId: m.id, title: str(b.title, 60) || "Payment", amount, redirectUrl: httpUrl(b.redirectUrl, "Redirect URL"), createdAt: Date.now() };
  db.links.unshift(link); save();
  send(res, 201, link);
});
route("DELETE", `/api/me/links/${SLUG}`, async (req, res, [id]) => {
  const m = sessionMerchant(req); await readJson(req);
  db.links = db.links.filter((l) => !(l.id === id && l.merchantId === m.id)); save();
  send(res, 200, { ok: true });
});

// Public merchant API (server-to-server, API key)
route("POST", "/api/v1/orders", async (req, res) => {
  const m = apiMerchant(req); limit("api:" + m.id, 120, 60_000);
  const b = await readJson(req);
  send(res, 201, orderView(createOrder(m, { amount: b.amount, note: b.note, customerRef: b.customer_ref, redirectUrl: b.redirect_url }), originOf(req)));
});
route("GET", `/api/v1/orders/${ID}`, (req, res, [id]) => {
  const m = apiMerchant(req); limit("apiget:" + m.id, 600, 60_000); expire();
  const o = db.orders.find((x) => x.id === id && x.merchantId === m.id) || bad("Order not found", 404);
  send(res, 200, orderView(o, originOf(req)));
});

// Customer side
function payView(o) {
  const m = db.merchants.find((x) => x.id === o.merchantId);
  return {
    business: m.business, support: m.supportTelegram, auto: autoVerify(m), status: o.status, code: o.code, note: o.note,
    amount: (o.payable / 100).toFixed(2), upiId: m.upiId, utr: o.utr, expiresAt: o.expiresAt, now: Date.now(),
    upiUri: o.status === "pending" ? o.upiUri : "", qr: o.status !== "pending" ? "" : m.staticQr || `/qr/${o.id}.svg`,
    staticQr: Boolean(m.staticQr), redirectUrl: o.status === "paid" ? o.redirectUrl : "",
  };
}
const publicOrder = (id) => db.orders.find((o) => o.id === id) || bad("Order not found", 404);
route("GET", `/api/pay/${ID}`, (req, res, [id]) => { expire(); send(res, 200, payView(publicOrder(id))); });
route("POST", `/api/pay/${ID}/verify`, async (req, res, [id]) => {
  limit("verify:" + ipOf(req), 20, 60_000);
  const b = await readJson(req); expire();
  const o = publicOrder(id);
  const utr = str(b.utr, 32).toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (utr && o.status !== "paid") { o.submittedUtr = utr; save(); }
  if (o.status !== "paid") await sync(db.merchants.find((m) => m.id === o.merchantId));
  send(res, 200, payView(o));
});
route("GET", `/api/links/${SLUG}`, (req, res, [id]) => {
  const l = db.links.find((x) => x.id === id) || bad("Link not found", 404);
  const m = db.merchants.find((x) => x.id === l.merchantId);
  send(res, 200, { title: l.title, amount: l.amount, business: m.business, minAmount: m.minAmount });
});
route("POST", `/api/links/${SLUG}/orders`, async (req, res, [id]) => {
  limit("link:" + ipOf(req), 10, 60_000);
  const b = await readJson(req);
  const l = db.links.find((x) => x.id === id) || bad("Link not found", 404);
  const m = db.merchants.find((x) => x.id === l.merchantId);
  const o = createOrder(m, { amount: l.amount ?? b.amount, note: l.title, redirectUrl: l.redirectUrl, linkId: l.id });
  send(res, 201, { url: `/pay/${o.id}` });
});
route("GET", `/qr/${ID}\\.(png|svg)`, (req, res, [id, ext]) => {
  const o = publicOrder(id);
  if (o.status !== "pending" || o.expiresAt <= Date.now()) bad("QR expired", 410);
  const m = db.merchants.find((x) => x.id === o.merchantId);
  if (m.staticQr) {
    const [, type, data] = m.staticQr.match(/^data:([^;]+);base64,(.*)$/);
    return send(res, 200, Buffer.from(data, "base64"), type);
  }
  send(res, 200, ext === "png" ? QR.png(o.upiUri) : QR.svg(o.upiUri), ext === "png" ? "image/png" : "image/svg+xml");
});

// Static files and pages
const TYPES = { ".html": "text/html; charset=utf-8", ".css": "text/css; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".png": "image/png", ".jpg": "image/jpeg", ".woff": "font/woff" };
const FILES = new Set(fs.readdirSync(PUBLIC_DIR));
const PAGES = [[/^\/$/, "index.html"], [/^\/dashboard$/, "dashboard.html"], [/^\/oauth-callback$/, "oauth-callback.html"], [/^\/docs$/, "docs.html"], [/^\/(pay\/[a-f0-9]{24}|l\/[a-f0-9]{12})$/, "pay.html"]];

async function handle(req, res) {
  try {
    const { pathname } = new URL(req.url, "http://x");
    for (const r of routes) {
      const hit = r.method === req.method && pathname.match(r.re);
      if (hit) return await r.handler(req, res, hit.slice(1));
    }
    if (req.method === "GET") {
      const page = PAGES.find(([re]) => re.test(pathname))?.[1];
      const file = page || pathname.slice(1);
      if (FILES.has(file)) return send(res, 200, fs.readFileSync(path.join(PUBLIC_DIR, file)), TYPES[path.extname(file)], page ? {} : { "cache-control": "public, max-age=3600" });
    }
    bad("Not found", 404);
  } catch (e) {
    if (!e.status) console.error(e);
    if (!res.headersSent) send(res, e.status || 500, { error: e.status ? e.message : "Server error" });
  }
}
const server = http.createServer(handle);
async function start() {
  if (!store || !process.env.SESSION_SECRET) throw new Error("Set SUPABASE_URL, SUPABASE_SECRET_KEY and SESSION_SECRET (see .env.example)");
  const local = { ...db };
  await store.load(db);
  if (!db.merchants.length && local.merchants.length) { Object.assign(db, local); await store.flush(); } // one-time import of data/db.json
  for (const sig of ["SIGINT", "SIGTERM"]) process.once(sig, async () => { await store.flush(); process.exit(0); });
  server.listen(PORT, () => console.log(`Colombus Autopay Gateway → http://localhost:${PORT} (Supabase)`));
}
if (require.main === module) start().catch((e) => { console.error(e.message); process.exit(1); });
module.exports = { server, db, applyAlerts, handle, store, sync, expire, sendWebhook, hooks, GRACE_MS };
