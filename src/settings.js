/**
 * settings.js - Live organizer settings (fee, splits, tax, caps).
 *
 * Env vars in config.js are the defaults only. Values live in the settings
 * table and can be changed from the admin Settings screen. On a fresh
 * database (and after a Render free-plan wipe) we seed the table from env.
 * Changes apply to NEW orders; each order stores the numbers used at checkout.
 */
const config = require('./config');
const { db, getSetting, setSetting } = require('./db');

const PREFIX = 'app.';

function envTaxPercent() {
  const n = Number.parseFloat(process.env.TAX_RATE);
  if (!Number.isFinite(n) || n <= 0) return 0;
  // Allow either 0.07 or 7 to mean 7%.
  return Math.min(100, n <= 1 ? Math.round(n * 10000) / 100 : n);
}

function defaultsFromEnv() {
  return {
    delivery_fee_cents: config.deliveryFeeCents,
    platform_delivery_cut_cents: config.platformDeliveryCutCents,
    tip_driver_percent: config.tipDriverPercent,
    tax_rate_percent: envTaxPercent(),
    tax_on: 'food',
    max_stops_per_driver: config.maxStopsPerDriver,
    hourly_order_cap: config.hourlyOrderCap,
    tip_percents: Array.isArray(config.tipPercents) && config.tipPercents.length ? config.tipPercents.slice() : [10, 20, 30],
  };
}

function encode(v) {
  return Array.isArray(v) ? JSON.stringify(v) : String(v);
}

function readRaw(key, fallback) {
  const raw = getSetting(PREFIX + key);
  return raw == null ? fallback : raw;
}

function readInt(key, fallback, min, max) {
  const n = Number.parseInt(readRaw(key, fallback), 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function readNum(key, fallback, min, max) {
  const n = Number.parseFloat(readRaw(key, fallback));
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function readPercents(key, fallback) {
  const raw = readRaw(key, null);
  if (raw == null) return fallback.slice();
  try {
    const arr = JSON.parse(raw);
    if (!Array.isArray(arr)) return fallback.slice();
    const cleaned = arr.map((x) => Math.round(Number(x))).filter((n) => n >= 1 && n <= 100);
    return cleaned.length ? cleaned : fallback.slice();
  } catch {
    return fallback.slice();
  }
}

let cache = null;

function live() {
  if (cache) return cache;
  const d = defaultsFromEnv();
  const fee = readInt('delivery_fee_cents', d.delivery_fee_cents, 0, 10000);
  let cut = readInt('platform_delivery_cut_cents', d.platform_delivery_cut_cents, 0, 10000);
  if (cut > fee) cut = fee;
  const tipDriver = readInt('tip_driver_percent', d.tip_driver_percent, 0, 100);
  const taxOnRaw = String(readRaw('tax_on', d.tax_on) || 'food').toLowerCase();
  const tax_on = taxOnRaw === 'food_and_delivery' ? 'food_and_delivery' : 'food';
  cache = {
    delivery_fee_cents: fee,
    platform_delivery_cut_cents: cut,
    driver_delivery_share_cents: fee - cut,
    tip_driver_percent: tipDriver,
    tip_restaurant_percent: 100 - tipDriver,
    tax_rate_percent: readNum('tax_rate_percent', d.tax_rate_percent, 0, 100),
    tax_on,
    max_stops_per_driver: readInt('max_stops_per_driver', d.max_stops_per_driver, 1, 50),
    hourly_order_cap: readInt('hourly_order_cap', d.hourly_order_cap, 1, 200),
    tip_percents: readPercents('tip_percents', d.tip_percents),
  };
  return cache;
}

function invalidate() { cache = null; }

function seedFromEnv() {
  const d = defaultsFromEnv();
  const tx = db.transaction(() => {
    Object.keys(d).forEach((k) => {
      if (getSetting(PREFIX + k) == null) setSetting(PREFIX + k, encode(d[k]));
    });
  });
  tx();
  invalidate();
  // Snapshot today's settings onto older orders that predate these columns,
  // so a later settings change does not rewrite their payouts.
  const cur = live();
  db.prepare(
    `UPDATE orders SET
       platform_delivery_cut_cents = COALESCE(platform_delivery_cut_cents, ?),
       tip_driver_percent = COALESCE(tip_driver_percent, ?),
       tax_rate_percent = COALESCE(tax_rate_percent, ?),
       tax_on = COALESCE(tax_on, ?)
     WHERE platform_delivery_cut_cents IS NULL OR tip_driver_percent IS NULL`
  ).run(cur.platform_delivery_cut_cents, cur.tip_driver_percent, cur.tax_rate_percent, cur.tax_on);
}

function asPublic(extra) {
  const s = live();
  return { ...s, ...extra };
}

function fail(msg, status) {
  const e = new Error(msg);
  e.status = status || 400;
  return e;
}

/**
 * Validate and normalize a PATCH/PUT body. Missing fields keep current values.
 * Delivery split: if one side is sent, the other is fee minus that side.
 * Tip split: driver + restaurant must equal 100; if only one is sent, the other fills in.
 */
function normalize(body) {
  const cur = live();
  const b = body && typeof body === 'object' ? body : {};
  const dollars = (v) => {
    if (v == null || v === '') return null;
    if (typeof v === 'string' && v.trim().endsWith('%')) return null;
    const n = Number(v);
    if (!Number.isFinite(n)) return null;
    // Allow dollars (10 or 10.00) or already-cents integers when clearly cents (>= 100 and an int for fee fields we handle separately)
    return n;
  };

  let fee = cur.delivery_fee_cents;
  if (b.delivery_fee_cents != null) {
    const n = Number(b.delivery_fee_cents);
    if (!Number.isFinite(n) || n < 0 || n > 10000 || !Number.isInteger(n)) throw fail('Delivery fee must be between $0 and $100.');
    fee = n;
  } else if (b.delivery_fee != null) {
    const n = dollars(b.delivery_fee);
    if (n == null || n < 0 || n > 100) throw fail('Delivery fee must be between $0 and $100.');
    fee = Math.round(n * 100);
  }

  let cut = cur.platform_delivery_cut_cents;
  const toCents = (centsVal, dollarsVal) => {
    if (centsVal != null && centsVal !== '') {
      const n = Number(centsVal);
      if (!Number.isInteger(n)) throw fail('Fee shares must be whole cents.');
      return n;
    }
    if (dollarsVal != null && dollarsVal !== '') {
      const n = Number(dollarsVal);
      if (!Number.isFinite(n)) throw fail('Fee shares must be a dollar amount.');
      return Math.round(n * 100);
    }
    return null;
  };
  const cutIn = toCents(b.platform_delivery_cut_cents, b.platform_cut != null ? b.platform_cut : b.business_share);
  const drvIn = toCents(b.driver_delivery_share_cents, b.driver_share);

  let driverShare;
  if (cutIn != null && drvIn != null) {
    if (cutIn + drvIn !== fee) throw fail('The driver share and the business share must add up to the delivery fee.');
    if (cutIn < 0 || drvIn < 0) throw fail('Fee shares cannot be negative.');
    cut = cutIn;
    driverShare = drvIn;
  } else if (cutIn != null) {
    if (cutIn < 0 || cutIn > fee) throw fail('The business share has to be between $0 and the delivery fee.');
    cut = cutIn;
    driverShare = fee - cut;
  } else if (drvIn != null) {
    if (drvIn < 0 || drvIn > fee) throw fail('The driver share has to be between $0 and the delivery fee.');
    driverShare = drvIn;
    cut = fee - driverShare;
  } else {
    // Fee changed: keep the driver share when possible, shrink it if the fee is now smaller.
    driverShare = Math.min(cur.driver_delivery_share_cents, fee);
    cut = fee - driverShare;
  }

  let tipDriver = cur.tip_driver_percent;
  if (b.tip_driver_percent != null || b.tip_restaurant_percent != null) {
    if (b.tip_driver_percent != null && b.tip_restaurant_percent != null) {
      const td = Number(b.tip_driver_percent);
      const tr = Number(b.tip_restaurant_percent);
      if (!Number.isFinite(td) || !Number.isFinite(tr) || td + tr !== 100 || td < 0 || tr < 0 || td > 100 || tr > 100) {
        throw fail('The tip split has to add up to 100%.');
      }
      if (!Number.isInteger(td) || !Number.isInteger(tr)) throw fail('Use whole percents for the tip split.');
      tipDriver = td;
    } else if (b.tip_driver_percent != null) {
      const td = Number(b.tip_driver_percent);
      if (!Number.isInteger(td) || td < 0 || td > 100) throw fail('The driver tip share must be a whole number from 0 to 100.');
      tipDriver = td;
    } else {
      const tr = Number(b.tip_restaurant_percent);
      if (!Number.isInteger(tr) || tr < 0 || tr > 100) throw fail('The restaurant tip share must be a whole number from 0 to 100.');
      tipDriver = 100 - tr;
    }
  }

  let taxPct = cur.tax_rate_percent;
  if (b.tax_rate_percent != null) {
    const n = Number(b.tax_rate_percent);
    if (!Number.isFinite(n) || n < 0 || n > 100) throw fail('The tax rate must be between 0 and 100%.');
    taxPct = Math.round(n * 1000) / 1000;
  } else if (b.tax_rate != null) {
    // Accept a fraction (0.07) or a percent (7).
    const n = Number(b.tax_rate);
    if (!Number.isFinite(n) || n < 0) throw fail('The tax rate must be between 0 and 100%.');
    taxPct = n <= 1 ? Math.round(n * 100000) / 1000 : Math.round(n * 1000) / 1000;
    if (taxPct > 100) throw fail('The tax rate must be between 0 and 100%.');
  }
  let tax_on = cur.tax_on;
  if (b.tax_on != null) {
    const v = String(b.tax_on).toLowerCase();
    if (v !== 'food' && v !== 'food_and_delivery') throw fail('Tax can apply to food only, or to food plus the delivery fee.');
    tax_on = v;
  }

  let maxStops = cur.max_stops_per_driver;
  if (b.max_stops_per_driver != null) {
    const n = Number(b.max_stops_per_driver);
    if (!Number.isInteger(n) || n < 1 || n > 50) throw fail('Max stops per driver must be between 1 and 50.');
    maxStops = n;
  }
  let cap = cur.hourly_order_cap;
  if (b.hourly_order_cap != null) {
    const n = Number(b.hourly_order_cap);
    if (!Number.isInteger(n) || n < 1 || n > 200) throw fail('The per-window cap must be between 1 and 200.');
    cap = n;
  }

  let tipPercents = cur.tip_percents;
  if (b.tip_percents != null) {
    if (!Array.isArray(b.tip_percents) || !b.tip_percents.length || b.tip_percents.length > 5) {
      throw fail('Set 1 to 5 tip button percents (for example 10, 20, 30).');
    }
    const cleaned = b.tip_percents.map((x) => Math.round(Number(x)));
    if (cleaned.some((n) => !Number.isInteger(n) || n < 1 || n > 100)) throw fail('Each tip button must be a whole percent from 1 to 100.');
    tipPercents = cleaned;
  }

  return {
    delivery_fee_cents: fee,
    platform_delivery_cut_cents: cut,
    driver_delivery_share_cents: fee - cut,
    tip_driver_percent: tipDriver,
    tip_restaurant_percent: 100 - tipDriver,
    tax_rate_percent: taxPct,
    tax_on,
    max_stops_per_driver: maxStops,
    hourly_order_cap: cap,
    tip_percents: tipPercents,
  };
}

function save(body) {
  const next = normalize(body);
  const tx = db.transaction(() => {
    setSetting(PREFIX + 'delivery_fee_cents', String(next.delivery_fee_cents));
    setSetting(PREFIX + 'platform_delivery_cut_cents', String(next.platform_delivery_cut_cents));
    setSetting(PREFIX + 'tip_driver_percent', String(next.tip_driver_percent));
    setSetting(PREFIX + 'tax_rate_percent', String(next.tax_rate_percent));
    setSetting(PREFIX + 'tax_on', next.tax_on);
    setSetting(PREFIX + 'max_stops_per_driver', String(next.max_stops_per_driver));
    setSetting(PREFIX + 'hourly_order_cap', String(next.hourly_order_cap));
    setSetting(PREFIX + 'tip_percents', JSON.stringify(next.tip_percents));
  });
  tx();
  invalidate();
  return live();
}

module.exports = {
  defaultsFromEnv,
  seedFromEnv,
  live,
  invalidate,
  asPublic,
  normalize,
  save,
};
