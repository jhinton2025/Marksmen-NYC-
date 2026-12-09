// MARKSMEN NYC — Account (admin) API: login, stats, orders, subscribers, email campaigns
const crypto = require("crypto");
const express = require("express");
const rateLimit = require("express-rate-limit");
const nodemailer = require("nodemailer");
const { ObjectId } = require("mongodb");

module.exports = function mountAdmin(app, ctx) {
  const {
    ADMIN_PASSWORD = "", ADMIN_SECRET = "", ADMIN_KEY = "",
    SMTP_HOST = "smtp.hostinger.com", SMTP_PORT = "465", SMTP_USER = "", SMTP_PASS = "",
    MAIL_FROM = "", BUSINESS_ADDRESS = "", EMAIL_DAILY_LIMIT = "900", EMAIL_DELAY_MS = "2000",
    SITE_URL, PUBLIC_API_URL
  } = ctx.env;
  const db = () => ctx.db();
  const col = (n) => db().collection(n);
  const SECRET = ADMIN_SECRET || ADMIN_KEY || crypto.randomBytes(32).toString("hex"); // random = tokens reset on restart
  if (!ADMIN_PASSWORD) console.warn("⚠️  ADMIN_PASSWORD is not set. The Account page can't be used until you add it.");

  // ---------- auth ----------
  const sign = (s) => crypto.createHmac("sha256", SECRET).update(s).digest("base64url");
  const makeToken = (hours = 12) => { const exp = String(Date.now() + hours * 3600e3); return `${Buffer.from(exp).toString("base64url")}.${sign(exp)}`; };
  function validToken(t) {
    const [p, sig] = String(t || "").split(".");
    if (!p || !sig) return false;
    const exp = Buffer.from(p, "base64url").toString();
    const good = sign(exp);
    return good.length === sig.length && crypto.timingSafeEqual(Buffer.from(good), Buffer.from(sig)) && Number(exp) > Date.now();
  }
  function requireAuth(req, res, next) {
    const bearer = (req.get("authorization") || "").replace(/^Bearer\s+/i, "");
    if (validToken(bearer) || (ADMIN_KEY && req.get("x-admin-key") === ADMIN_KEY)) return next();
    res.status(401).json({ error: "Please sign in again." });
  }
  ctx.requireAuth = requireAuth;

  const loginLimiter = rateLimit({ windowMs: 15 * 60 * 1000, max: 10, standardHeaders: true, legacyHeaders: false, message: { error: "Too many attempts. Try again in 15 minutes." } });
  app.post("/api/admin/login", loginLimiter, express.json({ limit: "5kb" }), (req, res) => {
    const pw = String(req.body?.password || "");
    if (!ADMIN_PASSWORD) return res.status(503).json({ error: "ADMIN_PASSWORD isn't set on the server yet." });
    const a = crypto.createHash("sha256").update(pw).digest(), b = crypto.createHash("sha256").update(ADMIN_PASSWORD).digest();
    if (!crypto.timingSafeEqual(a, b)) return res.status(401).json({ error: "Wrong password." });
    res.json({ token: makeToken(12), expiresInHours: 12 });
  });

  const A = express.Router();
  A.use(requireAuth, express.json({ limit: "200kb" }));

  // ---------- overview ----------
  A.get("/stats", async (_req, res) => {
    const since30 = new Date(Date.now() - 30 * 864e5), since7 = new Date(Date.now() - 7 * 864e5);
    const [rev] = await col("orders").aggregate([{ $group: { _id: null, total: { $sum: "$amountTotal" }, count: { $sum: 1 } } }]).toArray();
    const [rev30] = await col("orders").aggregate([{ $match: { createdAt: { $gte: since30 } } }, { $group: { _id: null, total: { $sum: "$amountTotal" }, count: { $sum: 1 } } }]).toArray();
    const [toShip, subs, subs7, designs, recent] = await Promise.all([
      col("orders").countDocuments({ status: { $in: ["paid", "processing"] } }),
      col("subscribers").countDocuments({ unsubscribed: { $ne: true } }),
      col("subscribers").countDocuments({ unsubscribed: { $ne: true }, createdAt: { $gte: since7 } }),
      col("designs").countDocuments({}),
      col("orders").find().sort({ createdAt: -1 }).limit(5).toArray()
    ]);
    res.json({
      revenue: rev?.total || 0, orders: rev?.count || 0,
      revenue30: rev30?.total || 0, orders30: rev30?.count || 0,
      toShip, subscribers: subs, newSubscribers7: subs7, designs, recentOrders: recent,
      emailToday: await sentToday(), emailDailyLimit: dailyLimit()
    });
  });

  // ---------- orders ----------
  const STATUSES = ["paid", "processing", "shipped", "delivered", "cancelled", "refunded"];
  A.get("/orders", async (req, res) => {
    const q = {};
    if (STATUSES.includes(req.query.status)) q.status = req.query.status;
    if (req.query.q) {
      const rx = new RegExp(escapeRx(String(req.query.q).slice(0, 80)), "i");
      q.$or = [{ email: rx }, { name: rx }, { sessionId: rx }, { "items.designId": rx }];
    }
    const limit = Math.min(200, parseInt(req.query.limit, 10) || 50), skip = Math.max(0, parseInt(req.query.skip, 10) || 0);
    const [items, total] = await Promise.all([col("orders").find(q).sort({ createdAt: -1 }).skip(skip).limit(limit).toArray(), col("orders").countDocuments(q)]);
    res.json({ items, total });
  });

  A.patch("/orders/:sessionId", async (req, res) => {
    const { status, carrier, trackingNumber, note, notify } = req.body || {};
    const set = { updatedAt: new Date() };
    if (status !== undefined) { if (!STATUSES.includes(status)) return res.status(400).json({ error: "Unknown status." }); set.status = status; if (status === "shipped") set.shippedAt = new Date(); }
    if (carrier !== undefined) set.carrier = String(carrier).slice(0, 40);
    if (trackingNumber !== undefined) set.trackingNumber = String(trackingNumber).slice(0, 80);
    if (note !== undefined) set.note = String(note).slice(0, 1000);
    const r = await col("orders").findOneAndUpdate({ sessionId: req.params.sessionId }, { $set: set }, { returnDocument: "after" });
    const order = r?.value !== undefined ? r.value : r; // driver v6 returns the doc
    if (!order) return res.status(404).json({ error: "Order not found." });
    let emailed = false, emailError = null;
    if (notify && order.email && set.status === "shipped") {
      try { await sendMail({ to: order.email, subject: "Your MARKSMEN NYC order is on the way", html: shippedEmail(order), text: shippedText(order) }); emailed = true; await bumpToday(1); }
      catch (e) { emailError = e.message; }
    }
    res.json({ order, emailed, emailError });
  });

  A.get("/designs/:id", async (req, res) => {
    const d = /^[a-f0-9]{16}$/.test(req.params.id) && await col("designs").findOne({ _id: req.params.id });
    if (!d) return res.status(404).json({ error: "Design not found." });
    d.previews = Object.fromEntries(["front", "back", "left", "right"].map(v => [v, `${PUBLIC_API_URL}/api/designs/${d._id}/${v}.jpg`]));
    res.json(d);
  });

  // ---------- subscribers ----------
  A.get("/subscribers", async (req, res) => {
    const q = {};
    if (req.query.filter === "active") q.unsubscribed = { $ne: true };
    if (req.query.filter === "unsubscribed") q.unsubscribed = true;
    if (req.query.q) q.email = new RegExp(escapeRx(String(req.query.q).slice(0, 80)), "i");
    const limit = Math.min(500, parseInt(req.query.limit, 10) || 100), skip = Math.max(0, parseInt(req.query.skip, 10) || 0);
    const [items, total] = await Promise.all([col("subscribers").find(q).sort({ createdAt: -1 }).skip(skip).limit(limit).toArray(), col("subscribers").countDocuments(q)]);
    res.json({ items, total });
  });
  A.get("/subscribers.csv", async (_req, res) => {
    const rows = await col("subscribers").find().sort({ createdAt: -1 }).toArray();
    const csv = ["email,source,status,signed_up"].concat(rows.map(r => [r.email, r.source || "", r.unsubscribed ? "unsubscribed" : "active", r.createdAt ? new Date(r.createdAt).toISOString() : ""].map(csvCell).join(","))).join("\n");
    res.set("Content-Disposition", `attachment; filename="marksmen-nyc-subscribers.csv"`).type("text/csv").send(csv);
  });
  A.post("/subscribers", async (req, res) => {
    const email = String(req.body?.email || "").trim().toLowerCase();
    if (!isEmail(email)) return res.status(400).json({ error: "Enter a valid email." });
    await col("subscribers").updateOne({ email }, { $setOnInsert: { email, source: "manual", createdAt: new Date() }, $set: { unsubscribed: false } }, { upsert: true });
    res.json({ ok: true });
  });
  A.delete("/subscribers/:email", async (req, res) => {
    await col("subscribers").deleteOne({ email: String(req.params.email).toLowerCase() });
    res.json({ ok: true });
  });

  // ---------- campaigns ----------
  const cleanCampaign = (b = {}) => ({
    name: String(b.name || b.subject || "Untitled campaign").slice(0, 120),
    subject: String(b.subject || "").slice(0, 150),
    preheader: String(b.preheader || "").slice(0, 200),
    headline: String(b.headline || "").slice(0, 150),
    body: String(b.body || "").slice(0, 8000),
    imageUrl: /^https:\/\//.test(b.imageUrl || "") ? String(b.imageUrl).slice(0, 500) : "",
    buttonText: String(b.buttonText || "").slice(0, 40),
    buttonUrl: /^https?:\/\//.test(b.buttonUrl || "") ? String(b.buttonUrl).slice(0, 500) : ""
  });

  A.get("/campaigns", async (_req, res) => {
    const items = await col("campaigns").find().sort({ updatedAt: -1 }).limit(100).toArray();
    res.json({ items, emailToday: await sentToday(), emailDailyLimit: dailyLimit(), smtpReady: smtpReady() });
  });
  A.post("/campaigns", async (req, res) => {
    const c = cleanCampaign(req.body);
    const now = new Date();
    if (req.body?._id) {
      const _id = toId(req.body._id); if (!_id) return res.status(400).json({ error: "Bad campaign id." });
      const cur = await col("campaigns").findOne({ _id });
      if (!cur) return res.status(404).json({ error: "Campaign not found." });
      if (cur.status !== "draft") return res.status(400).json({ error: "This campaign was already sent. Duplicate it to make changes." });
      await col("campaigns").updateOne({ _id }, { $set: { ...c, updatedAt: now } });
      return res.json(await col("campaigns").findOne({ _id }));
    }
    const doc = { ...c, status: "draft", createdAt: now, updatedAt: now, stats: { total: 0, sent: 0, failed: 0 } };
    const r = await col("campaigns").insertOne(doc);
    res.json({ ...doc, _id: r.insertedId });
  });
  A.delete("/campaigns/:id", async (req, res) => {
    const _id = toId(req.params.id);
    const c = _id && await col("campaigns").findOne({ _id });
    if (!c) return res.status(404).json({ error: "Campaign not found." });
    if (c.status === "sending") return res.status(400).json({ error: "Pause it before deleting." });
    await Promise.all([col("campaigns").deleteOne({ _id }), col("campaign_sends").deleteMany({ campaignId: _id })]);
    res.json({ ok: true });
  });
  A.post("/campaigns/preview", (req, res) => {
    res.type("html").send(campaignEmail(cleanCampaign(req.body), "#unsubscribe"));
  });
  A.post("/campaigns/:id/test", async (req, res) => {
    const _id = toId(req.params.id), c = _id && await col("campaigns").findOne({ _id });
    if (!c) return res.status(404).json({ error: "Save the campaign first." });
    const to = String(req.body?.to || "").trim().toLowerCase();
    if (!isEmail(to)) return res.status(400).json({ error: "Enter a valid test email." });
    if (!smtpReady()) return res.status(400).json({ error: "Email isn't set up yet. Add SMTP_USER and SMTP_PASS on Render." });
    try {
      await sendMail({ to, subject: `[TEST] ${c.subject}`, html: campaignEmail(c, unsubUrl(to)), text: campaignText(c, unsubUrl(to)), unsub: unsubUrl(to) });
      await bumpToday(1);
      res.json({ ok: true });
    } catch (e) { res.status(500).json({ error: `Send failed: ${e.message}` }); }
  });

  // start (or resume) sending to every active subscriber
  A.post("/campaigns/:id/send", async (req, res) => {
    const _id = toId(req.params.id), c = _id && await col("campaigns").findOne({ _id });
    if (!c) return res.status(404).json({ error: "Campaign not found." });
    if (!c.subject || (!c.body && !c.headline)) return res.status(400).json({ error: "Add a subject and a message first." });
    if (!smtpReady()) return res.status(400).json({ error: "Email isn't set up yet. Add SMTP_USER and SMTP_PASS on Render." });
    if (c.status === "sent") return res.status(400).json({ error: "This campaign was already sent." });
    if (c.status === "draft") {
      // snapshot the audience so people who join mid-send aren't double-counted
      const subs = await col("subscribers").find({ unsubscribed: { $ne: true } }, { projection: { email: 1 } }).toArray();
      if (!subs.length) return res.status(400).json({ error: "No active subscribers yet." });
      await col("campaign_sends").insertMany(subs.map(s => ({ campaignId: _id, email: s.email, status: "pending" })), { ordered: false }).catch(() => {});
      await col("campaigns").updateOne({ _id }, { $set: { status: "sending", startedAt: new Date(), "stats.total": subs.length } });
    } else {
      await col("campaigns").updateOne({ _id }, { $set: { status: "sending" }, $unset: { pausedReason: "" } });
    }
    runCampaign(_id); // background
    res.json({ ok: true });
  });
  A.post("/campaigns/:id/pause", async (req, res) => {
    const _id = toId(req.params.id);
    await col("campaigns").updateOne({ _id, status: "sending" }, { $set: { status: "paused", pausedReason: "Paused by you" } });
    res.json({ ok: true });
  });
  A.post("/campaigns/:id/duplicate", async (req, res) => {
    const _id = toId(req.params.id), c = _id && await col("campaigns").findOne({ _id });
    if (!c) return res.status(404).json({ error: "Campaign not found." });
    const now = new Date();
    const doc = { ...cleanCampaign(c), name: `${c.name} (copy)`, status: "draft", createdAt: now, updatedAt: now, stats: { total: 0, sent: 0, failed: 0 } };
    const r = await col("campaigns").insertOne(doc);
    res.json({ ...doc, _id: r.insertedId });
  });

  app.use("/api/admin", A);

  // ---------- sending engine ----------
  const running = new Set();
  async function runCampaign(_id) {
    const key = String(_id);
    if (running.has(key)) return;
    running.add(key);
    try {
      while (true) {
        const c = await col("campaigns").findOne({ _id });
        if (!c || c.status !== "sending") break;
        if (await sentToday() >= dailyLimit()) {
          await col("campaigns").updateOne({ _id }, { $set: { status: "paused", pausedReason: `Daily email limit (${dailyLimit()}) reached. Press Resume tomorrow.` } });
          break;
        }
        const next = await col("campaign_sends").findOneAndUpdate({ campaignId: _id, status: "pending" }, { $set: { status: "sending" } });
        const job = next?.value !== undefined ? next.value : next;
        if (!job) {
          await col("campaigns").updateOne({ _id }, { $set: { status: "sent", finishedAt: new Date() } });
          break;
        }
        const sub = await col("subscribers").findOne({ email: job.email });
        if (!sub || sub.unsubscribed) {
          await col("campaign_sends").updateOne({ _id: job._id }, { $set: { status: "skipped" } });
          continue;
        }
        try {
          const u = unsubUrl(job.email);
          await sendMail({ to: job.email, subject: c.subject, html: campaignEmail(c, u), text: campaignText(c, u), unsub: u });
          await col("campaign_sends").updateOne({ _id: job._id }, { $set: { status: "sent", sentAt: new Date() } });
          await col("campaigns").updateOne({ _id }, { $inc: { "stats.sent": 1 } });
          await bumpToday(1);
        } catch (e) {
          const limitHit = /limit|rate|too many|421|451|452|550 5\.4\.6/i.test(e.message);
          if (limitHit) {
            await col("campaign_sends").updateOne({ _id: job._id }, { $set: { status: "pending" } });
            await col("campaigns").updateOne({ _id }, { $set: { status: "paused", pausedReason: `Email provider limit hit: ${e.message.slice(0, 120)}. Press Resume later.` } });
            break;
          }
          await col("campaign_sends").updateOne({ _id: job._id }, { $set: { status: "failed", error: e.message.slice(0, 200) } });
          await col("campaigns").updateOne({ _id }, { $inc: { "stats.failed": 1 } });
        }
        await sleep(parseInt(EMAIL_DELAY_MS, 10) || 2000);
      }
    } catch (e) {
      console.error("Campaign error:", e.message);
      await col("campaigns").updateOne({ _id }, { $set: { status: "paused", pausedReason: "Server restarted or errored. Press Resume." } }).catch(() => {});
    } finally { running.delete(key); }
  }
  // resume anything that was mid-send when the server restarted
  ctx.onReady(async () => {
    const stuck = await col("campaigns").find({ status: "sending" }).toArray();
    for (const c of stuck) {
      await col("campaign_sends").updateMany({ campaignId: c._id, status: "sending" }, { $set: { status: "pending" } });
      runCampaign(c._id);
    }
    await col("campaign_sends").createIndex({ campaignId: 1, status: 1 });
    await col("campaign_sends").createIndex({ campaignId: 1, email: 1 }, { unique: true });
  });

  // ---------- unsubscribe (public) ----------
  function unsubUrl(email) { return `${PUBLIC_API_URL}/api/unsubscribe?e=${encodeURIComponent(email)}&t=${sign("unsub:" + email)}`; }
  app.get("/api/unsubscribe", async (req, res) => {
    const email = String(req.query.e || "").toLowerCase(), t = String(req.query.t || "");
    const ok = email && t === sign("unsub:" + email);
    if (ok) await col("subscribers").updateOne({ email }, { $set: { unsubscribed: true, unsubscribedAt: new Date() } });
    res.type("html").send(`<!DOCTYPE html><meta name="viewport" content="width=device-width,initial-scale=1"><title>MARKSMEN NYC</title>
      <body style="margin:0;background:#0a0a0a;color:#f5f3ef;font-family:Arial,sans-serif;display:grid;place-items:center;min-height:100vh;text-align:center;padding:20px">
      <div><img src="${SITE_URL}/assets/marksmen-nyc-logo.png" alt="MARKSMEN NYC" style="width:220px;max-width:70vw"><h1 style="font-size:22px;margin:28px 0 10px">${ok ? "You've been unsubscribed" : "Link not valid"}</h1>
      <p style="color:#bbb;max-width:420px;margin:0 auto 24px">${ok ? "You won't get marketing emails from MARKSMEN NYC anymore. You'll still get emails about orders you place." : "This unsubscribe link is broken or expired. Reply to any of our emails and we'll remove you."}</p>
      <a href="${SITE_URL}" style="color:#fff">Back to the site</a></div></body>`);
  });
  app.post("/api/unsubscribe", express.urlencoded({ extended: false }), async (req, res) => { // one-click (RFC 8058)
    const email = String(req.query.e || "").toLowerCase(), t = String(req.query.t || "");
    if (email && t === sign("unsub:" + email)) await col("subscribers").updateOne({ email }, { $set: { unsubscribed: true, unsubscribedAt: new Date() } });
    res.sendStatus(200);
  });

  // ---------- mail helpers ----------
  let transport;
  function smtpReady() { return !!(SMTP_USER && SMTP_PASS); }
  function getTransport() {
    if (!transport) transport = nodemailer.createTransport({ host: SMTP_HOST, port: parseInt(SMTP_PORT, 10), secure: parseInt(SMTP_PORT, 10) === 465, auth: { user: SMTP_USER, pass: SMTP_PASS }, pool: true, maxConnections: 1 });
    return transport;
  }
  async function sendMail({ to, subject, html, text, unsub }) {
    const headers = unsub ? { "List-Unsubscribe": `<${unsub}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" } : {};
    return getTransport().sendMail({ from: MAIL_FROM || `MARKSMEN NYC <${SMTP_USER}>`, to, subject, html, text, headers });
  }
  ctx.sendMail = sendMail;
  const dayKey = () => new Date().toISOString().slice(0, 10);
  async function sentToday() { const d = await col("mail_stats").findOne({ _id: dayKey() }); return d?.sent || 0; }
  async function bumpToday(n) { await col("mail_stats").updateOne({ _id: dayKey() }, { $inc: { sent: n } }, { upsert: true }); }
  function dailyLimit() { return parseInt(EMAIL_DAILY_LIMIT, 10) || 900; }

  // ---------- email templates ----------
  const esc = (s) => String(s || "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const paras = (body) => esc(body).split(/\n\s*\n/).map(p => p.trim()).filter(Boolean)
    .map(p => `<p style="margin:0 0 16px;font-size:16px;line-height:1.6;color:#333">${p.replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>").replace(/\n/g, "<br>")}</p>`).join("");
  function shell(inner, { preheader = "", unsub = "" } = {}) {
    return `<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light only"><title>MARKSMEN NYC</title></head>
<body style="margin:0;padding:0;background:#f2f2f2;font-family:Arial,Helvetica,sans-serif">
<div style="display:none;max-height:0;overflow:hidden;opacity:0">${esc(preheader)}&nbsp;</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f2f2f2"><tr><td align="center" style="padding:24px 12px">
<table role="presentation" width="600" cellpadding="0" cellspacing="0" style="width:100%;max-width:600px;background:#ffffff">
<tr><td align="center" style="background:#0a0a0a;padding:28px 20px"><a href="${SITE_URL}"><img src="${SITE_URL}/assets/marksmen-nyc-logo.png" alt="MARKSMEN NYC" width="230" style="display:block;width:230px;max-width:70%;height:auto;border:0"></a></td></tr>
<tr><td style="height:4px;background:#d7261e;font-size:0;line-height:0">&nbsp;</td></tr>
${inner}
<tr><td style="background:#0a0a0a;padding:26px 28px;text-align:center;color:#9a9a9a;font-size:12px;line-height:1.6">
<div style="color:#f5f3ef;font-weight:bold;letter-spacing:3px;font-size:11px;margin-bottom:8px">REP YOUR BOROUGH. WHEREVER YOU'RE AT.</div>
MARKSMEN NYC${BUSINESS_ADDRESS ? `<br>${esc(BUSINESS_ADDRESS)}` : ""}<br>
${unsub ? `You're getting this because you signed up at our site. <a href="${unsub}" style="color:#f5f3ef">Unsubscribe</a>` : ""}
</td></tr></table></td></tr></table></body></html>`;
  }
  function campaignEmail(c, unsub) {
    const inner = `
${c.imageUrl ? `<tr><td><img src="${esc(c.imageUrl)}" alt="" width="600" style="display:block;width:100%;height:auto;border:0"></td></tr>` : ""}
<tr><td style="padding:34px 32px 18px">
${c.headline ? `<h1 style="margin:0 0 18px;font-family:Impact,'Arial Black',Arial,sans-serif;font-size:32px;line-height:1.1;text-transform:uppercase;color:#0a0a0a;letter-spacing:.5px">${esc(c.headline)}</h1>` : ""}
${paras(c.body)}
</td></tr>
${c.buttonText && c.buttonUrl ? `<tr><td align="center" style="padding:6px 32px 38px"><a href="${esc(c.buttonUrl)}" style="display:inline-block;background:#d7261e;color:#ffffff;text-decoration:none;font-weight:bold;font-size:14px;letter-spacing:2px;text-transform:uppercase;padding:16px 34px">${esc(c.buttonText)}</a></td></tr>` : `<tr><td style="height:18px"></td></tr>`}`;
    return shell(inner, { preheader: c.preheader, unsub });
  }
  function campaignText(c, unsub) {
    return [c.headline, c.body, c.buttonText && c.buttonUrl ? `${c.buttonText}: ${c.buttonUrl}` : "", "—", "MARKSMEN NYC", BUSINESS_ADDRESS, `Unsubscribe: ${unsub}`].filter(Boolean).join("\n\n");
  }
  function trackUrl(o) {
    const n = encodeURIComponent(o.trackingNumber || ""), c = (o.carrier || "").toLowerCase();
    if (!n) return "";
    if (c.includes("ups")) return `https://www.ups.com/track?tracknum=${n}`;
    if (c.includes("fedex")) return `https://www.fedex.com/fedextrack/?trknbr=${n}`;
    if (c.includes("dhl")) return `https://www.dhl.com/us-en/home/tracking.html?tracking-id=${n}`;
    return `https://tools.usps.com/go/TrackConfirmAction?tLabels=${n}`;
  }
  function shippedEmail(o) {
    const items = (o.items || []).map(i => `<tr><td style="padding:8px 0;border-bottom:1px solid #eee;font-size:14px;color:#333">${esc(i.name)} · Size ${esc(i.size)} × ${i.qty}</td></tr>`).join("");
    const t = trackUrl(o);
    const inner = `<tr><td style="padding:34px 32px 10px">
<h1 style="margin:0 0 14px;font-family:Impact,'Arial Black',Arial,sans-serif;font-size:30px;text-transform:uppercase;color:#0a0a0a">Your order is on the way</h1>
<p style="margin:0 0 18px;font-size:16px;line-height:1.6;color:#333">${o.name ? `${esc(o.name.split(" ")[0])}, your` : "Your"} MARKSMEN NYC order just shipped${o.carrier ? ` with ${esc(o.carrier)}` : ""}.</p>
${o.trackingNumber ? `<p style="margin:0 0 18px;font-size:15px;color:#333">Tracking number: <strong>${esc(o.trackingNumber)}</strong></p>` : ""}
<table role="presentation" width="100%" cellpadding="0" cellspacing="0">${items}</table></td></tr>
${t ? `<tr><td align="center" style="padding:20px 32px 38px"><a href="${t}" style="display:inline-block;background:#d7261e;color:#fff;text-decoration:none;font-weight:bold;font-size:14px;letter-spacing:2px;text-transform:uppercase;padding:16px 34px">Track your package</a></td></tr>` : `<tr><td style="height:24px"></td></tr>`}`;
    return shell(inner, { preheader: "Your order has shipped." });
  }
  function shippedText(o) {
    return `Your MARKSMEN NYC order just shipped${o.carrier ? ` with ${o.carrier}` : ""}.${o.trackingNumber ? `\nTracking: ${o.trackingNumber}\n${trackUrl(o)}` : ""}\n\n${(o.items || []).map(i => `- ${i.name} · Size ${i.size} × ${i.qty}`).join("\n")}`;
  }

  // ---------- utils ----------
  function toId(v) { try { return new ObjectId(String(v)); } catch { return null; } }
  function escapeRx(s) { return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"); }
  function isEmail(e) { return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e) && e.length <= 254; }
  function csvCell(v) { v = String(v ?? ""); return /[",\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v; }
  function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }
};
