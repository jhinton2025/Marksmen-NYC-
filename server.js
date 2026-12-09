// MARKSMEN NYC — API: Stripe Checkout, custom tee designs, email opt-in
// Storage: MongoDB Atlas (designs, preview images, orders, subscribers)
require("dotenv").config();
const express = require("express");
const cors = require("cors");
const rateLimit = require("express-rate-limit");
const crypto = require("crypto");
const Stripe = require("stripe");
const { MongoClient, Binary } = require("mongodb");
const CATALOG = require("./catalog");
const mountAdmin = require("./admin");

const {
  STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET,
  MONGODB_URI, MONGODB_DB = "marksmen_nyc",
  SITE_URL = "http://localhost:5500",          // your Hostinger domain, e.g. https://marksmen.nyc
  PUBLIC_API_URL = "http://localhost:4242",     // this server's public URL (used for design preview images)
  ALLOWED_ORIGINS = "",                         // extra comma-separated origins (e.g. https://www.marksmen.nyc)
  ADMIN_KEY = "", ORDER_NOTIFY_EMAIL = "",
  KLAVIYO_PRIVATE_KEY, KLAVIYO_LIST_ID,
  FREE_SHIPPING_MIN = "15000", SHIPPING_RATE = "1199",
  STRIPE_AUTOMATIC_TAX = "false",
  PORT = 4242
} = process.env;

if (!MONGODB_URI) { console.error("❌ MONGODB_URI is not set. Add your MongoDB Atlas connection string."); process.exit(1); }
if (!STRIPE_SECRET_KEY) console.warn("⚠️  STRIPE_SECRET_KEY is not set. Checkout will fail.");
const stripe = Stripe(STRIPE_SECRET_KEY || "sk_test_missing");

const VIEWS = ["front", "back", "left", "right"];
const PRINT_INCHES = { front: 12, back: 12, left: 4, right: 4 };  // print-area width per view
const COLORS = ["black", "white", "heather", "red", "navy"];
const COLOR_NAMES = { black: "Black", white: "White", heather: "Heather Gray", red: "Red", navy: "Navy Blue" };
const LOGO_ID = /^[a-z0-9-]{1,60}$/;
const TEXT_RE = /^[A-Za-z0-9 .'&#\-]{1,20}$/;
const TEXT_FONTS = ["block", "varsity", "classic", "gothic"];
const TEXT_COLORS = ["white", "black", "red", "navy", "gold", "gray"];
const DESIGN_ID = /^[a-f0-9]{16}$/;
const byId = Object.fromEntries(CATALOG.map(p => [p.id, p]));
const CUSTOM = byId["custom-tee"];

// ---------- database ----------
const client = new MongoClient(MONGODB_URI);
let db, Designs, Previews, Orders, Subscribers;
const readyHooks = [];

async function connectDb() {
  await client.connect();
  db = client.db(MONGODB_DB);
  Designs = db.collection("designs");          // { _id: designId, color, views, unitPrice, createdAt, orders: [] }
  Previews = db.collection("design_previews"); // { designId, view, image (jpeg), createdAt }
  Orders = db.collection("orders");            // one per paid Stripe Checkout session
  Subscribers = db.collection("subscribers");  // popup + footer sign-ups
  await Promise.all([
    Previews.createIndex({ designId: 1, view: 1 }, { unique: true }),
    Orders.createIndex({ sessionId: 1 }, { unique: true }),
    Orders.createIndex({ createdAt: -1 }),
    Subscribers.createIndex({ email: 1 }, { unique: true })
  ]);
  console.log(`🍃 Connected to MongoDB (${MONGODB_DB})`);
  for (const fn of readyHooks) { try { await fn(); } catch (e) { console.error("Startup task failed:", e.message); } }
}

const app = express();
app.set("trust proxy", 1);

// ---------- CORS: only your site may call the API ----------
const origins = [SITE_URL, ...ALLOWED_ORIGINS.split(",")].map(s => s.trim().replace(/\/$/, "")).filter(Boolean);
app.use("/api", cors({ origin: (o, cb) => cb(null, !o || origins.includes(o)) }));

// ---------- Stripe webhook (needs the raw body, so it's registered before express.json) ----------
app.post("/api/webhook", express.raw({ type: "application/json" }), async (req, res) => {
  let event;
  try {
    event = stripe.webhooks.constructEvent(req.body, req.headers["stripe-signature"], STRIPE_WEBHOOK_SECRET);
  } catch (err) {
    console.error("Webhook signature failed:", err.message);
    return res.status(400).send(`Webhook Error: ${err.message}`);
  }
  if (event.type === "checkout.session.completed") {
    try {
      const session = await stripe.checkout.sessions.retrieve(event.data.object.id, { expand: ["line_items.data.price.product"] });
      const order = {
        sessionId: session.id,
        createdAt: new Date(),
        status: "paid",
        email: session.customer_details?.email,
        name: session.customer_details?.name,
        phone: session.customer_details?.phone,
        shipping: session.shipping_details || session.collected_information?.shipping_details || null,
        amountTotal: session.amount_total,
        items: session.line_items.data.map(li => ({
          name: li.description,
          qty: li.quantity,
          amount: li.amount_total,
          productId: li.price.product.metadata.product_id,
          size: li.price.product.metadata.size,
          color: li.price.product.metadata.color || null,
          designId: li.price.product.metadata.design_id || null
        }))
      };
      // upsert = safe if Stripe sends the same event twice
      const r = await Orders.updateOne({ sessionId: session.id }, { $setOnInsert: order }, { upsert: true });
      if (r.upsertedCount) {
        await Promise.all(order.items.filter(i => i.designId).map(i =>
          Designs.updateOne({ _id: i.designId }, { $push: { orders: { sessionId: session.id, size: i.size, qty: i.qty, at: order.createdAt } } })
        ));
        console.log(`✅ Order ${session.id}: ${order.items.length} line(s), $${order.amountTotal / 100}`);
        if (ORDER_NOTIFY_EMAIL && adminCtx.sendMail) {
          adminCtx.sendMail({
            to: ORDER_NOTIFY_EMAIL,
            subject: `New order: $${(order.amountTotal / 100).toFixed(2)} from ${order.name || order.email}`,
            text: `${order.name || ""} <${order.email}>\n\n${order.items.map(i => `- ${i.name} · Size ${i.size} × ${i.qty}${i.designId ? ` (design ${i.designId})` : ""}`).join("\n")}\n\nOpen your Account page to fulfill it.`
          }).catch(e => console.error("Order alert email failed:", e.message));
        }
      }
    } catch (e) {
      console.error("Order save failed:", e);
      return res.status(500).json({ error: "save failed" }); // Stripe will retry
    }
  }
  res.json({ received: true });
});

// Account page API (has its own login + limits), mounted before the public rate limiter
const adminCtx = { env: { ...process.env, SITE_URL, PUBLIC_API_URL }, db: () => db, onReady: (fn) => readyHooks.push(fn) };
mountAdmin(app, adminCtx);

const limiter = rateLimit({ windowMs: 15 * 60 * 1000, max: 100, standardHeaders: true, legacyHeaders: false });
app.use("/api", limiter);

app.get("/api/health", async (_req, res) => {
  try { await db.command({ ping: 1 }); res.json({ ok: true, db: "up" }); }
  catch { res.status(503).json({ ok: false, db: "down" }); }
});

// ---------- Custom tee designs ----------
// Base price includes the first print spot. Each extra spot with a logo adds its spot fee;
// each custom text line adds the text fee (first one free on a text-only shirt). Mirrors designer.js.
function designPrice(views) {
  const P = CUSTOM.pricing;
  const all = VIEWS.flatMap(v => views[v] || []);
  const texts = all.filter(l => l.type === "text").length;
  const hasLogo = all.some(l => l.type !== "text");
  const fees = VIEWS.filter(v => (views[v] || []).some(l => l.type !== "text")).map(v => P.spot[v]).sort((a, b) => b - a).slice(1);
  const paidTexts = hasLogo ? texts : Math.max(0, texts - 1);
  return CUSTOM.price + fees.reduce((n, f) => n + f, 0) + paidTexts * P.text;
}

app.post("/api/designs", express.json({ limit: "8mb" }), async (req, res) => {
  try {
    const { color, views, previews } = req.body || {};
    if (!COLORS.includes(color)) return res.status(400).json({ error: "Pick a shirt color." });
    if (!views || typeof views !== "object") return res.status(400).json({ error: "Design is empty." });

    const clean = {};
    let total = 0;
    for (const v of VIEWS) {
      const layers = Array.isArray(views[v]) ? views[v] : [];
      if (layers.length > 10) return res.status(400).json({ error: "Max 10 logos per view." });
      clean[v] = [];
      for (const l of layers) {
        const pos = { x: clamp(l.x, 0, 100), y: clamp(l.y, 0, 100), w: clamp(l.w, 5, 100), r: clamp(l.r, -180, 180) };
        pos.widthInches = +(pos.w / 100 * PRINT_INCHES[v]).toFixed(2);
        if (l.type === "text") {
          const text = String(l.text || "").trim();
          if (!TEXT_RE.test(text)) return res.status(400).json({ error: "Text can be up to 20 letters, numbers, spaces or . ' & # -" });
          if (!TEXT_FONTS.includes(l.font) || !TEXT_COLORS.includes(l.color)) return res.status(400).json({ error: "Pick a font and color for your text." });
          clean[v].push({ type: "text", text, font: l.font, color: l.color, ...pos });
        } else {
          const logoId = String(l.logoId || "");
          if (!LOGO_ID.test(logoId)) return res.status(400).json({ error: "Unknown logo." });
          clean[v].push({ type: "logo", logoId, ...pos });
        }
      }
      total += clean[v].length;
    }
    if (!total) return res.status(400).json({ error: "Add at least one logo." });

    const id = crypto.randomBytes(8).toString("hex");
    const unitPrice = designPrice(clean);
    const now = new Date();
    await Designs.insertOne({ _id: id, color, colorName: COLOR_NAMES[color], views: clean, unitPrice, createdAt: now, orders: [] });

    const docs = [];
    for (const v of VIEWS) {
      const m = typeof previews?.[v] === "string" && previews[v].match(/^data:image\/(jpeg|png);base64,([A-Za-z0-9+/=]+)$/);
      if (!m) continue;
      const buf = Buffer.from(m[2], "base64");
      if (buf.length > 1.5 * 1024 * 1024) continue; // skip oversized previews
      docs.push({ designId: id, view: v, contentType: `image/${m[1]}`, image: new Binary(buf), createdAt: now });
    }
    if (docs.length) await Previews.insertMany(docs);
    res.json({ id, unitPrice });
  } catch (e) {
    console.error("Design save failed:", e.message);
    res.status(500).json({ error: "Couldn't save your design. Please try again." });
  }
});

// preview images (public: used as the product picture on the Stripe checkout page)
app.get("/api/designs/:id/:view.jpg", async (req, res) => {
  const { id, view } = req.params;
  if (!DESIGN_ID.test(id) || !VIEWS.includes(view)) return res.sendStatus(404);
  const doc = await Previews.findOne({ designId: id, view });
  if (!doc) return res.sendStatus(404);
  res.set("Cache-Control", "public, max-age=31536000, immutable").type(doc.contentType || "image/jpeg").send(doc.image.buffer);
});

// full design data (admin only: for printing)
app.get("/api/designs/:id", requireAdmin, async (req, res) => {
  const d = DESIGN_ID.test(req.params.id) && await Designs.findOne({ _id: req.params.id });
  if (!d) return res.sendStatus(404);
  d.previews = Object.fromEntries(VIEWS.map(v => [v, `${PUBLIC_API_URL}/api/designs/${d._id}/${v}.jpg`]));
  res.json(d);
});

// recent orders (admin only). ?limit=50
app.get("/api/orders", requireAdmin, async (req, res) => {
  const limit = Math.min(500, parseInt(req.query.limit, 10) || 50);
  res.json(await Orders.find().sort({ createdAt: -1 }).limit(limit).toArray());
});

// ---------- Checkout ----------
app.post("/api/checkout", express.json({ limit: "100kb" }), async (req, res) => {
  try {
    const items = Array.isArray(req.body?.items) ? req.body.items : [];
    if (!items.length || items.length > 50) return res.status(400).json({ error: "Your bag is empty." });

    const line_items = [];
    let subtotal = 0;
    for (const it of items) {
      const p = byId[it.id];
      const qty = parseInt(it.qty, 10);
      if (!p) return res.status(400).json({ error: "An item in your bag is no longer available." });
      if (!p.sizes.includes(it.size)) return res.status(400).json({ error: `Pick a valid size for ${p.name}.` });
      // collection pieces come in several colors; the custom tee carries its color in the saved design
      const color = p.colors ? String(it.color || "") : "";
      if (p.colors && !p.colors.includes(color)) return res.status(400).json({ error: `Pick a color for ${p.name}.` });
      if (!(qty >= 1 && qty <= 20)) return res.status(400).json({ error: "Quantity must be between 1 and 20." });

      let name = color ? `${p.name} · ${COLOR_NAMES[color]}` : p.name, unit = p.price, images = p.image ? [p.image] : [], designId = "";
      if (p.id === "custom-tee") {
        designId = String(it.designId || "");
        const d = DESIGN_ID.test(designId) && await Designs.findOne({ _id: designId });
        if (!d) return res.status(400).json({ error: "We couldn't find your custom design. Please re-add it." });
        unit = designPrice(d.views);  // never trust the browser's price
        name = `Custom Tee · ${COLOR_NAMES[d.color]}`;
        images = [`${PUBLIC_API_URL}/api/designs/${designId}/front.jpg`];
      }
      subtotal += unit * qty;
      line_items.push({
        quantity: qty,
        price_data: {
          currency: "usd",
          unit_amount: unit,
          product_data: {
            name,
            description: `${color ? COLOR_NAMES[color] + " · " : ""}Size ${it.size}${designId ? ` · Design ${designId}` : ""}`,
            images: images.filter(u => u.startsWith("https://")),
            metadata: { product_id: p.id, size: it.size, color, design_id: designId }
          }
        }
      });
    }

    const free = subtotal >= parseInt(FREE_SHIPPING_MIN, 10);
    const session = await stripe.checkout.sessions.create({
      mode: "payment",
      line_items,
      allow_promotion_codes: true,              // lets customers enter the 10% welcome code
      shipping_address_collection: { allowed_countries: ["US"] },
      phone_number_collection: { enabled: true },
      shipping_options: [{
        shipping_rate_data: {
          type: "fixed_amount",
          display_name: free ? "Free standard shipping" : "Standard shipping",
          fixed_amount: { amount: free ? 0 : parseInt(SHIPPING_RATE, 10), currency: "usd" },
          delivery_estimate: { minimum: { unit: "business_day", value: 3 }, maximum: { unit: "business_day", value: 7 } }
        }
      }],
      automatic_tax: { enabled: STRIPE_AUTOMATIC_TAX === "true" },
      success_url: `${SITE_URL}/success.html?session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${SITE_URL}/cancel.html`
    });
    res.json({ url: session.url });
  } catch (err) {
    console.error("Checkout error:", err.message);
    res.status(500).json({ error: "Checkout is unavailable right now. Please try again." });
  }
});

// ---------- Email opt-in (popup + footer) ----------
app.post("/api/subscribe", express.json({ limit: "10kb" }), async (req, res) => {
  const email = String(req.body?.email || "").trim().toLowerCase();
  const source = String(req.body?.source || "site").slice(0, 30);
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) return res.status(400).json({ error: "Enter a valid email." });

  try {
    // always keep our own copy
    const before = await Subscribers.findOne({ email }, { projection: { unsubscribed: 1, welcomedAt: 1 } });
    await Subscribers.updateOne(
      { email },
      { $setOnInsert: { email, source, createdAt: new Date() }, $set: { lastSeenAt: new Date(), unsubscribed: false } },
      { upsert: true }
    );
    // welcome email: new sign-ups only (not people already on the list), sent in the background
    if (!before?.welcomedAt && adminCtx.sendWelcome) {
      adminCtx.sendWelcome(email)
        .then(sent => sent && Subscribers.updateOne({ email }, { $set: { welcomedAt: new Date() } }))
        .catch(e => console.error("Welcome email failed:", e.message));
    }
    if (KLAVIYO_PRIVATE_KEY && KLAVIYO_LIST_ID) {
      const r = await fetch("https://a.klaviyo.com/api/profile-subscription-bulk-create-jobs/", {
        method: "POST",
        headers: { Authorization: `Klaviyo-API-Key ${KLAVIYO_PRIVATE_KEY}`, revision: "2024-10-15", "Content-Type": "application/json", accept: "application/json" },
        body: JSON.stringify({ data: {
          type: "profile-subscription-bulk-create-job",
          attributes: { custom_source: `MARKSMEN NYC ${source}`, profiles: { data: [{ type: "profile", attributes: { email, subscriptions: { email: { marketing: { consent: "SUBSCRIBED" } } } } }] } },
          relationships: { list: { data: { type: "list", id: KLAVIYO_LIST_ID } } }
        } })
      });
      if (!r.ok) console.error(`Klaviyo ${r.status}: ${await r.text()}`); // still saved in MongoDB
    }
    res.json({ ok: true });
  } catch (e) {
    console.error("Subscribe failed:", e.message);
    res.status(500).json({ error: "Couldn't sign you up right now." });
  }
});

// ---------- helpers ----------
function clamp(n, lo, hi) { n = Number(n); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : lo; }
function requireAdmin(req, res, next) { return adminCtx.requireAuth(req, res, next); }

// ---------- start ----------
connectDb()
  .then(() => app.listen(PORT, () => console.log(`MARKSMEN NYC API on :${PORT}  (site: ${SITE_URL})`)))
  .catch(err => { console.error("❌ MongoDB connection failed:", err.message); process.exit(1); });

process.on("SIGTERM", async () => { await client.close(); process.exit(0); });
