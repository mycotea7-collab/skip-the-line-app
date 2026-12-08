/**
 * config.js - All runtime settings in one place, read from environment
 * variables (.env). See .env.example for the full list.
 *
 * Money is handled in integer CENTS everywhere in the code to avoid
 * floating-point rounding errors ($10.00 -> 1000).
 */
require('dotenv').config();

/** Convert a dollar string like "10.00" to integer cents. */
function dollarsToCents(value, fallback) {
  const n = Number.parseFloat(value);
  return Number.isFinite(n) ? Math.round(n * 100) : fallback;
}

/** Parse a 0-100 percentage, falling back to a default. */
function clampPercent(value, fallback) {
  const n = Number.parseFloat(value);
  return Number.isFinite(n) ? Math.min(100, Math.max(0, n)) : fallback;
}

const config = {
  port: Number(process.env.PORT) || 3000,
  // Public web address used in QR codes and text links. Order of preference:
  //   1. BASE_URL (set it in .env / Render)   2. RENDER_EXTERNAL_URL (Render sets this itself)
  //   3. the address the admin is using (learned on admin sign-in)   4. localhost (dev)
  // so QR codes never point at "localhost" on a real host.
  get baseUrl() {
    const u = process.env.BASE_URL || process.env.RENDER_EXTERNAL_URL || this.learnedBaseUrl || `http://localhost:${process.env.PORT || 3000}`;
    return u.replace(/\/$/, '');
  },
  learnedBaseUrl: '',
  baseUrlSource() {
    return process.env.BASE_URL ? 'BASE_URL' : process.env.RENDER_EXTERNAL_URL ? 'RENDER_EXTERNAL_URL' : this.learnedBaseUrl ? 'from your browser address' : 'localhost (not set)';
  },

  // Flat delivery fee. Michael's rate is $10 per order.
  deliveryFeeCents: dollarsToCents(process.env.DELIVERY_FEE, 1000),
  // Of each $10 fee the business keeps $6 and the driver gets $4 (Michael, t157u),
  // because he supplies the bikes and vehicles. PLATFORM_DELIVERY_CUT is dollars, same as DELIVERY_FEE (default 6). Clamped to 0..the fee.
  platformDeliveryCutCents: Math.min(
    dollarsToCents(process.env.DELIVERY_FEE, 1000),
    Math.max(0, dollarsToCents(process.env.PLATFORM_DELIVERY_CUT, 600))
  ),

  // ASSUMPTION: tax defaults to 0 until the real local rate is confirmed.
  taxRate: Math.max(0, Number.parseFloat(process.env.TAX_RATE) || 0),

  // ZIP-code zone check. OFF by default: at a festival, deliveries go to
  // campsites, not street addresses. Set ZONE_CHECK=on to require a ZIP
  // from DELIVERY_ZIPS (placeholder list) for street-address deliveries.
  zoneCheck: /^(on|true|1|yes)$/i.test(process.env.ZONE_CHECK || ''),

  // Tips. The customer leaves ONE tip, split between the driver and either
  // the restaurant (partner) or the business (in-person orders). Both default
  // to 50/50 (TIP_DRIVER_PERCENT and TIP_IN_PERSON_DRIVER_PERCENT).
  // Cash tips handed to the driver are 100% the driver's and are not tracked here.
  // ASSUMPTION: custom tips are capped at MAX_TIP dollars to catch typos.
  tipPresetsCents: [0, 200, 500, 1000], // kept for older clients; checkout uses percents
  tipPercents: [10, 20, 30], // of the food subtotal (plus No tip and Custom)
  tipDriverPercent: clampPercent(process.env.TIP_DRIVER_PERCENT, 50),
  tipInPersonDriverPercent: clampPercent(process.env.TIP_IN_PERSON_DRIVER_PERCENT, 50),
  maxTipCents: dollarsToCents(process.env.MAX_TIP, 10000),

  // ASSUMPTION: placeholder ZIP list (only used when ZONE_CHECK=on). Empty = any ZIP.
  deliveryZips: (process.env.DELIVERY_ZIPS || '')
    .split(',')
    .map((z) => z.trim())
    .filter(Boolean),

  // MINIMAL auth: one shared password for all dashboards.
  // Forgiving about how the key was typed in Render ("Admin_Password", stray spaces):
  // any env key that spells ADMIN_PASSWORD ignoring case works. Default 'change-me'.
  adminPassword: (() => {
    const key = Object.keys(process.env).find((k) => /^\s*admin[_ ]?password\s*$/i.test(k));
    return (key && String(process.env[key]).trim()) || 'change-me';
  })(),

  // ASSUMPTION: each restaurant takes at most 10 orders per window unless it
  // changes its own limit on its page. When a window is full, new orders roll into
  // the next window (they are not refused).
  hourlyOrderCap: Math.max(1, Number.parseInt(process.env.HOURLY_ORDER_CAP, 10) || 10),

  // Restaurants are owed 100% of their food sales. Of each delivery fee the platform
  // keeps PLATFORM_DELIVERY_CUT (default $6 of $10) and the driver gets the rest.
  // OWNER_CUT_PERCENT takes a share of food sales for the owner - default 0.
  ownerCutPercent: clampPercent(process.env.OWNER_CUT_PERCENT, 0),
  // The driver's share of the fee (the rest is the platform cut).
  get driverDeliveryShareCents() { return this.deliveryFeeCents - this.platformDeliveryCutCents; },

  // Stripe is only switched on when a secret key is present.
  stripeSecretKey: process.env.STRIPE_SECRET_KEY || '',
  stripeWebhookSecret: process.env.STRIPE_WEBHOOK_SECRET || '',
  // Square card payments: SQUARE_APPLICATION_ID, SQUARE_ACCESS_TOKEN, SQUARE_LOCATION_ID, SQUARE_ENV (sandbox|production).
  // Read at call time in src/square.js (the access token is never put in an API response or a log).

  // BATCH ORDERING. Each restaurant takes orders in a window (default 60 min).
  // When the window closes the kitchen cooks everything (default 30 min),
  // then drivers pick the whole batch up at once.
  orderWindowMinutes: Number(process.env.ORDER_WINDOW_MINUTES) || 60,
  prepMinutes: Number(process.env.PREP_MINUTES) || 30,
  // ASSUMPTION: one driver carries at most this many stops from a batch.
  // 5 per driver, 10 per restaurant window (2 team drivers x 5).
  maxStopsPerDriver: Number(process.env.MAX_STOPS_PER_DRIVER) || 5,
  // Opening hours ("6:00 AM–11:30 PM") use this zone, not the host clock.
  // Render's free plan often has no TZ (or UTC); the festival is Eastern unless
  // FESTIVAL_TZ is set.
  // APP_TZ (or the older FESTIVAL_TZ) sets the zone every customer/driver/SMS time is shown in.
  // Default America/New_York (Morgantown, WV). The host's own TZ is ignored on purpose:
  // Render often runs in UTC, which made ETAs read "8:01 PM" at 3:01 PM ET.
  tz: (() => {
    const raw = String(process.env.APP_TZ || process.env.FESTIVAL_TZ || '').trim();
    if (raw) { try { Intl.DateTimeFormat('en-US', { timeZone: raw }); return raw; } catch { /* bad zone: fall through */ } }
    return 'America/New_York';
  })(),

  // Storage: is the database on a disk that survives deploys and restarts?
  //   - PERSISTENT_DISK=1 says so outright (PERSISTENT_DISK=0 forces "not persistent"), or
  //   - DB_PATH is an absolute path OUTSIDE the app folder (e.g. /var/data/app.db on a Render disk).
  // Otherwise (the default ./data/app.db inside the app) every deploy wipes it, so the admin
  // shows "this gets wiped" warnings.
  persistentStorage: (() => {
    const flag = String(process.env.PERSISTENT_DISK || '').trim();
    if (/^(1|true|yes|on)$/i.test(flag)) return true;
    if (/^(0|false|no|off)$/i.test(flag)) return false; // force the warnings on (tests / previews)
    const raw = String(process.env.DB_PATH || '').trim();
    if (!raw || !require('path').isAbsolute(raw)) return false;
    const rel = require('path').relative(require('path').resolve(__dirname, '..'), require('path').resolve(raw));
    return rel.startsWith('..') || require('path').isAbsolute(rel);
  })(),

  // ETA estimate on the customer status page.
  // ASSUMPTION: average driver speed around the grounds (golf cart / truck on
  // dirt roads) and a few minutes per hand-off. Tune these after a weekend.
  driverSpeedKmh: Number(process.env.DRIVER_SPEED_KMH) || 15,
  // ASSUMPTION: minutes per hand-off at each stop (find the tent, hand over food).
  stopMinutes: Number.isFinite(Number.parseFloat(process.env.STOP_MINUTES)) ? Number.parseFloat(process.env.STOP_MINUTES) : 3,

  // SMS alerts (Twilio). Without all three values, texts are DRY-RUN: logged
  // to the console + notifications table, nothing is sent. NOTIFY_DRY_RUN=1
  // forces dry-run even with keys (used by the tests).
  twilioSid: process.env.TWILIO_ACCOUNT_SID || '',
  twilioToken: process.env.TWILIO_AUTH_TOKEN || '',
  twilioFrom: process.env.TWILIO_FROM || '',
  notifyDryRun: /^(1|true|yes|on)$/i.test(process.env.NOTIFY_DRY_RUN || ''),
  // ASSUMPTION (anti-spam): only re-text an ETA when it moved this many minutes or the stop # changed.
  etaChangeMinutes: Number(process.env.ETA_CHANGE_MINUTES) || 3,
  // "Driver is close" text: within this many metres, OR next in line with ETA <= CLOSE_ALERT_MINUTES. Sent once per order.
  closeAlertMeters: Number(process.env.CLOSE_ALERT_METERS) || 400,
  closeAlertMinutes: Number(process.env.CLOSE_ALERT_MINUTES) || 5,

  // Optional AI route review. Without a key, stops are ordered by the built-in
  // nearest-neighbour + 2-opt planner (works offline, no cost).
  openaiApiKey: process.env.OPENAI_API_KEY || '',
  openaiModel: process.env.OPENAI_MODEL || 'gpt-4o-mini',
  // "Import menu from photo": which vision model reads the photos (MENU_AI_MODEL wins, then OPENAI_MODEL).
  menuAiModel: (process.env.MENU_AI_MODEL || '').trim() || process.env.OPENAI_MODEL || 'gpt-4o-mini',
  // Only change for tests (a fake OpenAI) or an OpenAI-compatible proxy.
  openaiBaseUrl: (process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1').replace(/\/+$/, ''),

  // Optional stock-photo keys. The menu photo picker works without these (Openverse).
  unsplashAccessKey: (process.env.UNSPLASH_ACCESS_KEY || '').trim(),
  pexelsApiKey: (process.env.PEXELS_API_KEY || '').trim(),

  dbPath: process.env.DB_PATH || './data/app.db',

  // Where per-event restaurant/menu JSON files live.
  eventsDir: process.env.EVENTS_DIR || './data/events',
};

config.stripeEnabled = Boolean(config.stripeSecretKey);

if (config.adminPassword === 'change-me') {
  console.warn('[config] WARNING: ADMIN_PASSWORD is the default "change-me". Set it in .env before going live.');
}

module.exports = config;
