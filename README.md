# MARKSMEN NYC: Website + Stripe Backend

```
site/      → upload the CONTENTS of this folder to Hostinger (public_html)
backend/   → deploy to Render (Node web service)
build/     → catalog.json (products/collections) + build.py page generator
```

## 1. Deploy the backend (Render)
1. Push `backend/` to GitHub, then create a Render **Web Service**: build `npm install`, start `npm start`.
2. Add the variables from `.env.example` (Stripe keys, `SITE_URL`, `PUBLIC_API_URL`, `ADMIN_KEY`, optional Klaviyo).
3. **Add a persistent disk** (e.g. mount `/var/data`) and set `DATA_DIR=/var/data`. Without it, custom designs and orders are erased on every redeploy.
4. Stripe Dashboard → Webhooks → add `https://YOUR-API/api/webhook`, event `checkout.session.completed`, and copy the signing secret into `STRIPE_WEBHOOK_SECRET`.
5. Create a Stripe promotion code (e.g. `PIT10`, 10% off) for the popup welcome offer. Checkout already accepts promo codes.

## 2. Upload the site (Hostinger)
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
- `GET https://YOUR-API/api/orders` (admin key): all paid orders saved by the webhook

## Local testing
```
cd backend && cp .env.example .env   # add sk_test key, SITE_URL=http://localhost:5500
npm install && npm start
cd ../site && python3 -m http.server 5500   # open http://localhost:5500
```
Test card: 4242 4242 4242 4242, any future date, any CVC.
