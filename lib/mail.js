// Gmail IMAP reader + payment-alert parser. No dependencies.
const tls = require("node:tls");

const POSITIVE_CREDIT_RE =
  /(?:\b(?:credited|credit\s+alert|payment\s+received|money\s+received|money\s+added|received\s+(?:a\s+)?payment|deposited|paid\s+you|sent\s+you|upi\s+credit|received\s+from|has\s+received|added\s+to\s+your\s+(?:fam(?:pay|app|x)?|wallet|account|a\/c))\b|\b(?:you(?:'ve|\s+have)?\s+)?received\s+(?:an?\s+(?:amount|payment)\s+of\s+)?(?:rs\.?|inr|₹)\s*[0-9]|(?:rs\.?|inr|₹)\s*[0-9][0-9,]*(?:\.[0-9]{1,2})?\s*(?:has\s+been\s+|is\s+|was\s+)?(?:credited|received|added|deposited)\b)/i;
const STRONG_CREDIT_RE =
  /(?:\b(?:credited\s+to\s+(?:your|a\/c|account|fam(?:pay|app|x)?|wallet)|received\s+from|payment\s+received|money\s+received|money\s+added|paid\s+you|sent\s+you|upi\s+credit|added\s+to\s+your\s+(?:fam(?:pay|app|x)?|wallet|account|a\/c))\b|\b(?:you(?:'ve|\s+have)?\s+)?received\s+(?:an?\s+(?:amount|payment)\s+of\s+)?(?:rs\.?|inr|₹)\s*[0-9]|(?:rs\.?|inr|₹)\s*[0-9][0-9,]*(?:\.[0-9]{1,2})?\s*(?:has\s+been\s+|is\s+|was\s+)?(?:credited|received|added|deposited)\b)/i;
const DEBIT_RE =
  /(?:\b(?:debited\s+from|has\s+been\s+debited|is\s+debited|was\s+debited|debit\s+alert|you\s+(?:have\s+)?paid|you\s+(?:have\s+)?sent|money\s+sent|payment\s+sent|amount\s+sent|withdrawn|spent\s+on|deducted\s+from|paid\s+to(?!\s+you(?:r)?\b)|transferred\s+to(?!\s+you(?:r)?\b))\b|(?:rs\.?|inr|₹)\s*[0-9][0-9,]*(?:\.[0-9]{1,2})?\s*(?:has\s+been\s+|is\s+|was\s+)?(?:debited|sent\s+to|paid\s+to|deducted|withdrawn|transferred\s+to)\b)/i;
const FAILED_RE = /\b(?:payment\s+failed|transaction\s+failed|txn\s+failed|has\s+failed|was\s+declined|payment\s+declined|unsuccessful\s+(?:payment|transaction))\b/i;
const BALANCE_RE = /\b(?:bal|balance|avl|available|limit|closing)\b/i;
const ORDER_CODE_RE = /\bCLB-[A-F0-9]{8}\b/i;

const htmlToText = (html) => String(html || "")
  .replace(/<(style|script)[\s\S]*?<\/\1>/gi, " ").replace(/<[^>]+>/g, " ")
  .replace(/&#8377;|&#x20b9;/gi, "₹").replace(/&nbsp;/gi, " ").replace(/&amp;/gi, "&").replace(/\s+/g, " ").trim();

function rupees(token) {
  const n = Number(String(token || "").replace(/,/g, ""));
  return Number.isFinite(n) && n > 0 && n <= 5_000_000 ? Number(n.toFixed(2)) : null;
}
function extractAmount(text) {
  const patterns = [
    /(?:credited(?:\s+with|\s+by|\s+for)?|received|paid\s+you|sent\s+you|deposit(?:ed)?|added)\s*(?:a\s+payment\s+of\s*|an\s+amount\s+of\s*|of\s*)?(?:Rs\.?|INR|₹)\s*([0-9][0-9,]*(?:\.[0-9]{1,2})?)/i,
    /(?:Rs\.?|INR|₹)\s*([0-9][0-9,]*(?:\.[0-9]{1,2})?)\s*(?:has\s+been\s+|is\s+|was\s+)?(?:credited|received|added|deposited)\b/i,
    /\b(?:amount(?:\s+received|\s+credited)?|received\s+amount)\s*[:\-]?\s*(?:Rs\.?|INR|₹)\s*([0-9][0-9,]*(?:\.[0-9]{1,2})?)/i,
  ];
  for (const re of patterns) { const v = rupees(text.match(re)?.[1]); if (v !== null) return v; }
  for (const m of text.matchAll(/(?:Rs\.?|INR|₹)\s*([0-9][0-9,]*(?:\.[0-9]{1,2})?)/gi)) {
    if (BALANCE_RE.test(text.slice(Math.max(0, m.index - 25), m.index))) continue;
    const v = rupees(m[1]); if (v !== null) return v;
  }
  return null;
}
function extractUtr(text) {
  const labeled = text.match(/(?:UTR(?:\s*(?:No\.?|Number|ID))?|RRN(?:\s*(?:No\.?|ID))?|UPI\s*Ref(?:erence)?(?:\s*(?:No\.?|Number|ID))?|Ref(?:erence)?(?:\s*(?:No\.?|Number|ID))|Txn\s*(?:ID|Ref(?:erence)?)|Transaction\s*(?:ID|Ref(?:erence)?(?:\s*No\.?)?))\s*[:#-]?\s*([A-Z0-9]{10,22})\b/i);
  if (labeled && /\d{6,}/.test(labeled[1])) return labeled[1].toUpperCase();
  return text.match(/\bUPI\/[A-Z0-9]+\/(\d{12})\b/i)?.[1] || text.match(/(?:UPI|IMPS|Ref(?:erence)?|RRN)\b[^0-9]{0,20}(\d{12})\b/i)?.[1] || "";
}

// ---------- MIME ----------
function decodeBytes(buf, charset) {
  try { return new TextDecoder(charset || "utf-8").decode(buf); } catch { return buf.toString("utf8"); }
}
const qpBytes = (s) => Buffer.from(s.replace(/=\r?\n/g, "").replace(/=([0-9A-F]{2})/gi, (_, h) => String.fromCharCode(parseInt(h, 16))), "latin1");
const decodeWords = (s) => String(s || "").replace(/\?=\s+=\?/g, "?==?").replace(/=\?([^?]+)\?([bq])\?([^?]*)\?=/gi, (_, cs, enc, data) =>
  decodeBytes(enc.toLowerCase() === "b" ? Buffer.from(data, "base64") : qpBytes(data.replace(/_/g, " ")), cs));

// raw is a latin1 string so bytes survive until charset decoding
function splitPart(raw) {
  const i = raw.search(/\r?\n\r?\n/);
  const head = i < 0 ? raw : raw.slice(0, i);
  const body = i < 0 ? "" : raw.slice(i).replace(/^\r?\n\r?\n/, "");
  const headers = [];
  for (const line of head.replace(/\r?\n[ \t]+/g, " ").split(/\r?\n/)) {
    const k = line.indexOf(":");
    if (k > 0) headers.push([line.slice(0, k).toLowerCase(), Buffer.from(line.slice(k + 1).trim(), "latin1").toString("utf8")]);
  }
  return { headers, body, get: (n) => headers.find((h) => h[0] === n)?.[1] || "" };
}
function walk(raw, out, depth = 0) {
  const p = splitPart(raw);
  const type = p.get("content-type") || "text/plain";
  const boundary = type.match(/boundary="?([^";]+)"?/i)?.[1];
  if (/^multipart\//i.test(type) && boundary && depth < 6) {
    for (const seg of p.body.split("--" + boundary).slice(1)) {
      if (seg.startsWith("--")) break;
      walk(seg.replace(/^\r?\n/, ""), out, depth + 1);
    }
  } else if (/^text\//i.test(type) && !/attachment/i.test(p.get("content-disposition"))) {
    const enc = p.get("content-transfer-encoding").toLowerCase();
    const buf = enc === "base64" ? Buffer.from(p.body, "base64") : enc === "quoted-printable" ? qpBytes(p.body) : Buffer.from(p.body, "latin1");
    const text = decodeBytes(buf, type.match(/charset="?([^";]+)"?/i)?.[1]);
    if (/^text\/html/i.test(type)) out.html += " " + text; else out.text += " " + text;
  }
  return p;
}

const domainOk = (domain, trusted) => trusted.some((t) => domain === t || domain.endsWith("." + t));

// Only the TOPMOST Authentication-Results header is Google's own; anything lower could be forged by the sender.
function authenticated(headers, trusted) {
  const ar = headers.find((h) => h[0] === "authentication-results")?.[1] || "";
  if (!/^\s*mx\.google\.com\s*;/i.test(ar)) return false;
  return ar.split(";").some((part) => {
    if (!/^\s*dkim=pass\b/i.test(part)) return false;
    const d = part.match(/header\.(?:i|d)=(?:[^\s@]*@)?([A-Za-z0-9.-]+)/i)?.[1]?.toLowerCase();
    return Boolean(d && domainOk(d, trusted));
  });
}

function parseMessage(rawBuf, internalDate, trusted) {
  const out = { text: "", html: "" };
  const top = walk(rawBuf.toString("latin1"), out);
  const from = decodeWords(top.get("from"));
  const subject = decodeWords(top.get("subject"));
  const address = (from.match(/<([^<>]*)>\s*$/)?.[1] || from).trim().toLowerCase();
  const trustedSender = domainOk(address.split("@").pop() || "", trusted) && authenticated(top.headers, trusted);
  const combined = [subject, [out.text, htmlToText(out.html)].join(" ").replace(/\s+/g, " ").trim()].filter(Boolean).join(" | ");
  const info = { from: from.slice(0, 120), subject: subject.slice(0, 140), trustedSender, credit: null };
  if (!combined || FAILED_RE.test(combined) || !POSITIVE_CREDIT_RE.test(combined)) return info;
  if (DEBIT_RE.test(combined) && !STRONG_CREDIT_RE.test(combined)) return info;
  const amount = extractAmount(combined);
  if (amount === null) return info;
  const utr = extractUtr(combined);
  info.credit = {
    key: top.get("message-id") || `${internalDate}:${amount}:${utr}`,
    amount, utr, date: internalDate,
    orderCode: combined.match(ORDER_CODE_RE)?.[0]?.toUpperCase() || "",
  };
  return info;
}

// ---------- IMAP ----------
function openImap({ host = "imap.gmail.com", port = 993, timeout = 20000 } = {}) {
  return new Promise((resolve, reject) => {
    const sock = tls.connect({ host, port, servername: host });
    let buf = Buffer.alloc(0), waiter = null, seq = 0, dead = null;
    const fail = (err) => { dead = err; sock.destroy(); reject(err); waiter?.reject(err); waiter = null; };
    sock.setTimeout(timeout, () => fail(new Error("Gmail connection timed out")));
    sock.on("error", fail);
    sock.on("close", () => { if (waiter) fail(new Error("Gmail closed the connection")); });
    // Read one logical response line, pulling in {n} literals.
    let pos = 0, line = "", literals = [], lines = [], greeted = false;
    sock.on("data", (d) => {
      buf = Buffer.concat([buf, d]);
      if (buf.length > 8_000_000) return fail(new Error("Mail response too large"));
      for (;;) {
        const nl = buf.indexOf("\r\n", pos);
        if (nl < 0) break;
        const piece = buf.toString("latin1", pos, nl);
        const lit = piece.match(/\{(\d+)\}$/);
        if (lit) {
          const n = Number(lit[1]);
          if (buf.length < nl + 2 + n) break;
          literals.push(buf.subarray(nl + 2, nl + 2 + n));
          line += piece; pos = nl + 2 + n;
          continue;
        }
        const full = { text: line + piece, literals };
        buf = buf.subarray(nl + 2); pos = 0; line = ""; literals = [];
        if (!greeted) { greeted = true; resolve(api); continue; }
        if (waiter && full.text.startsWith(waiter.tag + " ")) {
          const w = waiter; waiter = null;
          const got = lines; lines = [];
          if (/^\S+ OK/i.test(full.text)) w.resolve(got);
          else w.reject(new Error(full.text.replace(/^\S+ /, "")));
        } else lines.push(full);
      }
    });
    const api = {
      cmd(command) {
        if (dead) return Promise.reject(dead);
        const tag = "A" + ++seq;
        return new Promise((res, rej) => { waiter = { tag, resolve: res, reject: rej }; sock.write(`${tag} ${command}\r\n`); });
      },
      close() { sock.end(); setTimeout(() => sock.destroy(), 500).unref(); },
    };
  });
}

const quote = (s) => `"${String(s).replace(/[\r\n]/g, "").replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
const MONTHS = "Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec".split(" ");

async function fetchAlerts({ user, password, trusted, lookbackHours = 24, max = 30, onlyTrusted = true }) {
  const imap = await openImap();
  try {
    await imap.cmd(`LOGIN ${quote(user)} ${quote(password)}`);
    await imap.cmd("EXAMINE INBOX");
    const d = new Date(Date.now() - lookbackHours * 3600_000);
    const since = `${d.getUTCDate()}-${MONTHS[d.getUTCMonth()]}-${d.getUTCFullYear()}`;
    // Ask Gmail for trusted-domain mail only, so inbox noise can't push alerts out of the window.
    const queries = onlyTrusted ? trusted.map((t) => `UID SEARCH SINCE ${since} FROM ${quote(t)}`) : [`UID SEARCH SINCE ${since}`];
    const uids = new Set();
    for (const q of queries) for (const l of await imap.cmd(q))
      if (/^\* SEARCH/i.test(l.text)) l.text.split(" ").slice(2).forEach((u) => u && uids.add(Number(u)));
    const out = [];
    for (const uid of [...uids].sort((a, b) => b - a).slice(0, max)) {
      const res = await imap.cmd(`UID FETCH ${uid} (INTERNALDATE BODY.PEEK[]<0.200000>)`);
      for (const l of res) {
        if (!l.literals.length) continue;
        const when = l.text.match(/INTERNALDATE "([^"]+)"/i)?.[1];
        const ms = when ? Date.parse(when.trim().replace(/-/g, " ")) : NaN;
        if (Number.isFinite(ms)) out.push(parseMessage(l.literals[0], ms, trusted));
      }
    }
    await imap.cmd("LOGOUT").catch(() => {});
    return out;
  } finally { imap.close(); }
}

module.exports = { fetchAlerts, parseMessage };
