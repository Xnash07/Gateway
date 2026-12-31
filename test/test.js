// Run: node test/test.js
process.env.DATA_DIR = require("node:fs").mkdtempSync(require("node:path").join(require("node:os").tmpdir(), "clb-"));
const assert = require("node:assert");
const { server, db, applyAlerts } = require("../server");
const { parseMessage } = require("../lib/mail");

const mailFrom = (from, auth, amount, id, extra = "") => Buffer.from(
  `${auth ? `Authentication-Results: mx.google.com;\r\n dkim=${auth.result} header.i=@${auth.domain} header.s=x\r\n` : ""}${extra}` +
  `From: FamApp <${from}>\r\nSubject: You received Rs ${amount}\r\nMessage-ID: <${id}>\r\nContent-Type: text/plain; charset=utf-8\r\n\r\nYou received Rs ${amount} from Test. UTR: 4123456789${id.padStart(2, "0")}\r\n`);

(async () => {
  await new Promise((r) => server.listen(0, r));
  const base = `http://127.0.0.1:${server.address().port}`;
  let cookie = "";
  const call = async (url, method = "GET", body, headers = {}) => {
    const r = await fetch(base + url, { method, headers: { cookie, ...(body ? { "content-type": "application/json" } : {}), ...headers }, body: body && JSON.stringify(body) });
    if (r.headers.get("set-cookie")) cookie = r.headers.get("set-cookie").split(";")[0];
    return { status: r.status, data: (r.headers.get("content-type") || "").includes("json") ? await r.json() : Buffer.from(await r.arrayBuffer()) };
  };
  const up = await call("/api/auth/signup", "POST", { email: "a@b.co", password: "password123", business: "Test Shop" });
  assert.equal(up.status, 200); const key = up.data.apiKey;
  assert.equal((await call("/api/me/settings", "PUT", { upiId: "shop@fam" })).status, 200);
  assert.equal((await call("/api/me/settings", "PUT", { webhookUrl: "http://x.com" })).status, 400);
  assert.equal((await call("/api/me/gmail", "PUT", { user: "s@gmail.com", password: "abcdabcdabcdabcd", domains: "gmail.com" })).status, 400);
  assert.equal((await call("/api/me/gmail", "PUT", { user: "s@gmail.com", password: "abcdabcdabcdabcd" })).status, 200);

  const auth = { authorization: "Bearer " + key };
  assert.equal((await call("/api/v1/orders", "POST", { amount: 100 }, { authorization: "Bearer nope" })).status, 401);
  const made = await call("/api/v1/orders", "POST", { amount: 100 }, auth);
  assert.equal(made.status, 201);
  const o = made.data, paise = o.payable_amount;
  assert(Number(paise) > 100 && Number(paise) < 101);
  assert.equal((await call(`/qr/${o.id}.png`)).data.subarray(1, 4).toString(), "PNG");
  assert.equal((await call(`/api/v1/orders/${o.id}`, "GET", null, auth)).data.status, "pending");

  // forged alerts must not confirm anything
  const m = db.merchants[0], now = Date.now(), t = ["famapp.in"], good = { result: "pass", domain: "famapp.in" };
  const forged = [
    parseMessage(mailFrom("no-reply@famapp.in", null, paise, "1"), now, t),
    parseMessage(mailFrom("attacker@evil.com", { result: "pass", domain: "evil.com" }, paise, "2"), now, t),
    parseMessage(mailFrom("no-reply@famapp.in", { result: "fail", domain: "famapp.in" }, paise, "3"), now, t),
    parseMessage(mailFrom("no-reply@famapp.in", { result: "pass", domain: "evil.com" }, paise, "4", "Authentication-Results: mx.google.com; dkim=pass header.i=@famapp.in\r\n"), now, t),
  ];
  assert(forged.every((a) => !a.trustedSender));
  assert.equal(applyAlerts(m, forged), 0);
  assert.equal(applyAlerts(m, [parseMessage(mailFrom("no-reply@famapp.in", good, paise, "5"), now - 3600_000, t)]), 0, "old mail");

  const real = parseMessage(mailFrom("no-reply@famapp.in", good, paise, "6"), now, t);
  assert(real.trustedSender);
  assert.equal(applyAlerts(m, [real]), 1);
  assert.equal((await call(`/api/pay/${o.id}`)).data.status, "paid");
  const second = (await call("/api/v1/orders", "POST", { amount: 100 }, auth)).data;
  assert.notEqual(second.payable_amount, paise, "recent amount not reused");
  assert.equal(applyAlerts(m, [real]), 0, "replay");

  const link = (await call("/api/me/links", "POST", { title: "Ticket", amount: 50 })).data;
  assert.equal((await call(`/api/links/${link.id}/orders`, "POST", { amount: 1 })).status, 201);
  assert.equal(db.orders[0].base, 50, "customer cannot change a fixed amount");
  cookie = "";
  assert.equal((await call("/api/me")).status, 401);
  assert.equal((await call("/../server.js")).status, 404);
  console.log("All tests passed");
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
