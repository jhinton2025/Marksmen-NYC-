# MARKSMEN NYC: Website + Stripe Backend

```
site/      → upload the CONTENTS of this folder to Hostinger (public_html)
backend/   → deploy to Render (Node web service)
build/     → catalog.json (products/collections) + build.py page generator
```

## 1. Set up MongoDB Atlas (free)
1. Sign up at mongodb.com/atlas and create a **Free** cluster.
2. **Database Access** → add a database user (e.g. `marksmen-api`) with a strong password and "Read and write to any database".
3. **Network Access** → add IP `0.0.0.0/0` (Render's IPs change, so the password is what protects the database).
4. **Connect → Drivers** → copy the `mongodb+srv://...` string and put your password in place of `<password>`. That's `MONGODB_URI`.
   Collections (`designs`, `design_previews`, `orders`, `subscribers`) are created automatically on first start.

## 2. Deploy the backend (Render)
1. Push `backend/` to GitHub, then create a Render **Web Service**: build `npm install`, start `npm start`.
2. Add the variables from `.env.example` (`MONGODB_URI`, Stripe keys, `SITE_URL`, `PUBLIC_API_URL`, `ADMIN_KEY`, optional Klaviyo). No disk needed.
3. Stripe Dashboard → Webhooks → add `https://YOUR-API/api/webhook`, event `checkout.session.completed`, and copy the signing secret into `STRIPE_WEBHOOK_SECRET`.
4. Create a Stripe promotion code (e.g. `PIT10`, 10% off) for the popup welcome offer. Checkout already accepts promo codes.

## 3. Upload the site (Hostinger)
1. In `site/assets/js/config.js`, set the live `API_BASE` to your Render URL.
2. Upload everything inside `site/` to `public_html` (File Manager or FTP). Include `.htaccess`.

## Swapping placeholders
- **Home hero video:** upload `site/assets/video/hero.mp4` (muted, ~10 MB max). Until then the full-screen picture shows.
- **Banners / product photos:** replace the `picsum.photos` URLs in `build/catalog.json`, then run `python3 build/build.py`. Upload `products.js` and the HTML pages to Hostinger, and `catalog.js` to the backend.
- **Prices / products:** same as above (`price` is in cents). The backend always charges catalog prices, never what the browser sends.

## Custom tee logos
1. Upload logo files (transparent **PNG** or **SVG**) to `site/logos/`.
2. Add each to `site/logos/logos.json`: `{ "id": "my-logo", "name": "My Logo", "file": "my-logo.png" }` (id: lowercase letters, numbers and dashes).
3. The current five logos are placeholders; delete them from the JSON when yours are in.

Pricing: $40 base + $10 for each extra printed view (front, back, left sleeve, right sleeve). Change `price` and `extraViewPrice` for `custom-tee` in `build/build.py`.

## Fulfilling custom orders
Each order shows the design ID on the Stripe line item. You'll find the print files at:
- `GET https://YOUR-API/api/designs/<id>/front.jpg` (also `back`, `left`, `right`)
- `GET https://YOUR-API/api/designs/<id>` with header `x-admin-key: <ADMIN_KEY>`: logo IDs, positions, sizes, rotation and shirt color
- `GET https://YOUR-API/api/orders` (admin key): recent paid orders saved by the webhook
- Or browse everything in Atlas → **Browse Collections**

## Local testing
```
cd backend && cp .env.example .env   # add MONGODB_URI, sk_test key, SITE_URL=http://localhost:5500
npm install && npm start
cd ../site && python3 -m http.server 5500   # open http://localhost:5500
```
Test card: 4242 4242 4242 4242, any future date, any CVC.
