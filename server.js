/**
 * server.js - Entry point. Run with `npm start`.
 *
 * SKIP THE LINE. - festival food delivered to your campsite.
 * No "pick your role" page: everyone goes straight to their own part.
 *   Customers   /          the festival QR code opens food ordering directly
 *   Restaurants /r         their QR code (/r?token=...) or a short code (R....) typed at /r
 *                          -> their dashboard (or menu setup while the menu is empty)
 *   Drivers     /d         their QR code (/d?token=...) or a short code (D....) typed at /d
 *                          -> their map + route
 *   Admin       /admin     password (ADMIN_PASSWORD); not linked from any public page
 *
 * Restaurants are NOT hardcoded: each weekend's line-up lives in an event
 * JSON file and starts as empty slots (see src/events.js, README).
 */
const path = require('path');
const express = require('express');
const config = require('./src/config');
require('./src/db'); // create tables on start
require('./src/settings').seedFromEnv(); // env vars are defaults; table holds live admin settings
const auth = require('./src/auth');
const { requireAdmin, requireRestaurantOrAdmin, requireDriverOrAdmin } = auth;
const login = require('./src/routes/login');
const payments = require('./src/payments');
const dispatch = require('./src/dispatch');
const batches = require('./src/batches');
const tokens = require('./src/tokens');
const { router: publicRouter, markPaid } = require('./src/routes/public');

require('./src/events').ensureStarterEvent(); // first run: one weekend with "Restaurant 1" + "Restaurant 2"
try { require('./src/clearOnlinePhotos').run(); } catch (e) { console.error('[clear online photos]', e.message); } // t184: one-time, clears Openverse stock photos from menu items (after a backup)
require('./src/demoSeed').run(); // SEED_DEMO (default on): empty starter slots get "Demo Grill" / "Demo Tacos" sample menus

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1); // Render / Railway sit behind one proxy: real https + client IP

// Stripe webhook needs the RAW body to verify its signature, so it is
// registered BEFORE express.json().
app.post('/api/stripe/webhook', express.raw({ type: 'application/json' }), (req, res) => {
  if (!payments.enabled || !config.stripeWebhookSecret) return res.status(404).end();
  try {
    const event = payments.parseWebhook(req.body, req.headers['stripe-signature']);
    if (event.type === 'checkout.session.completed' && event.data.object.payment_status === 'paid') {
      markPaid(Number(event.data.object.metadata.order_id));
    }
    res.json({ received: true });
  } catch (e) {
    res.status(400).send(`Webhook error: ${e.message}`);
  }
});

// "Import menu from photo" takes photos, so it has its own bigger JSON limit and is mounted first.
app.use('/api/restaurant/:rid/menu-import', require('./src/routes/menuImport'));

app.use(express.json({ limit: '1mb' }));

// --- API ---
app.post('/api/admin-login', auth.login); // admin sign-in page (sets a cookie)
app.post('/api/admin-logout', auth.logout);
app.use('/api/setup', require('./src/routes/setup')); // token in the QR link, no password
app.use('/api/restaurant', requireRestaurantOrAdmin, require('./src/routes/restaurant'));
app.use('/api/login', login.router); // restaurant / driver short codes
app.use('/api/drivers', requireDriverOrAdmin, require('./src/routes/driver'));
app.use('/api/admin', requireAdmin, require('./src/routes/admin'));
app.use('/api/stock-photos', requireRestaurantOrAdmin, require('./src/routes/stockPhotos'));
app.use('/api', publicRouter);

// --- Entry points ---
const page = (name) => path.join(__dirname, 'public', name);
const sendPage = (res, name) => res.set('Cache-Control', 'no-cache').sendFile(page(name));
// Restaurants: /r?token=... (their QR code) jumps straight in; /r alone = "enter your code".
app.get(['/r', '/restaurant'], (req, res) => {
  const scope = req.query.token && tokens.lookup(String(req.query.token));
  if (scope) return res.redirect(login.restaurantLanding(scope.event_id, scope.restaurant_id, String(req.query.token)).redirect);
  sendPage(res, 'r.html');
});
// Drivers: /d?token=... (their QR code) jumps straight in; /d alone = "enter your code".
app.get(['/d', '/driver'], (req, res) => {
  if (req.query.token && tokens.lookupDriver(String(req.query.token))) return res.redirect(`/driver.html?token=${encodeURIComponent(String(req.query.token))}`);
  sendPage(res, 'd.html');
});
app.get('/t/:token', (req, res) => sendPage(res, 'order.html')); // customer tracking link (token only)
app.get('/admin/login', (req, res) => sendPage(res, 'admin-login.html'));
app.get('/admin', requireAdmin, (req, res) => sendPage(res, 'admin.html'));

// --- Protected pages (before express.static) ---
// Dashboard pages open with a valid token, otherwise the admin password.
app.get('/restaurant.html', (req, res, next) => {
  if (req.query.token && tokens.lookup(String(req.query.token))) return next();
  return requireAdmin(req, res, next);
}, (req, res) => sendPage(res, 'restaurant.html'));
app.get('/driver.html', (req, res, next) => {
  if (req.query.token && tokens.lookupDriver(String(req.query.token))) return next();
  return requireAdmin(req, res, next);
}, (req, res) => sendPage(res, 'driver.html'));
app.get('/admin.html', requireAdmin, (req, res) => sendPage(res, 'admin.html'));

// --- Public pages / assets ---
// Home page is served through siteVerification so the Google Search Console tag can be added (src/siteVerification.js).
app.get(['/', '/index.html'], require('./src/siteVerification').serveIndex);
const publicDir = path.join(__dirname, 'public');
app.use('/img', express.static(path.join(publicDir, 'img'), { maxAge: '30d' }));
app.use(express.static(publicDir, {
  setHeaders(res, filePath) {
    if (/\.(?:html?|js|css|webmanifest)$/i.test(filePath)) res.setHeader('Cache-Control', 'no-cache');
    if (/\.webmanifest$/i.test(filePath)) res.type('application/manifest+json');
  }
}));

// --- Errors ---
app.use('/api', (req, res) => res.status(404).json({ error: 'Not found' }));
// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  const status = err.status || (err.type === 'entity.parse.failed' ? 400 : 500);
  if (status >= 500) console.error(err);
  res.status(status).json({ error: status >= 500 ? 'Something went wrong.' : err.message });
});

// Every 15 s: open scheduled windows, close windows that are due (-> cooking +
// dispatch), update batch status, and retry dispatch for waiting orders.
setInterval(() => {
  try {
    batches.tick();
    require('./src/gpsRetention').purge(); // blank customer GPS past the retention time
    dispatch.dispatchPending().catch((e) => console.error('[dispatch]', e));
  } catch (e) {
    console.error('[tick]', e);
  }
}, 15_000).unref();

app.listen(config.port, () => {
  console.log(`SKIP THE LINE. running at ${config.baseUrl}`);
  const sq = require('./src/square');
  console.log(`Payments: ${sq.configured() ? `Square card payments (${sq.envName()}) + cash on delivery` : payments.enabled ? 'Stripe Checkout' : 'cash on delivery (no Square keys set)'}`);
  const live = require('./src/settings').live();
  console.log(`Delivery fee: $${(live.delivery_fee_cents / 100).toFixed(2)} (platform $${(live.platform_delivery_cut_cents / 100).toFixed(2)}, driver $${(live.driver_delivery_share_cents / 100).toFixed(2)}) | Tax: ${live.tax_rate_percent}% (${live.tax_on}) | Tips: partner ${live.tip_driver_percent}/${live.tip_restaurant_percent}, in-person ${live.tip_in_person_driver_percent}/${live.tip_in_person_business_percent}`);
  console.log(`Order window: ${config.orderWindowMinutes} min, prep: ${config.prepMinutes} min | SMS: ${require('./src/notifications').isLive() ? 'Twilio' : 'dry-run (logged only)'}`);
});
