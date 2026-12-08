// MARKSMEN NYC — API: Stripe Checkout, custom tee designs, email opt-in
require("dotenv").config();
const express = require("express");
const cors = require("cors");
const rateLimit = require("express-rate-limit");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const Stripe = require("stripe");
const CATALOG = require("./catalog");

const {
  STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET,
  SITE_URL = "http://localhost:5500",          // your Hostinger domain, e.g. https://marksmennyc.com
  PUBLIC_API_URL = "http://localhost:4242",     // this server's public URL (used for design preview images)
  ALLOWED_ORIGINS = "",                         // extra comma-separated origins (e.g. https://www.marksmennyc.com)
  DATA_DIR = path.join(__dirname, "data"),      // on Render, point this at a persistent disk
  ADMIN_KEY = "",
  KLAVIYO_PRIVATE_KEY, KLAVIYO_LIST_ID,
  FREE_SHIPPING_MIN = "15000", SHIPPING_RATE = "800",
  STRIPE_AUTOMATIC_TAX = "false",
  PORT = 4242
} = process.env;

if (!STRIPE_SECRET_KEY) console.warn("⚠️  STRIPE_SECRET_KEY is not set. Checkout will fail.");
const stripe = Stripe(STRIPE_SECRET_KEY || "sk_test_missing");

const DESIGN_DIR = path.join(DATA_DIR, "designs");
fs.mkdirSync(DESIGN_DIR, { recursive: true });
const VIEWS = ["front", "back", "left", "right"];
const PRINT_INCHES = { front: 12, back: 12, left: 4, right: 4 };  // print-area width per view
const COLORS = ["black", "white", "heather", "red", "navy"];
const COLOR_NAMES = { black: "Black", white: "White", heather: "Heather Gray", red: "Red", navy: "Navy Blue" };
const LOGO_ID = /^[a-z0-9-]{1,60}$/;
const byId = Object.fromEntries(CATALOG.map(p => [p.id, p]));
const CUSTOM = byId["custom-tee"];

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
        createdAt: new Date().toISOString(),
        email: session.customer_details?.email,
        name: session.customer_details?.name,
        shipping: session.shipping_details || session.collected_information?.shipping_details || null,
        amountTotal: session.amount_total,
        items: session.line_items.data.map(li => ({
          name: li.description,
          qty: li.quantity,
          amount: li.amount_total,
          productId: li.price.product.metadata.product_id,
          size: li.price.product.metadata.size,
          designId: li.price.product.metadata.design_id || null
        }))
      };
      appendJson(path.join(DATA_DIR, "orders.json"), order);
      // mark custom designs as ordered so you know which ones to print
      order.items.filter(i => i.designId).forEach(i => {
        const f = path.join(DESIGN_DIR, i.designId, "design.json");
        if (fs.existsSync(f)) {
          const d = JSON.parse(fs.readFileSync(f, "utf8"));
          d.orders = [...(d.orders || []), { sessionId: session.id, size: i.size, qty: i.qty }];
          fs.writeFileSync(f, JSON.stringify(d, null, 2));
        }
      });
      console.log(`✅ Order ${session.id}: ${order.items.length} line(s), ${order.amountTotal / 100} USD`);
    } catch (e) { console.error("Order save failed:", e); }
  }
  res.json({ received: true });
});

const limiter = rateLimit({ windowMs: 15 * 60 * 1000, max: 100, standardHeaders: true, legacyHeaders: false });
app.use("/api", limiter);

app.get("/api/health", (_req, res) => res.json({ ok: true }));

// ---------- Custom tee designs ----------
function designPrice(views) {
  const printed = VIEWS.filter(v => views[v]?.length).length;
  return CUSTOM.price + Math.max(0, printed - 1) * CUSTOM.extraViewPrice;
}

app.post("/api/designs", express.json({ limit: "8mb" }), (req, res) => {
  const { color, views, previews } = req.body || {};
  if (!COLORS.includes(color)) return res.status(400).json({ error: "Pick a shirt color." });
  if (!views || typeof views !== "object") return res.status(400).json({ error: "Design is empty." });

  const clean = {};
  let total = 0;
  for (const v of VIEWS) {
    const layers = Array.isArray(views[v]) ? views[v] : [];
    if (layers.length > 10) return res.status(400).json({ error: "Max 10 logos per view." });
    clean[v] = layers.map(l => ({
      logoId: String(l.logoId), x: clamp(l.x, 0, 100), y: clamp(l.y, 0, 100), w: clamp(l.w, 5, 100), r: clamp(l.r, -180, 180)
    })).map(l => ({ ...l, widthInches: +(l.w / 100 * PRINT_INCHES[v]).toFixed(2) }));
    if (clean[v].some(l => !LOGO_ID.test(l.logoId))) return res.status(400).json({ error: "Unknown logo." });
    total += clean[v].length;
  }
  if (!total) return res.status(400).json({ error: "Add at least one logo." });

  const id = crypto.randomBytes(8).toString("hex");
  const dir = path.join(DESIGN_DIR, id);
  fs.mkdirSync(dir, { recursive: true });
  for (const v of VIEWS) {
    const m = typeof previews?.[v] === "string" && previews[v].match(/^data:image\/(jpeg|png);base64,([A-Za-z0-9+/=]+)$/);
    if (m) fs.writeFileSync(path.join(dir, `${v}.jpg`), Buffer.from(m[2], "base64"));
  }
  const unitPrice = designPrice(clean);
  fs.writeFileSync(path.join(dir, "design.json"), JSON.stringify({ id, color, views: clean, unitPrice, createdAt: new Date().toISOString() }, null, 2));
  res.json({ id, unitPrice });
});

// preview images (public: used as the product picture on the Stripe checkout page)
app.get("/api/designs/:id/:view.jpg", (req, res) => {
  const { id, view } = req.params;
  if (!/^[a-f0-9]{16}$/.test(id) || !VIEWS.includes(view)) return res.sendStatus(404);
  const f = path.join(DESIGN_DIR, id, `${view}.jpg`);
  fs.existsSync(f) ? res.type("jpg").sendFile(f) : res.sendStatus(404);
});

// full design data (admin only: for printing)
app.get("/api/designs/:id", requireAdmin, (req, res) => {
  const f = path.join(DESIGN_DIR, String(req.params.id).replace(/[^a-f0-9]/g, ""), "design.json");
  fs.existsSync(f) ? res.sendFile(f) : res.sendStatus(404);
});
app.get("/api/orders", requireAdmin, (_req, res) => res.json(readJson(path.join(DATA_DIR, "orders.json"))));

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
      if (!(qty >= 1 && qty <= 20)) return res.status(400).json({ error: "Quantity must be between 1 and 20." });

      let name = p.name, unit = p.price, images = p.image ? [p.image] : [], designId = "";
      if (p.id === "custom-tee") {
        designId = String(it.designId || "");
        const f = path.join(DESIGN_DIR, designId.replace(/[^a-f0-9]/g, ""), "design.json");
        if (!/^[a-f0-9]{16}$/.test(designId) || !fs.existsSync(f)) return res.status(400).json({ error: "We couldn't find your custom design. Please re-add it." });
        const d = JSON.parse(fs.readFileSync(f, "utf8"));
        unit = designPrice(d.views);  // never trust the browser's price
        name = `Custom Tee · ${COLOR_NAMES[d.color]}`;
        images = PUBLIC_API_URL.startsWith("https://") ? [`${PUBLIC_API_URL}/api/designs/${designId}/front.jpg`] : [];
      }
      subtotal += unit * qty;
      line_items.push({
        quantity: qty,
        price_data: {
          currency: "usd",
          unit_amount: unit,
          product_data: {
            name,
            description: `Size ${it.size}${designId ? ` · Design ${designId}` : ""}`,
            images: images.filter(u => u.startsWith("https://")),
            metadata: { product_id: p.id, size: it.size, design_id: designId }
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
      if (!r.ok) throw new Error(`Klaviyo ${r.status}: ${await r.text()}`);
    } else {
      appendJson(path.join(DATA_DIR, "subscribers.json"), { email, source, at: new Date().toISOString() });
    }
    res.json({ ok: true });
  } catch (e) {
    console.error("Subscribe failed:", e.message);
    res.status(500).json({ error: "Couldn't sign you up right now." });
  }
});

// ---------- helpers ----------
function clamp(n, lo, hi) { n = Number(n); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : lo; }
function readJson(f) { try { return JSON.parse(fs.readFileSync(f, "utf8")); } catch { return []; } }
function appendJson(f, row) { const all = readJson(f); all.push(row); fs.writeFileSync(f, JSON.stringify(all, null, 2)); }
function requireAdmin(req, res, next) {
  if (ADMIN_KEY && req.get("x-admin-key") === ADMIN_KEY) return next();
  res.sendStatus(401);
}

app.listen(PORT, () => console.log(`MARKSMEN NYC API on :${PORT}  (site: ${SITE_URL})`));
