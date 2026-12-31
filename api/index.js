// Vercel entry: lock, load from Supabase, handle, save, then reply.
process.env.DATA_DIR = "/tmp/clb";
process.env.TRUST_PROXY = "true";
const app = require("../server");

module.exports = async (req, res) => {
  const { pathname } = new URL(req.url, "http://x");
  if (!/^\/(api|qr)\//.test(pathname)) return app.handle(req, res); // pages need no data
  const reply = (status, error) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify({ error })); };
  const { db, store } = app;
  if (!store || !process.env.SESSION_SECRET || !process.env.BASE_URL) return reply(500, "Missing environment variables");
  const cron = pathname === "/api/cron";
  if (cron && (!process.env.CRON_SECRET || req.headers.authorization !== "Bearer " + process.env.CRON_SECRET)) return reply(401, "Unauthorized");
  const end = res.end.bind(res);
  let unlock, answer;
  try {
    unlock = await store.lock();
    await store.load(db);
    app.hooks.length = 0;
    res.end = (...args) => (answer = args); // hold the reply until data is saved
    app.expire();
    // Check Gmail when someone is waiting on an order, or for everyone on cron.
    const id = pathname.match(/^\/api\/(?:pay|v1\/orders)\/([a-f0-9]{24})$/)?.[1];
    const waiting = db.orders.filter((o) => o.status !== "paid" && Date.now() < o.expiresAt + app.GRACE_MS && (cron || (req.method === "GET" && o.id === id)));
    const merchant = (mid) => db.merchants.find((m) => m.id === mid);
    await Promise.all([...new Set(waiting.map((o) => o.merchantId))].map((mid) => app.sync(merchant(mid))));
    if (cron) {
      for (const o of db.orders.filter((o) => o.status === "paid" && o.hookFails > 0 && o.hookFails < 4).slice(0, 10)) app.sendWebhook(merchant(o.merchantId), o);
      res.writeHead(200, { "content-type": "application/json" }); res.end('{"ok":true}');
    } else await app.handle(req, res);
    await Promise.all(app.hooks);
    await store.commit();
    res.end = end;
    end(...(answer || []));
  } catch (e) {
    const message = String(e?.message || "");
    console.error(message);
    res.end = end;
    if (!res.headersSent) {
      if (/Supabase 401:.*Unregistered API key/i.test(message)) {
        reply(503, "Supabase rejected SUPABASE_SECRET_KEY. Confirm SUPABASE_URL and SUPABASE_SECRET_KEY are from the same project, then redeploy.");
      } else if (/Supabase 404|relation .* does not exist/i.test(message)) {
        reply(503, "Supabase database tables are missing. Run the supplied supabase.sql once in the correct project.");
      } else {
        reply(503, "Backend storage is temporarily unavailable. Check the Vercel Function logs for the exact cause.");
      }
    } else end();
  } finally {
    if (unlock) await unlock().catch(() => {});
  }
};
