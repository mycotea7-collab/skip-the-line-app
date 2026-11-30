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
  baseUrl: (process.env.BASE_URL || `http://localhost:${process.env.PORT || 3000}`).replace(/\/$/, ''),

  // Flat delivery fee. Michael's rate is $10 per order.
  deliveryFeeCents: dollarsToCents(process.env.DELIVERY_FEE, 1000),

  // ASSUMPTION: tax defaults to 0 until the real local rate is confirmed.
  taxRate: Math.max(0, Number.parseFloat(process.env.TAX_RATE) || 0),

  // ZIP-code zone check. OFF by default: at a festival, deliveries go to
  // campsites, not street addresses. Set ZONE_CHECK=on to require a ZIP
  // from DELIVERY_ZIPS (placeholder list) for street-address deliveries.
  zoneCheck: /^(on|true|1|yes)$/i.test(process.env.ZONE_CHECK || ''),

  // Tips. The customer leaves ONE tip, which is split between the driver who
  // delivers the order and the restaurant. Michael's split: 70% driver /
  // 30% restaurant (TIP_DRIVER_PERCENT=70). The restaurant gets the rest.
  // ASSUMPTION: custom tips are capped at MAX_TIP dollars to catch typos.
  tipPresetsCents: [0, 200, 500, 1000], // No tip, $2, $5, $10
  tipDriverPercent: clampPercent(process.env.TIP_DRIVER_PERCENT, 70),
  maxTipCents: dollarsToCents(process.env.MAX_TIP, 10000),

  // ASSUMPTION: placeholder ZIP list (only used when ZONE_CHECK=on). Empty = any ZIP.
  deliveryZips: (process.env.DELIVERY_ZIPS || '')
    .split(',')
    .map((z) => z.trim())
    .filter(Boolean),

  // MINIMAL auth: one shared password for all dashboards.
  adminPassword: process.env.ADMIN_PASSWORD || 'change-me',

  // Stripe is only switched on when a secret key is present.
  stripeSecretKey: process.env.STRIPE_SECRET_KEY || '',
  stripeWebhookSecret: process.env.STRIPE_WEBHOOK_SECRET || '',

  // BATCH ORDERING. Each restaurant takes orders in a window (default 60 min).
  // When the window closes the kitchen cooks everything (default 30 min),
  // then drivers pick the whole batch up at once.
  orderWindowMinutes: Number(process.env.ORDER_WINDOW_MINUTES) || 60,
  prepMinutes: Number(process.env.PREP_MINUTES) || 30,
  // ASSUMPTION: one driver carries at most this many stops from a batch.
  maxStopsPerDriver: Number(process.env.MAX_STOPS_PER_DRIVER) || 6,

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

  dbPath: process.env.DB_PATH || './data/app.db',

  // Where per-event restaurant/menu JSON files live.
  eventsDir: process.env.EVENTS_DIR || './data/events',
};

config.stripeEnabled = Boolean(config.stripeSecretKey);

if (config.adminPassword === 'change-me') {
  console.warn('[config] WARNING: ADMIN_PASSWORD is the default "change-me". Set it in .env before going live.');
}

module.exports = config;
