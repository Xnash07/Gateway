(() => {
  let signup = false, data, staticQr = "", filled = false;
  const el = (tag, text, cls) => { const e = document.createElement(tag); if (text !== undefined) e.textContent = text; if (cls) e.className = cls; return e; };
  const btn = (text, fn, cls = "small") => { const b = el("button", text, cls); b.type = "button"; b.onclick = fn; return b; };
  const run = async (fn, ok) => { try { await fn(); if (ok) toast(ok); } catch (e) { if (e.status === 401) showAuth(); toast(e.message, true); } };
  const on = (sel, fn, ok) => ($(sel).onsubmit = (e) => { e.preventDefault(); run(fn, ok); });
  function showAuth() { $("#auth").hidden = false; $("#app").hidden = true; $("#dashTop").hidden = true; }
  function showKey(k) { $("#key").textContent = k; $("#keyBox").hidden = false; }

  function visible() {
    const q = $("#search").value.trim().toLowerCase(), f = $("#filter").value;
    return data.orders.filter((o) => (!f || o.status === f) && [o.order_code, o.payable_amount, o.utr, o.submitted_utr].join(" ").toLowerCase().includes(q));
  }
  function drawRows() {
    const list = visible();
    $("#rows").replaceChildren(...list.map((o) => {
      const tr = el("tr"), actions = el("td");
      actions.append(btn("Page link", () => copy(o.payment_url)));
      if (o.status === "pending") actions.append(" ", btn("QR link", () => copy(o.qr_url)));
      if (o.status !== "paid") actions.append(" ", btn("Approve", () => confirm(`₹${o.payable_amount} received in your account? Check your FamPay app first.`) && run(async () => { await api(`/api/me/orders/${o.id}/approve`, "POST", {}); await load(); }, "Approved")));
      if (o.status === "pending") actions.append(" ", btn("Reject", () => run(async () => { await api(`/api/me/orders/${o.id}/reject`, "POST", {}); await load(); }), "small danger"));
      const st = el("td"); st.append(el("span", o.status, "badge " + o.status));
      tr.append(el("td", o.order_code), el("td", new Date(o.created_at).toLocaleString("en-IN", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" })), el("td", "₹" + o.payable_amount), st, el("td", o.utr || o.submitted_utr || "—"), actions);
      return tr;
    }));
    if (!list.length) { const tr = el("tr"), td = el("td", data.orders.length ? "No orders match this filter." : "No orders yet. Create your first order above."); td.colSpan = 6; tr.append(td); $("#rows").append(tr); }
  }

  function drawChart() {
    const days = data.daily.slice(-Number($("#range").value));
    const peak = Math.max(1, ...days.map((d) => d.amount)), total = days.reduce((s, d) => s + d.amount, 0);
    const best = days.reduce((x, d) => (d.amount > x.amount ? d : x));
    $("#insight").textContent = total ? `Total ₹${total.toFixed(2)}. Daily average ₹${(total / days.length).toFixed(2)}. Best day ${best.date}: ₹${best.amount.toFixed(2)}.` : "No payments in this range yet.";
    $("#chart").classList.toggle("many", days.length > 7);
    $("#chart").replaceChildren(...days.map((d) => {
      const col = el("div"), bar = el("i");
      bar.style.height = (d.amount / peak * 100) + "px";
      col.title = d.date + ": ₹" + d.amount.toFixed(2);
      col.append(el("span", d.amount ? "₹" + Math.round(d.amount) : ""), bar, el("span", new Date(d.date + "T00:00:00").toLocaleDateString("en-IN", { day: "numeric", month: "short" })));
      return col;
    }));
  }
  $("#range").onchange = () => data && drawChart();

  async function load() {
    data = await api("/api/me");
    const m = data.merchant;
    $("#auth").hidden = true; $("#app").hidden = false; $("#dashTop").hidden = false;
    $("#hello").textContent = m.business;
    $("#sRev").textContent = "₹" + data.stats.revenue.toFixed(2);
    $("#sPaid").textContent = data.stats.paid; $("#sPend").textContent = data.stats.pending;
    $("#sRate").textContent = data.stats.total ? Math.round(data.stats.paid / data.stats.total * 100) + "%" : "—";
    drawChart();
    $("#periods").replaceChildren(...data.periods.map(([name, now, before, old]) => {
      const c = el("div", undefined, "card");
      c.append(el("span", name), el("b", "₹" + now.amount.toFixed(2), "num"), el("span", `${now.count} payments`), el("small", `${before}: ₹${old.amount.toFixed(2)} (${old.count})`, "muted"));
      return c;
    }));

    const todo = [!m.upiId && "Add your UPI ID in Settings", !m.gmail.hasPassword && "Connect Gmail in Auto verify"].filter(Boolean);
    if (!$("#guide").dataset.init) { $("#guide").open = todo.length > 0; $("#guide").dataset.init = 1; }
    $("#setupBox").hidden = !todo.length; $("#setupBox").textContent = "Finish setup: " + todo.join(" · ");
    $("#hint").textContent = m.keyHint; $("#whsec").textContent = m.webhookSecret;
    $("#rmQr").hidden = !m.hasStaticQr;
    $("#gState").textContent = m.gmail.lastError ? "Last error: " + m.gmail.lastError : m.gmail.hasPassword ? "Connected: " + m.gmail.user : "Not connected yet";
    if (!filled) { // don't overwrite what the merchant is typing on background refresh
      for (const k of ["business", "upiId", "supportTelegram", "minAmount", "expiryMinutes", "webhookUrl"]) $("#" + k).value = m[k];
      $("#gUser").value = m.gmail.user; $("#gDomains").value = m.gmail.domains; filled = true;
    }
    drawRows();
    $("#linkList").replaceChildren(...data.links.map((l) => {
      const c = el("div", undefined, "card"), row = el("div", undefined, "row");
      const open = el("a", "Open", "btn small"); open.href = l.url; open.target = "_blank";
      row.append(btn("Copy", () => copy(l.url)), open, btn("Delete", () => confirm("Delete this link?") && run(async () => { await api("/api/me/links/" + l.id, "DELETE", {}); await load(); }), "small danger"));
      c.append(el("h3", l.title), el("p", l.amount ? "₹" + l.amount : "Customer enters the amount", "muted"), el("code", l.url), row);
      return c;
    }));
  }

  $("#search").oninput = $("#filter").onchange = () => data && drawRows();
  $("#csv").onclick = () => {
    // Quote every cell and defuse spreadsheet formulas, since notes are free text.
    const cell = (v) => { const t = String(v ?? ""); return '"' + (/^[=+\-@]/.test(t) ? "'" + t : t).replace(/"/g, '""') + '"'; };
    const lines = [["order", "created_at", "amount", "status", "utr", "note"], ...visible().map((o) => [o.order_code, o.created_at, o.payable_amount, o.status, o.utr || o.submitted_utr, o.note])];
    const a = el("a");
    a.href = URL.createObjectURL(new Blob([lines.map((l) => l.map(cell).join(",")).join("\n")], { type: "text/csv" }));
    a.download = "colombus-orders.csv"; a.click(); URL.revokeObjectURL(a.href);
  };
  function setMode(up) {
    signup = up;
    $("#bizRow").hidden = !up; $("#aBiz").required = up; $("#meter").hidden = !up;
    $("#tabIn").setAttribute("aria-selected", !up); $("#tabUp").setAttribute("aria-selected", up);
    $(".seg").classList.toggle("up", up);
    $("#authTitle").textContent = up ? "Create your account" : "Welcome back";
    $("#authSub").textContent = up ? "Start accepting UPI payments in minutes." : "Sign in to your merchant dashboard.";
    $("#authBtn").textContent = up ? "Create account" : "Sign in";
    $("#aPass").autocomplete = up ? "new-password" : "current-password";
    $("#authErr").textContent = "";
    strength();
  }
  function strength() {
    const p = $("#aPass").value;
    const score = !p ? 0 : p.length < 8 ? 1 : 1 + [p.length >= 12, /[a-z]/.test(p) && /[A-Z]/.test(p), /\d/.test(p) && /[^A-Za-z0-9]/.test(p)].filter(Boolean).length;
    const colors = ["var(--bad)", "var(--warn)", "var(--cyan)", "var(--ok)"];
    document.querySelectorAll("#meter i").forEach((bar, i) => (bar.style.background = i < score ? colors[score - 1] : ""));
    $("#meterText").textContent = ["", "Weak", "Fair", "Good", "Strong"][score];
  }
  $("#tabIn").onclick = () => setMode(false);
  $("#tabUp").onclick = () => setMode(true);
  $("#aPass").oninput = strength;
  $("#eye").onclick = () => {
    const show = $("#aPass").type === "password";
    $("#aPass").type = show ? "text" : "password";
    $("#eye").textContent = show ? "Hide" : "Show";
    $("#eye").setAttribute("aria-label", show ? "Hide password" : "Show password");
  };
  $("#authForm").onsubmit = async (e) => {
    e.preventDefault();
    const button = $("#authBtn"), label = button.textContent;
    button.disabled = true; button.innerHTML = '<span class="ring"></span> Please wait';
    $("#authErr").textContent = "";
    try {
      const d = await api("/api/auth/" + (signup ? "signup" : "login"), "POST", { business: $("#aBiz").value, email: $("#aEmail").value, password: $("#aPass").value });
      $("#aPass").value = ""; filled = false; await load(); if (d.apiKey) showKey(d.apiKey);
    } catch (err) { $("#authErr").textContent = err.message; }
    button.disabled = false; button.textContent = label;
  };
  if (location.hash === "#signup") setMode(true);
  $("#logout").onclick = () => run(async () => { await api("/api/auth/logout", "POST", {}); location.reload(); });
  $("#copyKey").onclick = () => copy($("#key").textContent);
  $("#regen").onclick = () => confirm("Your old key will stop working. Continue?") && run(async () => { showKey((await api("/api/me/key", "POST", {})).apiKey); await load(); scrollTo(0, 0); });
  document.querySelectorAll("[data-tab]").forEach((t) => (t.onclick = () => {
    document.querySelectorAll("[data-tab]").forEach((x) => x.setAttribute("aria-selected", x === t));
    document.querySelectorAll("[data-panel]").forEach((p) => (p.hidden = p.dataset.panel !== t.dataset.tab));
  }));
  on("#quick", async () => {
    const o = await api("/api/me/orders", "POST", { amount: Number($("#qAmt").value), note: $("#qNote").value });
    $("#quick").reset(); await load(); copy(o.payment_url);
  });
  on("#linkForm", async () => {
    await api("/api/me/links", "POST", { title: $("#lTitle").value, amount: $("#lAmount").value, redirectUrl: $("#lRedirect").value });
    $("#linkForm").reset(); await load();
  }, "Link created");
  $("#staticQr").onchange = (e) => { const r = new FileReader(); r.onload = () => (staticQr = r.result); if (e.target.files[0]) r.readAsDataURL(e.target.files[0]); };
  on("#settings", async () => {
    const body = {};
    for (const k of ["business", "upiId", "supportTelegram", "minAmount", "expiryMinutes"]) body[k] = $("#" + k).value;
    if (staticQr) body.staticQr = staticQr;
    await api("/api/me/settings", "PUT", body); staticQr = ""; $("#staticQr").value = ""; filled = false; await load();
  }, "Saved");
  $("#rmQr").onclick = () => run(async () => { await api("/api/me/settings", "PUT", { clearStaticQr: true }); await load(); }, "Removed");
  on("#hook", async () => { await api("/api/me/settings", "PUT", { webhookUrl: $("#webhookUrl").value }); await load(); }, "Saved");
  on("#gmail", async () => { await api("/api/me/gmail", "PUT", { user: $("#gUser").value, password: $("#gPass").value, domains: $("#gDomains").value }); $("#gPass").value = ""; await load(); }, "Gmail saved");
  $("#gClear").onclick = () => run(async () => { await api("/api/me/gmail", "PUT", { clear: true }); filled = false; await load(); }, "Disconnected");
  $("#gTest").onclick = () => run(async () => {
    $("#gResult").textContent = "Checking your inbox…";
    let emails;
    try { ({ emails } = await api("/api/me/gmail/test", "POST", {})); } catch (e) { $("#gResult").textContent = ""; throw e; }
    const table = el("table");
    for (const m of emails) {
      const tr = el("tr");
      tr.append(el("td", m.trusted ? "trusted" : "ignored", "badge " + (m.trusted ? "paid" : "expired")), el("td", m.from), el("td", m.subject), el("td", m.amount ? "₹" + m.amount : "—"));
      table.append(tr);
    }
    $("#gResult").replaceChildren(emails.length ? table : el("p", "No mail found in the last 3 days", "muted"));
  });

  load().catch((e) => { showAuth(); if (e.status !== 401) toast(e.message, true); });
  setInterval(() => { if (!$("#app").hidden && !document.hidden) load().catch(() => {}); }, 8000);
})();
