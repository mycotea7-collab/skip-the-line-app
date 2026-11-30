# SKIP THE LINE.
**Festival Food Delivered to Your Campsite · FLAT $10 DELIVERY**

The customer QR code opens food ordering directly. Restaurants and drivers use their
own QR code or login code. You run everything from `/admin`.

A complete festival food-delivery web app: Node.js + Express + SQLite, with plain
HTML/CSS/JS pages and no build step. Black & gold "Penthouse and Shanty" look.

## Ways in (no "pick your role" page)
Everyone goes straight to their own part of the site, by QR code or a short code:

| Who | Address | How they get in | Lands on |
|---|---|---|---|
| Customers | `/` | the **customer QR code** on festival signs | ordering: restaurants → menu → checkout → share location → live map |
| Restaurants | `/r` | their own QR code (`/r?token=…`) **or** type their code (e.g. `R4M9XT`) | their dashboard (menu setup first while the menu is empty) |
| Drivers | `/d` | their own QR code (`/d?token=…`) **or** type their code (e.g. `D7K2QP`) | their map with their stops in delivery order |
| You (admin) | `/admin` | `ADMIN_PASSWORD` (not linked anywhere public) | the hub with everything |

The admin hub prints all the QR codes: the customer sign, one per restaurant and one per
driver, each showing its login code. "New link" / "New code" turns an old one off.
Wrong codes are rate-limited (10 tries per 10 minutes per phone).

### What each person sees
- **Customer:** order → checkout → share location (GPS or pin) → live map with the
  driver, their stop # and ETA.
- **Restaurant dashboard:**
  - add and edit items and prices;
  - mark single items **sold out**;
  - **"Stop taking orders"** to cap off all sales, which customers see as "Sold out for now";
  - every incoming order listed as its own ticket, **plus** a prep summary (item × total
    quantity) for each hour slot;
  - the AI menu assistant on the setup page.
- **Driver:** the **map is the main screen**. It shows your live location 🚚 and a numbered
  pin for each delivery in the order to deliver them, with a route line. Below the map:
  next stop, each order with its ETA and delivery time window, Navigate / Call, "Picked
  up batch" and "Delivered". GPS sharing starts on login.
- **Admin:** everything. Weekend setup, restaurants, orders by hour slot, the live driver
  map, drivers, the customer QR, tips, the text log and settings.

### The admin hub links to everything
- **Weekend setup:** active event, slots, window times.
- **Restaurants:** QR code + login code, print, setup page, dashboard, open window.
- **Orders by hour slot.**
- **Driver map:** live drivers and numbered stops.
- **Drivers:** QR code + login code, print, on/off shift, driver page.
- **Customer QR & entry points:** print the sign, preview ordering.
- **Tips report (70/30).**
- **Text message log.**
- **Settings:** fee, tip %, window/prep minutes, speed, and whether the Stripe, Twilio and
  OpenAI keys are set.

It refreshes every 15 s.

## Quick start (computer)
```bash
npm install
cp .env.example .env     # then set ADMIN_PASSWORD (and anything else you need)
npm start                # http://localhost:3000
npm run smoke            # end-to-end test (throwaway DB, dry-run texts)
```
You need Node 20 or newer.

## How a weekend works
1. **Admin hub → Weekend setup:** create the event (id, name, dates, map centre and
   radius) and make it active.
2. **Restaurants → "+ Add restaurant slot"**, one slot per kitchen. Restaurant names
   are **never hardcoded**: every slot starts blank and stays hidden from customers
   until it has a name and a menu. *Example line-up:* one weekend might be Disco Pizza
   and Gilligan's, but they're typed in by the restaurants, not written into the code.
3. **Print each slot's QR code** (it shows the login code too) and hand it over. Scanning
   it, or typing the code at `/r`, opens that restaurant's own pages (no password). While
   the menu is empty they land on the **setup page**, afterwards on their dashboard. There they set
   their name, logo text and pickup pin, and type their menu ("burger 12, fries 5, add
   cheese +1"). The assistant proposes items (name, description, price, category) that
   they edit and confirm before saving. With `OPENAI_API_KEY` it uses AI; without one,
   a built-in "name price" reader and a manual add-item form do the job. "New link"
   in the hub makes an old QR and code stop working.
   **Drivers:** add them under Drivers in the hub and print each one's QR card / code.
4. **Order windows:** a restaurant taps "Open 60-min order window" on its dashboard
   (or you do it from the hub, or you schedule `window_starts` in the event JSON, in
   server local time). Before its first window a restaurant shows as "not open yet"
   (or takes **pre-orders** if a `window_starts` time is scheduled).
   **Missed the window? You go in the next one.** After a restaurant's first window,
   windows roll **hour after hour** (5:00–6:00, 6:00–7:00, …). An order placed after a
   window closes (while that batch is cooking or out) is **not refused**; it joins the
   next hour slot and shows up in that slot on the dashboard. Before paying, the
   customer sees e.g. *"This order joins the 5:00–6:00 PM window, with pickup about
   6:30 PM and delivery after that."* The next slot is only created when its first
   order comes in, so quiet hours don't leave empty slots. **"Stop taking orders"**
   still blocks every new order until the restaurant taps Resume.
5. When the window closes, every order is accepted and **cooking** starts, with a
   **30-min prep timer** until drivers pick up. Orders are split across on-shift
   drivers (up to 6 stops each) and each route is planned **closest-first**.
6. The restaurant taps **"Batch ready"**, and the driver taps **"Picked up batch"**.

Event files live in `data/events/<id>.json` (`_template.json` is a blank example).

## Customer flow
Customer QR → `/` (restaurants taking orders, each with the window an order would join) → menu → checkout:
**Cart → Location → Tip & Pay → Confirm** → live status page.
- **Location (step 2, required):** a big "Use my GPS location" button (shows accuracy),
  or tap/drag a pin on the map, plus campsite/site number and an optional note. The
  order can't be placed without it, and the server re-checks it (valid lat/lng, not
  0,0, inside the event radius). A street address is optional; the ZIP check is off
  unless `ZONE_CHECK=on`.
- **Tip (optional):** No tip (default) / $2 / $5 / $10 / custom. One tip, split
  **70% driver / 30% restaurant** (`TIP_DRIVER_PERCENT`). The tip shows as its own
  line and is included in the Stripe total.
- **Which window:** the cart step and the review both say which 1-hour window the
  order joins and when pickup is (the next one if the current window has closed).
- **Texts:** opt-in checkbox, on by default.
- **Status page:** live map (you, the restaurant, your driver once picked up), stop #
  and ETA (the same numbers as the texts), and "Update my location" until pickup.

## Restaurant dashboard layout
One card per 1-hour time slot, newest first. Each card shows:
- the time range and status (Upcoming / Open / Cooking / Ready / Picked up / Delivered);
- a live countdown: "window closes in…", then the 30-min "pickup in…" timer;
- the order count, food revenue and kitchen tips;
- an aggregated **prep list** (item × total quantity);
- every order listed as its own ticket (with cancel);
- the "Close window now" and "Batch ready" buttons.

At the top is **Stop taking orders / Resume** (cap off sales). At the bottom is **Menu &
prices**: edit names, prices and categories, tick "Sold out" per item, add or delete
items, then Save.

## ETAs and text messages
- **On pickup:** the route is re-planned from the restaurant (nearest-neighbour + 2-opt;
  with `OPENAI_API_KEY` an AI review may reorder it if that's no more than 10% longer).
  Each stop's ETA = cumulative straight-line distance ÷ `DRIVER_SPEED_KMH` (15) +
  `STOP_MINUTES` (3) per earlier handoff. Each customer gets a text: "You're stop #N,
  ETA ~h:mm" plus a tracking link and "Reply STOP to opt out".
- **After each delivery:** remaining ETAs are recomputed from the driver's live GPS. A
  customer is re-texted only if their ETA moved ≥ `ETA_CHANGE_MINUTES` (3) or their
  stop # changed.
- **"Driver is close":** sent **once** per order, when the driver is within
  `CLOSE_ALERT_METERS` (400 m), or when that customer is next with ETA ≤
  `CLOSE_ALERT_MINUTES` (5).
- **Twilio:** set `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN` and `TWILIO_FROM` to send
  real texts. Without them, texts are **dry-run**: logged to the console and the
  admin text log, never sent.

## Environment variables (`.env`)
| Var | Default | Meaning |
|---|---|---|
| `PORT` | 3000 | web port |
| `BASE_URL` | http://localhost:3000 | public address used in QR codes and texts |
| `ADMIN_PASSWORD` | change-me | admin login at /admin (**change it**) |
| `DELIVERY_FEE` | 10.00 | flat fee per order |
| `TAX_RATE` | 0 | on food only, e.g. 0.0825 |
| `TIP_DRIVER_PERCENT` | 70 | driver share of the tip; the rest goes to the restaurant |
| `MAX_TIP` | 100 | custom tip cap ($) |
| `ZONE_CHECK` / `DELIVERY_ZIPS` | off / placeholders | optional ZIP check for street addresses |
| `ORDER_WINDOW_MINUTES` / `PREP_MINUTES` | 60 / 30 | batch timing |
| `MAX_STOPS_PER_DRIVER` | 6 | stops per driver per batch |
| `DRIVER_SPEED_KMH` / `STOP_MINUTES` | 15 / 3 | ETA assumptions |
| `ETA_CHANGE_MINUTES` / `CLOSE_ALERT_METERS` / `CLOSE_ALERT_MINUTES` | 3 / 400 / 5 | text rules |
| `STRIPE_SECRET_KEY` / `STRIPE_WEBHOOK_SECRET` | empty | card payments; empty = pay on delivery |
| `TWILIO_ACCOUNT_SID` / `TWILIO_AUTH_TOKEN` / `TWILIO_FROM` | empty | real texts; empty = dry-run |
| `NOTIFY_DRY_RUN` | 0 | 1 = never send texts |
| `OPENAI_API_KEY` / `OPENAI_MODEL` | empty / gpt-4o-mini | AI menu assistant + route review (optional) |
| `DB_PATH` / `EVENTS_DIR` | ./data/app.db / ./data/events | where data is stored |

Never commit `.env`. Keys only go in `.env` or your host's dashboard.

**Theme:** every colour is a CSS variable at the top of `public/css/style.css`
(`--bg #0b0b0b`, `--card #1a1a1a`, `--gold #d4af37`…). Headings use the Rye font.

## Files
```
server.js              entry point: routes, auth, 15-second batch clock
render.yaml            one-click Render deploy (with persistent disk)
.env.example           every setting, no real keys
data/events/           one JSON file per weekend (_template.json = blank)
src/config.js          settings from .env
src/db.js              SQLite tables
src/events.js          weekend line-ups (blank slots, validation)
src/tokens.js          QR tokens + short login codes (restaurants R..., drivers D...)
src/batches.js         1-hour windows (late orders -> next hour) -> cooking -> ready -> out -> done
src/dispatch.js        split a batch across drivers, plan routes
src/routing.js         closest-first route (nearest-neighbour + 2-opt, optional AI review)
src/eta.js             per-stop ETAs
src/deliveryAlerts.js  pickup / ETA-update / driver-is-close texts
src/notifications.js   Twilio sender (dry-run without keys)
src/menuAssistant.js   "burger 12, fries 5" -> menu items (AI optional)
src/pricing.js         server-side totals, 70/30 tip split
src/geo.js             distance + location validation
src/zones.js           optional ZIP check
src/orders.js          order statuses + history
src/payments.js        Stripe Checkout
src/auth.js            admin password / restaurant token
src/routes/            public, setup, restaurant, driver, admin APIs
public/                index (= customer ordering), menu, checkout, order, order-lookup,
                       r (restaurant code), d (driver code), setup, restaurant, driver,
                       admin (hub), restaurants (old link -> /), css/, js/common.js
src/routes/login.js    short-code login for /r and /d (rate-limited)
github-pages/index.html optional static landing page for GitHub Pages
scripts/smoke-test.sh  end-to-end test
```

## Going live (works from a phone)
**Why not GitHub Pages?** GitHub Pages only hosts static files. It can't run this
app's server or database, so the app goes on Render (or Railway) and GitHub just
stores the code.

### 1. Put the code on GitHub
- On github.com, tap **+ → New repository**, name it e.g. `skip-the-line`, and make it
  **Private**.
- Tap **Add file → Upload files**. Unzip the zip first, then upload everything *inside*
  the `food-delivery` folder, keeping the folders. On a phone, the GitHub app or a
  browser in desktop mode handles folder uploads best; a computer is easiest.
- Never upload `.env` or `node_modules` (the zip doesn't include them).
- From a computer you can use git instead:
  `git init && git add . && git commit -m "SKIP THE LINE" && git branch -M main &&
  git remote add origin https://github.com/YOU/skip-the-line.git && git push -u origin main`

### 2. Deploy on Render
1. Sign in at render.com with GitHub.
2. **New → Blueprint** → pick the repo. It reads `render.yaml`: web service, `npm
   install`, `npm start`, and a 1 GB **persistent disk** at `/var/data`.
3. When asked, fill in:
   - `ADMIN_PASSWORD` (pick a strong one);
   - `BASE_URL`, your Render address, e.g. `https://skip-the-line.onrender.com` (set it
     after the first deploy if you don't know it yet, then redeploy);
   - optionally the Stripe, Twilio and OpenAI keys.
4. Tap **Apply**. In a few minutes the app is live at your `.onrender.com` address.
5. Open `/admin`, log in (any username + your password), and set up the weekend. Print
   the customer QR sign and the restaurant and driver QR cards from the hub.

**Persistent disk note:** SQLite and the event files must live on the disk
(`DB_PATH=/var/data/app.db`, `EVENTS_DIR=/var/data/events`, already set in
`render.yaml`). Without a disk, every redeploy or restart wipes orders and menus.
Disks need a paid instance (Starter, about $7/month). The free plan works for a quick
demo only: it loses data and sleeps when idle.

**Railway instead:** New Project → Deploy from GitHub repo → add a **Volume** mounted at
`/data` → set `DB_PATH=/data/app.db`, `EVENTS_DIR=/data/events`, `ADMIN_PASSWORD` and
`BASE_URL` → Generate Domain.

**Stripe webhook (if you use cards):** in Stripe → Developers → Webhooks, add
`https://YOUR-APP/api/stripe/webhook` for `checkout.session.completed`, then put its
signing secret in `STRIPE_WEBHOOK_SECRET`.

### 3. Keep your GitHub Pages site (optional)
Your existing GitHub Pages repo can stay as the landing page. Replace its `index.html`
with `github-pages/index.html` from this project (edit it in the GitHub web editor),
and change `LIVE_APP_URL` to your Render address. Its "Order food now" button opens
the live app. The festival QR code can point at either the landing page or straight at
`https://YOUR-APP/` (the ordering page). The admin hub prints that QR for you.

## Assumptions to confirm
- Tax is 0 until you set your local rate.
- ZIP check is off. Delivery is by campsite + GPS/pin; the ZIP list is a placeholder.
- One restaurant per order (each order carries its own $10 fee).
- ETAs use straight-line distance at 15 km/h plus 3 min per handoff, not road routing.
- Re-texts only when the ETA moves ≥ 3 min or the stop # changes. "Close" = 400 m, or
  next stop with ≤ 5 min left. Each sent once.
- Menu add-ons ("add cheese +1") become separate items in an "Extras" category.
- Admin uses one password. Restaurants and drivers each get their own QR code and
  6-character code; anyone holding a code gets in, so treat printed cards like keys.
- The driver's delivery time window = ETA −5 to +10 minutes.
- "Stop taking orders" blocks new orders only; orders already placed still get cooked
  and delivered.
- US phone numbers (10 digits) for texts.
- Maps use free OpenStreetMap tiles and need internet on the phone.
- Scheduled window times are in the server's local time (Render uses UTC unless you
  set `TZ`, e.g. `TZ=America/New_York`).
- Late orders go in the next hour slot. After a restaurant's first window, windows keep
  rolling hourly until it taps "Stop taking orders"; empty hours are skipped (the next
  slot starts the hour the next order arrives).
- A card checkout still unpaid when its window closes moves to the next window if it
  was started within the last 30 minutes; older unpaid checkouts are cancelled as
  abandoned.
- Orders placed before a restaurant's first window are pre-orders for its next
  scheduled `window_starts` time (no schedule = "not open yet"). Opening a window by
  hand brings the pre-orders into it.
- Up to 6 stops per driver per batch. AI is optional everywhere.
