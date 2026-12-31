(() => {
  const [, kind, id] = location.pathname.split("/");
  let order, offset = 0, poll, clock;
  const show = (el) => ["boot", "linkCard", "payCard", "endCard"].forEach((x) => ($("#" + x).hidden = x !== el));
  function end(ok, title, text) {
    clearInterval(poll); clearInterval(clock); show("endCard");
    $("#endIcon").innerHTML = ok ? '<svg class="tick" viewBox="0 0 110 110"><circle cx="55" cy="55" r="47"/><path d="M32 57l16 16 31-34"/></svg>' : '<h1 class="rejected" style="background:none">!</h1>';
    $("#endTitle").textContent = title; $("#endText").textContent = text;
  }
  function burst() {
    if (calm) return;
    for (let i = 0; i < 70; i++) {
      const p = document.createElement("i"); p.className = "px";
      p.style.cssText = `left:50%;top:40%;background:hsl(${195 + Math.random() * 30} 95% ${55 + Math.random() * 20}%)`;
      document.body.append(p);
      const x = (Math.random() - .5) * innerWidth, y = (Math.random() - .6) * innerHeight;
      p.animate([{ transform: "none", opacity: 1 }, { transform: `translate3d(${x}px,${y}px,0) rotate3d(1,1,1,${Math.random() * 900}deg)`, opacity: 0 }],
        { duration: 1200 + Math.random() * 900, easing: "cubic-bezier(.1,.8,.3,1)" }).onfinish = () => p.remove();
    }
  }
  let done = false;
  function render(o) {
    order = o; offset = o.now - Date.now();
    if (o.support) { $("#help").href = "https://t.me/" + o.support; $("#help").hidden = false; }
    if (o.status === "paid") {
      if (done) return; done = true;
      end(true, "Payment successful", `₹${o.amount} · Order ${o.code}${o.utr ? " · UTR " + o.utr : ""}`); burst();
      if (o.redirectUrl) { const u = new URL(o.redirectUrl); u.searchParams.set("order_id", id); $("#back").href = u; $("#back").hidden = false; }
    } else if (o.status === "rejected") end(false, "Payment rejected", "Please contact the merchant. Order " + o.code);
    else if (o.status === "expired") {
      // keep polling: a late bank alert can still confirm the payment
      clearInterval(clock); show("endCard");
      $("#endIcon").innerHTML = ""; $("#endTitle").textContent = "Order expired";
      $("#endText").textContent = "Do not pay using this QR. If you already paid, keep this page open or send order " + o.code + " to the merchant.";
    } else {
      show("payCard");
      $("#biz").textContent = o.business; $("#amt").textContent = "₹" + o.amount; $("#code").textContent = o.code;
      $("#vpa").textContent = o.upiId;
      if ($("#qr").getAttribute("src") !== o.qr) $("#qr").src = o.qr;
      $("#appBtn").href = o.upiUri;
      $("#state").textContent = o.auto ? "Waiting for your payment" : "The merchant will confirm manually";
    }
  }
  const refresh = async () => { try { render(await api("/api/pay/" + id)); } catch {} };
  function tick() {
    const left = Math.max(0, order.expiresAt - Date.now() - offset);
    $("#timer").textContent = String(Math.floor(left / 60000)).padStart(2, "0") + ":" + String(Math.floor(left / 1000) % 60).padStart(2, "0");
    if (!left) refresh();
  }
  (async () => {
    try {
      if (kind === "l") {
        const l = await api("/api/links/" + id);
        show("linkCard");
        $("#lBiz").textContent = l.business; $("#lTitle").textContent = l.title;
        $("#lFixed").textContent = l.amount ? "₹" + l.amount : ""; $("#lOpen").hidden = Boolean(l.amount);
        $("#lAmt").min = l.minAmount; $("#lAmt").required = !l.amount;
        return;
      }
      render(await api("/api/pay/" + id));
      if (order.status === "pending") { clock = setInterval(tick, 1000); tick(); }
      if (order.status !== "paid") poll = setInterval(refresh, 4000);
    } catch (e) { end(false, "Could not open this link", e.message); }
  })();
  $("#linkCard").onsubmit = async (e) => {
    e.preventDefault();
    try { location.href = (await api(`/api/links/${id}/orders`, "POST", { amount: Number($("#lAmt").value) })).url; }
    catch (err) { toast(err.message, true); }
  };
  $("#copyAmt").onclick = () => copy(order.amount);
  $("#utrForm").onsubmit = async (e) => {
    e.preventDefault(); $("#vBtn").disabled = true;
    try {
      const o = await api(`/api/pay/${id}/verify`, "POST", { utr: $("#utr").value });
      render(o); if (o.status !== "paid") toast("Not matched yet. Please wait a minute.");
    } catch (err) { toast(err.message, true); }
    $("#vBtn").disabled = false;
  };
})();
