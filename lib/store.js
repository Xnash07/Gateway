// Supabase storage through its REST API (no npm packages). The server keeps data in memory and writes changed rows.
const TABLES = { used: ["clb_used", "key", "desc"], merchants: ["clb_merchants", "id", "asc"], sessions: ["clb_sessions", "hash", "asc"], orders: ["clb_orders", "id", "desc"], links: ["clb_links", "id", "desc"] };

function createStore(url, secret) {
  const headers = { apikey: secret, "content-type": "application/json" };
  if (secret.startsWith("eyJ")) headers.authorization = "Bearer " + secret; // legacy service_role key
  const saved = {};
  let db, timer, running = null, dirty = false;

  async function call(path, init = {}) {
    const r = await fetch(url.replace(/\/+$/, "") + "/rest/v1/" + path, { ...init, headers: { ...headers, ...init.headers }, signal: AbortSignal.timeout(15000) });
    if (!r.ok) throw new Error(`Supabase ${r.status}: ${await r.text()}`);
    return r;
  }
  async function load(target) {
    db = target;
    for (const [name, [table, , dir]] of Object.entries(TABLES)) {
      const rows = [];
      for (;;) {
        const page = await (await call(`${table}?select=id,data&order=seq.${dir}&limit=1000&offset=${rows.length}`)).json();
        if (!page.length) break;
        rows.push(...page);
      }
      db[name] = rows.map((r) => r.data);
      saved[name] = new Map(rows.map((r) => [r.id, JSON.stringify(r.data)]));
    }
  }
  async function write() {
    for (const [name, [table, key, dir]] of Object.entries(TABLES)) {
      const now = new Map(db[name].map((x) => [String(x[key]), JSON.stringify(x)]));
      const changed = [...now].filter(([id, json]) => saved[name].get(id) !== json);
      if (dir === "desc") changed.reverse(); // newest gets the highest seq
      for (let i = 0; i < changed.length; i += 200) {
        const body = "[" + changed.slice(i, i + 200).map(([id, json]) => `{"id":${JSON.stringify(id)},"data":${json}}`).join(",") + "]";
        await call(table + "?on_conflict=id", { method: "POST", body, headers: { prefer: "resolution=merge-duplicates,return=minimal" } });
      }
      const gone = [...saved[name].keys()].filter((id) => !now.has(id));
      for (let i = 0; i < gone.length; i += 50) {
        const list = gone.slice(i, i + 50).map((id) => '"' + id.replace(/["\\]/g, "\\$&") + '"').join(",");
        await call(`${table}?id=in.${encodeURIComponent("(" + list + ")")}`, { method: "DELETE" });
      }
      saved[name] = now;
    }
  }
  function flush() {
    clearTimeout(timer); timer = null;
    if (running) { dirty = true; return running; }
    running = (async () => { do { dirty = false; await write(); } while (dirty); })()
      .catch((e) => { console.error(e.message); save(5000); })
      .finally(() => (running = null));
    return running;
  }
  function save(delay = 200) { if (!timer) timer = setTimeout(flush, delay); }
  // One request at a time across all serverless instances.
  async function lock() {
    const owner = crypto.randomUUID();
    for (let i = 0; i < 100; i++) {
      const r = await call(`clb_lock?id=eq.1&until=lt.${new Date().toISOString()}`, { method: "PATCH", headers: { prefer: "return=representation" }, body: JSON.stringify({ owner, until: new Date(Date.now() + 65000).toISOString() }) });
      if ((await r.json()).length) return () => call(`clb_lock?id=eq.1&owner=eq.${owner}`, { method: "PATCH", body: JSON.stringify({ until: new Date(0).toISOString() }) });
      await new Promise((ok) => setTimeout(ok, 150 + Math.random() * 200));
    }
    throw new Error("Server busy");
  }
  const commit = async () => { clearTimeout(timer); timer = null; await write(); clearTimeout(timer); timer = null; };
  return { load, save: process.env.VERCEL ? () => {} : save, flush, commit, lock };
}
module.exports = { createStore };
