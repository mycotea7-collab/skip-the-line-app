# SKIP THE LINE.
**Festival food, brought to you · FLAT $10 DELIVERY**

The customer QR code opens a **simple storefront**: pick one of two restaurants, tap
items to add them to the cart, then checkout (tip → share location → pay) and a
**Track your order** page with a live map and ETA. Each restaurant has a simple menu editor (type the item, type the price, tap Add). You run everything from `/admin`.

On first start the app creates one weekend with two placeholder restaurants,
**"Restaurant 1"** and **"Restaurant 2"** (empty menus). Rename them from each
restaurant's page (or the admin hub). Until a restaurant has at least one item its card
says "Menu coming soon".

A complete festival food-delivery web app: Node.js + Express + SQLite, with plain
HTML/CSS/JS pages and no build step. Black & gold "Penthouse and Shanty" look.

## Ways in (no "pick your role" page)
Everyone goes straight to their own part of the site, by QR code or a short code:

| Who | Address | How they get in | Lands on |
|---|---|---|---|
| Customers | `/` | the **customer QR code** on festival signs | storefront: 2 restaurants → menu → cart → tip → location → pay → track |
| Restaurants | `/r` | their own QR code (`/r?token=…`) **or** type their code (e.g. `R4M9XT`) | their page, opening on the **menu editor** (Orders on the second tab) |
| Drivers | `/d` | their own QR code (`/d?token=…`) **or** type their code (e.g. `D7K2QP`) | their map with their stops in delivery order |
| You (admin) | `/admin` | a normal sign-in page (`/admin/login`) with `ADMIN_PASSWORD` - default `change-me` until you set one | the hub with everything |

The admin hub prints all the QR codes: the customer sign, one per restaurant and one per
driver, each showing its login code. "New link" / "New code" turns an old one off.
Wrong codes are rate-limited (10 tries per 10 minutes per phone).

### What each person sees
- **Customer:** pick a restaurant → tap "Add" on items → cart bar → checkout
  (Cart → Tip → Location → Pay) → **Track your order** (live map with the driver,
  stop # and ETA). Menu, checkout and tracking pages all show a big **time strip**:
  **Now** (live clock) · **Cooking starts** (window close time) · **Driver pickup**,
  each with a live countdown.
- **Restaurant page:**
  - **Menu tab (opens first):** "Add an item" (name + price + big Add button); each item
    has a Sold out switch, Edit and Delete; every change saves right away; rename
    yourself under "Your name on the front page";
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
- **Tips report (50/50).**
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
Customer QR → `/` (two big restaurant cards) → menu (tap **Add**, then − / +; sticky
**View cart** bar with item count and total) → checkout:
**1 Cart → 2 Tip → 3 Location → 4 Pay** → **Track your order**.
- **Cart (step 1):** change amounts or remove items; subtotal + flat $10 delivery.
- **Time strip** on the menu, every checkout step and the tracking page:
  Now (live clock) · Cooking starts (when the window closes) · Driver pickup (about
  30 min later), each counting down live.
- **Location (step 3, required):** a big "Share my location" button (GPS, shows accuracy),
  or tap/drag a pin on the map, plus campsite/site number and an optional note. The
  order can't be placed without it, and the server re-checks it (valid lat/lng, not
  0,0, inside the event radius). A street address is optional; the ZIP check is off
  unless `ZONE_CHECK=on`.
- **Tip (step 2, optional):** No tip (default) / $2 / $5 / $10 / custom. One tip, split
  **50% driver / 50% restaurant** (`TIP_DRIVER_PERCENT`). The tip shows as its own
  line and is included in the Stripe total.
- **Which window:** the cart step and the review both say which 1-hour window the
  order joins and when pickup is (the next one if the current window has closed).
- **Texts:** opt-in checkbox for ETA updates, on by default.
- **Pay (step 4):** name, **phone (required)**, text updates, totals, Place order.
- **4-digit delivery code:** every order gets one (unique among open orders). Right after
  the order is placed the customer is texted: "Skip the Line: your order code is 1234.
  Give it to your driver. Track: <link>". This text always goes out (it is the order
  confirmation), even when ETA updates are unticked; dry-run without Twilio keys. The
  code is also shown big on the tracking page.
- **Track your order** (`order.html`, opens right after paying): time strip, ETA, the
  delivery code, a status list (**Order received → Preparing → Picked up → On the way →
  Delivered**), live map (you, the restaurant, your driver once picked up), stop # and
  ETA (the same numbers as the texts), and "Update my location" until pickup.
- **Already ordered? Track your order** (`/order-lookup.html`, linked from the front
  page): type the 4-digit code + the phone number used. No match: "No order found with
  that code." (Orders from the last 3 days; 15 wrong tries per 10 min per device/IP.)

## Driver page
- **Earned today** (and how many delivered) and **This run** at the top. Payout per order =
  the driver's $4 share of the $10 delivery fee + the driver's 50% tip share, shown on each stop.
- **Today's run:** pick one restaurant for the run (or "Any restaurant"). New batches from
  other restaurants aren't given to you; stops you haven't picked up yet from other
  restaurants are handed back.
- Stops are listed closest-first (same route and ETAs as before). Tap one for its detail
  screen: restaurant, status (New / Accepted / Picked up / On the way), Customer, Deliver
  to, Order, Your payout, **🗺️ Get directions** (opens a maps app with directions to the pin),
  and one gold button: **Accept order → Picked up the food → Start delivery →** "Ask the
  customer for their 4-digit code" + **Confirm delivery**. Picked up unlocks when the
  kitchen taps Batch ready (or the pickup time has passed). A wrong code is refused.
- The map with numbered pins and your live location is below the stops.

## Vendor portal (restaurant page)
Sign in at `/r`: **VENDOR PORTAL**, tap your restaurant, type your password (the restaurant
code on your card), **Sign in** - or scan your QR code. The code must belong to the
restaurant you tapped. Pill tabs **Orders | Sales | Menu & hours** and **Sign out**
(`?tab=orders|totals|sales|menu` opens one directly).
- **Orders:** "Time now", then a white card for one hour: window · "N of 10 orders" · Due
  time, "Still collecting orders (closes in N min)", a black **Start cooking all** button
  (closes the window; then **Batch ready for pickup**), and an **Orders / Totals** switch.
  Orders = table `# Name | Time | one column per item`, with a Total row. Totals = big
  counts per item ("Smash Burger 14"). Chips switch to earlier hours. Below the card:
  Open order window, Stop taking orders / Resume, Cancel order.
- **Sales:** "Sold today · N orders" with Item | Sold | Amount and a Total (food only;
  fees and tips not included; your tip share noted), one card per earlier day.
- **Menu & hours:**
  - **Hours** - Opens / Closes. Outside them the front page and menu say **Closed** and
    orders are refused (server-checked). "Any time" = no hours. Hours use the server's
    Eastern time (default; set `FESTIVAL_TZ` to change). Closing earlier than
    opening means past midnight.
  - **Order limit** - − 20 + orders / hour (default `HOURLY_ORDER_CAP`). A full hour sends
    new orders to the next hour.
  - **Menu** - rows of name · price · **Showing/Hidden** · ✕, saved as you type; Hidden
    items don't appear to customers. "+ Add" adds an item. Your name on the front page.

### Import menu from photo
Menu tab (restaurant portal) and each restaurant's Menu in Admin have an **Import menu from photo** button.
Take a photo, or pick up to 5 photos / PDFs; the server sends them to an AI vision model
(`OPENAI_API_KEY`, model `MENU_AI_MODEL`, default `gpt-4o-mini`) and shows the items it found
(name, price, description, section) in an editable list. **Nothing is saved until you tap Save.**
Without a key the sheet says "AI menu import isn't set up yet". Limits: 5 files, 4 MB per photo
(the app shrinks photos first), 8 MB per PDF, 12 MB total, 6 scans per restaurant per 10 minutes
(25 per day). Test: `node scripts/menu-import-test.js` (AI mocked).

## Owner screen (/admin)
**OWNER** - "Sold today" (or Whole weekend / one day): one white card per restaurant with
what it sold and **Owed to vendor**, then **Total owed to vendors** (food sales only;
delivery fees and tips not included; tip shares noted per restaurant). Pills below open
the rest of the hub: Orders, Driver map, Drivers, Restaurants, Weekend setup, Customer QR,
Tips, Texts, Settings.

The AI menu assistant (paste a whole menu) is linked from the Menu tab.

## Owed to each restaurant (admin)
The Owner screen shows, per restaurant, orders, food sales, owed and the tip share (shown
separately), for today, the whole weekend or one day. Restaurants get
**100% of food sales**; delivery fees and tips are not included in that total. Of each $10
delivery fee the business keeps $6 (`PLATFORM_DELIVERY_CUT`, default 6) and the driver
gets $4, plus 50% of the tip. The Owner screen also shows platform revenue and driver
payouts on delivered orders. An owner cut of food sales can
be set with `OWNER_CUT_PERCENT` (default 0 - flagged on screen as an assumption to
confirm). The admin orders list also shows each order's delivery code
(for a customer who lost theirs).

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
| `BASE_URL` | (auto) | public address used in QR codes and texts. If unset the app uses Render's own `RENDER_EXTERNAL_URL`, then the address you sign in to `/admin` with, then localhost |
| `ADMIN_PASSWORD` | change-me | owner sign-in at /admin/login (**change it**). The key is matched ignoring upper/lower case and spaces are trimmed |
| `DELIVERY_FEE` | 10.00 | flat fee per order |
| `PLATFORM_DELIVERY_CUT` | 6 | dollars of each delivery fee the business keeps; the driver gets the rest ($4 of $10) |
| `TAX_RATE` | 0 | on food only, e.g. 0.0825 |
| `TIP_DRIVER_PERCENT` | 50 | driver share of the in-app tip; the rest goes to the restaurant. Cash tips handed to the driver are 100% the driver's and are not tracked in the app. |
| `MAX_TIP` | 100 | custom tip cap ($) |
| `ZONE_CHECK` / `DELIVERY_ZIPS` | off / placeholders | optional ZIP check for street addresses |
| `ORDER_WINDOW_MINUTES` / `PREP_MINUTES` | 60 / 30 | batch timing |
| `MAX_STOPS_PER_DRIVER` | 5 | stops per driver per batch (10 per restaurant window with two team drivers) |
| `HOURLY_ORDER_CAP` | 10 | default orders per window per restaurant (each restaurant can change its own) |
| `OWNER_CUT_PERCENT` | 0 | owner's cut of food sales in the "Owed to each restaurant" view |
| `DRIVER_SPEED_KMH` / `STOP_MINUTES` | 15 / 3 | ETA assumptions |
| `ETA_CHANGE_MINUTES` / `CLOSE_ALERT_METERS` / `CLOSE_ALERT_MINUTES` | 3 / 400 / 5 | text rules |
| `SQUARE_APPLICATION_ID` / `SQUARE_ACCESS_TOKEN` / `SQUARE_LOCATION_ID` | empty | Square card payments (see below). Any one missing = the Card option is hidden and the app stays cash on delivery |
| `SQUARE_ENV` | sandbox | `sandbox` (fake test cards, no real money) or `production` (real cards) |
| `STRIPE_SECRET_KEY` / `STRIPE_WEBHOOK_SECRET` | empty | older hosted Stripe checkout. Ignored whenever the Square keys are set. Leave empty |
| `TWILIO_ACCOUNT_SID` / `TWILIO_AUTH_TOKEN` / `TWILIO_FROM` | empty | real texts; empty = dry-run |
| `NOTIFY_DRY_RUN` | 0 | 1 = never send texts |
| `OPENAI_API_KEY` / `OPENAI_MODEL` | empty / gpt-4o-mini | AI menu assistant + route review + "Import menu from photo" (optional) |
| `MENU_AI_MODEL` | `OPENAI_MODEL`, else gpt-4o-mini | Vision model used by "Import menu from photo" (optional) |
| `DB_PATH` / `EVENTS_DIR` | ./data/app.db / ./data/events | where data is stored. On Render with a disk: `/var/data/app.db` and `/var/data/events` |
| `PERSISTENT_DISK` | empty (auto) | `1` = the data is on a disk that survives deploys, so the "data gets wiped" warnings are hidden; `0` = always show them. Empty = decided from `DB_PATH` (see below) |
| `APP_TZ` | `FESTIVAL_TZ`, else America/New_York | time zone for every time shown or texted (ETAs, receipts, windows). The admin Time zone setting overrides it |

Never commit `.env`. Keys only go in `.env` or your host's dashboard.

**Theme (t169, the "Campside" look):** every colour is a CSS variable at the top of
`public/css/campside.css`, loaded last on every page: sage background `--bg #f1f4ec`, ink `#1b2a2f`,
pink actions `--pink #d6246e`, sun-yellow fee badge, teal accents. Headings are Bricolage Grotesque and
body text is DM Sans (both bundled in `public/fonts` with their SIL Open Font License files, no Google
request). Dark mode follows the phone and the round ☾/☀ button in the header overrides it (saved in this
browser as `stl-theme`). `shop.css` is the layout for the customer screens; `style.css` carries the
kitchen, driver, admin and tracking screens, with its last block mapping them onto the same tokens.

## Card payments with Square
Customers choose **Cash on delivery** or **Card** at checkout. Cash always stays. The card
option only appears when the three Square keys below are set on the host and the admin has not
switched cards off (Admin → Settings → Card payments). With no keys the app behaves exactly as
before: cash only, no errors, nothing to configure.

**How it works**
- *In the app:* the card form is Square's own (Web Payments SDK), plus a Google Pay button when
  the phone supports it. The card number never touches our server; the browser gets a one-time
  token and the server charges it through Square's Payments API with an idempotency key, for
  food + $10 delivery fee + tax (if on) + the in-app tip. A declined card cancels the unpaid order
  and shows a plain message; the kitchen and drivers never see an unpaid card order.
- *At the booth or door:* take the card in the **Square POS app** on your phone (Tap to Pay on
  Android). Then in Admin → Orders tap **Paid by card at booth** (or the driver taps it on that stop)
  and optionally type the Square receipt number. No Square API is involved. Tapped by mistake?
  **Undo (back to cash)**.
- *Refunds:* Admin → Orders → **Refund card** refunds an in-app card order in full through Square's
  Refunds API and cancels it if it was not delivered yet. Tap to Pay orders are refunded in the
  Square POS app.
- *Money view* has a **How customers paid** card: Cash / Card in app / Card at booth with totals,
  Square's estimated fee (2.9% + 30c in app, 2.6% + 15c Tap to Pay) and the net, plus each card
  order's Square payment id or booth reference. Fees are estimates (your Square dashboard has the
  real ones) and are shown to the admin only. Receipts, kitchen tickets and driver cards show
  Cash / Card in app / Card at booth. The $10 fee split (business $6 / driver $4) and the tip
  splits are unchanged by how someone pays; cash tips handed to the driver stay untracked.

**Set it up (once)**
1. Go to <https://developer.squareup.com/apps> and sign in with your Square account (create a free
   one at squareup.com if needed). Tap **+** to create an application (any name, e.g. "Skip the Line").
2. Open the app. At the top choose **Sandbox** (testing, fake cards) or **Production** (real money).
   You can do Sandbox first.
3. **Credentials** page: copy the **Application ID** (starts `sandbox-sq0idb-` or `sq0idp-`) and the
   **Access token** for the mode you picked. Keep the token secret.
4. **Locations** page: copy the **Location ID** (a short code such as `L1A2B3C4D5`). Use the location
   that is set up to receive your payouts.
5. On Render open your service → **Environment** and add:
   - `SQUARE_APPLICATION_ID` = the Application ID
   - `SQUARE_ACCESS_TOKEN` = the Access token
   - `SQUARE_LOCATION_ID` = the Location ID
   - `SQUARE_ENV` = `sandbox` or `production`
   Save. Render restarts the app. Admin → Settings shows "Square cards: set" and checkout now
   offers Card.
6. **Test in sandbox:** at checkout choose Card and use Square's test card `4111 1111 1111 1111`,
   any future expiry, any CVV and any ZIP. The payment appears in the developer dashboard under
   Sandbox test accounts. When you go live, replace the three values with the **Production** ones
   and set `SQUARE_ENV=production`. Sandbox and production keys cannot be mixed.

Notes: the free Render plan wipes the database on every deploy and after about 15 minutes idle,
so orders, restaurants and drivers disappear (the Square env vars survive, they live in Render).
Money is never lost: Square keeps every payment, and the payment id is on each order. Google Pay
also needs a Square account that can take live payments in production. Partial refunds and Apple Pay
are not built in. The app does not use Square webhooks: if the server loses the connection to Square
right while charging, the order is cancelled with a note and you check the Square dashboard.

## Files
```
server.js              entry point: routes, auth, 15-second batch clock
render.yaml            one-click Render deploy (with persistent disk)
.env.example           every setting, no real keys
data/events/           one JSON file per weekend (_template.json = blank)
src/config.js          settings from .env
src/db.js              SQLite tables
src/events.js          weekend line-ups (starter Restaurant 1 + 2, blank slots, validation)
src/tokens.js          QR tokens + short login codes (restaurants R..., drivers D...)
src/batches.js         1-hour windows (late orders -> next hour) -> cooking -> ready -> out -> done
src/dispatch.js        split a batch across drivers, plan routes
src/routing.js         closest-first route (nearest-neighbour + 2-opt, optional AI review)
src/eta.js             per-stop ETAs
src/deliveryAlerts.js  pickup / ETA-update / driver-is-close texts
src/notifications.js   Twilio sender (dry-run without keys)
src/menuAssistant.js   "burger 12, fries 5" -> menu items (AI optional)
src/menuImport.js      "Import menu from photo": photos/PDF -> AI -> menu items (reviewed before saving)
src/pricing.js         server-side totals, 50/50 tip split
src/geo.js             distance + location validation
src/zones.js           optional ZIP check
src/orders.js          order statuses + history
src/payments.js        Stripe Checkout (older, only used if the Square keys are not set)
src/square.js          Square Payments + Refunds API client (plain fetch), fee estimates, dry-run when unset
src/cardPayments.js    paid by card in app / at the booth / refunded: payment fields on an order
src/auth.js            admin sign-in page + cookie (Basic auth for scripts), restaurant/driver tokens
src/routes/            public, setup, restaurant, driver, admin APIs
public/                index (= storefront), menu, checkout, order (= Track your order),
                       order-lookup, r (restaurant code), d (driver code), setup,
                       restaurant (menu editor + orders), driver, admin (hub),
                       admin-login, restaurants (old link -> /), css/, js/common.js
src/routes/login.js    short-code login for /r and /d (rate-limited)
github-pages/index.html optional static landing page for GitHub Pages
scripts/smoke-test.sh  end-to-end test (also runs scripts/square-test.js with a fake Square API)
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
   - `BASE_URL` is optional on Render: the app picks up its `.onrender.com` address by
     itself (set it only for a custom domain);
   - optionally the Stripe, Twilio and OpenAI keys.
4. Tap **Apply**. In a few minutes the app is live at your `.onrender.com` address.
5. Open `/admin`, type your password on the sign-in page, and set up the weekend. Print
   the customer QR sign and the restaurant and driver QR cards from the hub.

**Persistent disk note:** SQLite and the event files must live on the disk
(`DB_PATH=/var/data/app.db`, `EVENTS_DIR=/var/data/events`, already set in
`render.yaml`). Without a disk, every redeploy or restart wipes orders and menus.
Disks need a paid instance (Starter, about $7/month). The free plan works for a quick
demo only: it loses data and sleeps when idle.

**When the app counts storage as persistent** (and hides the "free hosting plan wipes your
data" notes in admin, the restaurant portal and setup):

- `PERSISTENT_DISK=1` is set, **or**
- `DB_PATH` is an absolute path outside the app folder, e.g. `/var/data/app.db`.

The default `./data/app.db` (or any path inside the app folder) counts as **not**
persistent, because Render rebuilds that folder on every deploy, so the warnings stay on.
`PERSISTENT_DISK=0` forces the warnings on whatever `DB_PATH` says. Setting `DB_PATH`
outside the app folder does not create a disk by itself: attach the disk at that path
first (Render → service → Disks), or the data is still lost on deploy.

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
- Admin uses one password, entered on a normal sign-in page; staying signed in lasts
  30 days on that phone (a cookie), and changing `ADMIN_PASSWORD` signs everyone out.
- First run creates two placeholder restaurants, "Restaurant 1" and "Restaurant 2".
  More can still be added from the hub; nameless slots stay hidden. Restaurants and drivers each get their own QR code and
  6-character code; anyone holding a code gets in, so treat printed cards like keys.
- The driver's delivery time window = ETA −5 to +10 minutes.
- "Stop taking orders" blocks new orders only; orders already placed still get cooked
  and delivered.
- US phone numbers (10 digits) for texts.
- Maps use free OpenStreetMap tiles and need internet on the phone.
- Scheduled window times are in the server's local time (Render uses UTC unless you
  opening hours use Eastern time even if `TZ` is unset).
- Late orders go in the next hour slot. After a restaurant's first window, windows keep
  rolling hourly until it taps "Stop taking orders"; empty hours are skipped (the next
  slot starts the hour the next order arrives).
- A card checkout still unpaid when its window closes moves to the next window if it
  was started within the last 30 minutes; older unpaid checkouts are cancelled as
  abandoned.
- Orders placed before a restaurant's first window are pre-orders for its next
  scheduled `window_starts` time (no schedule = "not open yet"). Opening a window by
  hand brings the pre-orders into it.
- Up to 5 stops per driver per batch, and 10 orders per restaurant window. AI is optional everywhere.
- Driver payout per order = $4 of the $10 delivery fee (business keeps $6, `PLATFORM_DELIVERY_CUT`) + 50% of the in-app tip.
- The code text is sent even if the customer unticks ETA updates (it's the confirmation).
- A driver can tap Picked up once the batch is marked ready **or** the pickup time has
  passed, so nobody is stuck if the kitchen forgets the button.
- The hourly cap counts every order that isn't cancelled, including card checkouts not
  yet paid.
- Owner cut is 0% until you set `OWNER_CUT_PERCENT`.
- Track-by-code looks at orders from the last 3 days.
- Driver "Today's run" = "Any restaurant" unless the driver picks one.
- Opening hours are per restaurant, in Eastern time (`FESTIVAL_TZ`, default America/New_York); none set = open whenever
  a window is open. Hours block new orders only; orders already in are still cooked and
  delivered.
- "Hidden" menu items are left off the customer menu (they used to show as "Sold out").

## Home-page staff buttons and demo data

- At the bottom of the home page, under the customer ordering, there are three buttons: **Restaurant owners** (/r), **Drivers** (/d) and **Admin** (/admin). Every staff page has a "‹ Home" or "‹ Back to customer view" link back to /.
- **Demo seed (`SEED_DEMO`, on by default).** On startup, a starter slot that still has its default name ("Restaurant 1"/"Restaurant 2") and no menu items becomes **Demo Grill** / **Demo Tacos**, with 4 sample items each, no opening-hours limit and an open order window, so you can test the whole flow at once. A restaurant with any item or a custom name is never touched. On Render's free plan the data resets on every sleep or redeploy, so the demo (and any menu or name you typed) comes back each time unless you add a persistent disk or move to the paid plan. Set `SEED_DEMO=0` for a real event.
- **Your name on the home page** is set on the restaurant page (Menu & hours, at the top) or in Admin → Restaurants. Saving a real name replaces the demo logo letters. Adding your own menu item removes leftover unedited sample items so they don't mix with yours.
- **Restaurant logos:** owners (Menu & hours) or admin (Restaurants) can upload a PNG, JPG or WebP for the circle on the customer home page. Images are resized to a small square (max 200 KB). Initials show if there is no logo. Logos are wiped on the free Render plan like other restaurant data.
- **One location step:** checkout asks for GPS once (or a map pin), remembers it if the customer goes back, and the tracking page only offers an update if they moved.
- **Opening hours** are in Eastern time (`FESTIVAL_TZ`, default America/New_York), even if the server clock is UTC. Still set `TZ=America/New_York` on Render so logs and window labels match.
- **Admin password.** /admin uses `ADMIN_PASSWORD`. If it isn't set, the password is `change-me` (the sign-in page warns you), and anyone who taps the Admin button could get in. **Set your own `ADMIN_PASSWORD` in Render → Environment.**

## Staggered order windows (:00 / :30)

Each restaurant's windows close on its own spot on the clock, so the two kitchens take turns:
**restaurant-1 closes on the hour (7:00, 8:00 ...), restaurant-2 at half past (7:30, 8:30 ...)**.
Every window still ends with 30 minutes of cooking and then one driver pickup (7:00 close → 7:30 pickup; 7:30 close → 8:00 pickup).

- A window opened by hand (or by the demo seed) at 6:50 runs to the very next boundary (7:00 or 7:30), even if that's only minutes away. It's never "60 minutes from the tap".
- **Close now** (restaurant or admin) only stops new orders early. Cooking still starts at the boundary and the driver pickup stays at boundary + 30 min (:30 for restaurant-1, :00 for restaurant-2), the same as if the window had run its full time. Orders placed after an early close pre-order into the next window, which opens at the boundary.
- Missed a window? The order goes into that restaurant's next slot, still on its own boundary.
- **Only the organizer can change it:** Admin → Restaurants → "Windows close at" (:00 / :30) for each restaurant. Restaurant owners can't (the restaurant API refuses `window_offset` with 403). In an event file it's `window_offset` (minutes past the hour, 0-59).
- Boundaries use the server clock, so set `TZ=America/New_York` on Render.

## Driver teams and smart routing

With four drivers you can run two teams of two: two drivers handle one restaurant's deliveries, two handle the other's.

- **Assign teams:** Admin -> Drivers -> the **Team** column (or the Team box when adding a driver). New drivers are placed automatically on the restaurant with the fewest drivers, so adding four in a row gives 2 + 2. Choose "Any restaurant" for a driver who should help wherever needed.
- **Smart split:** when a restaurant's window closes, its orders are divided evenly among its on-shift team drivers by area (each driver gets one cluster of campsites), then each driver's stops are ordered nearest-first with a 2-opt tidy-up (`src/teamSplit.js`, `src/routing.js`). No paid AI is used. Each team driver is capped at 5 stops, so a full window of 10 splits 5 and 5.
- **Drivers** see only their own stops, in order, with Get directions links. **Admin** sees everyone's split under Drivers -> "Smart split" and can press **Re-split** while a batch is cooking/ready.
- Going on/off shift or changing a driver's team re-deals orders the driver has not accepted yet. A restaurant with no team driver on shift falls back to drivers with no team.
- Pay default: $4 of each $10 delivery fee to the driver, $6 to the business.
- Test: `node scripts/team-split-test.js` (also part of `npm run smoke`).

## t168 improvements (branch `improvements`)

- **Offline driver mode**: the driver page saves the last stops list on the phone (24 h, cleared on sign out) and shows "Offline, showing saved stops". "Delivered" taps made offline are queued and sent when the signal returns; the server checks each 4-digit code then (codes are never stored on the phone). The service worker keeps a fallback copy of pages (still network-first).
- **Staff sign-in lockout** (`src/lockout.js`): 5 wrong tries for one IP + code (or the admin password, sign-in page or HTTP Basic) lock it for 5 minutes; 20 wrong codes from one IP lock that IP. Env: `LOCKOUT_MAX_TRIES`, `LOCKOUT_MINUTES`, `LOCKOUT_IP_MAX`.
- **GPS privacy** (`src/gpsRetention.js`): only the assigned driver and the admin see a customer's pin. Admin setting "Delete customer GPS after (hours)" (default 24) blanks coordinates that long after delivery / cancellation, or after the order's event is no longer active.
- **Multiple events**: admin "Your events" list (dates, area, restaurants, drivers, Make active, Edit). Drivers can be set to one event (`drivers.event_id`, empty = any event). One event is active at a time.
- **Texts**: "order received" (code), "picked up, ETA (about X min)", ETA changes and "arriving now". Admin Texts shows a preview of each. Dry-run until `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_FROM` are set.
- **Restaurant payouts** (`src/payouts.js`): per restaurant, per event: food sales, refunds, paid at counter, tip share, Square vs cash, amount owed, Mark paid / Undo, CSV export (`/api/admin/payouts.csv?event_id=`).

## t169: Campside look (branch `campside-style`)
Whole-site restyle after the "Campside" demo page, keeping the name SKIP THE LINE and the compact rows.
- **Home:** short headline, a "Share my location" card (saved for this visit and reused by checkout; it
  says no account is needed), then compact rows with an emoji tile (the restaurant's photo, an emoji it
  chose, or one guessed from cuisine/name), cuisine, Open/Pre-order and "ready ~time".
- **Menus open in place** on the home page with round +/- buttons (sold-out items stay greyed, paused or
  closed restaurants cannot be added to). "Full menu, photos & special requests" still opens `menu.html`.
- **Sticky pink cart bar** on the home and menu pages; checkout, tip splits, fees and caps are unchanged.
- Pill tabs, yellow fee badge, focus outlines, safe-area padding, light/dark on every page (kitchen
  tickets stay light so they read at a glance). The old tie-dye background was removed.


## Customer look (t170, branch `premium-dark`)
The customer pages (home, menu, checkout, tracking, lookup, about) load `public/css/premium.css` last, scoped to `body.cust`:
warm near-black, champagne gold (`#c9a96e`, metallic gradient `#8a6a2f` to `#e6cf95` to `#b08d4a` on the wordmark, headline and ETA), Inter (bundled in `/fonts`), and a very faint Flower of Life / Metatron line tile (`/img/sacred-geometry.svg`, masked, about 6.5% opacity).
Dark is the default; the header toggle gives an ivory light mode. The restaurant, driver and admin pages are untouched.

- **One restaurant per order.** Opening a restaurant on the home page hides the others (`All restaurants` brings them back). Opening or adding from a second restaurant while another has items asks to clear that cart (`ensureSingleRestaurant` in `common.js`). The server also refuses a quote/order whose lines name a different restaurant than the order (`400`, code `ONE_RESTAURANT`); checkout tags every line with its restaurant id.
- **Default tip.** Checkout starts on the middle percent chip (20% with the 10/20/30 presets). No tip and Custom stay available. In-app tips are still split by `TIP_DRIVER_PERCENT`.
- **Cart bar.** Hidden when the cart is empty; for a closed or paused restaurant that still holds items it stays, says the restaurant is closed and the cart is saved, and has Clear.
- Tests: `bash scripts/smoke-test.sh` (static + API) and `node scripts/customer-flow-test.js` (phone-width browser flow; needs Playwright + Chrome, skips otherwise).

The customer look is now four switchable palettes (set `html[data-look]` to `a`, `b`, `c` or `d`, or open a customer page with `?look=a`). Default is A. They replace the rejected champagne-gold-on-black.
- A Charcoal + red (RestBurger-inspired, default): charcoal `#121212`, bold red `#E3262F`, white Kaushan Script wordmark over a food-photo hero, photo tiles, raised cart button
- B Amethyst Night: violet-black `#0B0614`, electric cyan `#3EEFFF`
- C Midnight Sapphire: navy `#050814`, icy aqua `#5CE8FF`
- D Ember Obsidian: warm obsidian `#0C0704`, copper ember `#FF7A2E`
