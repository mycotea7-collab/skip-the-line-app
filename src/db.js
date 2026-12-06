/**
 * db.js - SQLite database (better-sqlite3, synchronous and simple).
 * Creates tables on first run. The database file is git-ignored.
 *
 * Tables:
 *   settings  - key/value (e.g. which event is active this weekend)
 *   drivers   - delivery drivers and whether they are on shift
 *   orders    - every customer order, with a snapshot of the items/prices
 *               at the time of ordering (menus change every weekend, so the
 *               order must not depend on the current menu file)
 *   order_events - status history / audit log for each order
 */
const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');
const config = require('./config');

fs.mkdirSync(path.dirname(path.resolve(config.dbPath)), { recursive: true });

const db = new Database(config.dbPath);
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

db.exec(`
  CREATE TABLE IF NOT EXISTS settings (
    key   TEXT PRIMARY KEY,
    value TEXT
  );

  CREATE TABLE IF NOT EXISTS drivers (
    id               INTEGER PRIMARY KEY AUTOINCREMENT,
    name             TEXT NOT NULL,
    phone            TEXT,
    is_available     INTEGER NOT NULL DEFAULT 1,   -- 1 = on shift
    last_assigned_at TEXT,                         -- for round-robin tie-breaks
    lat              REAL,                         -- last GPS position shared from driver.html
    lng              REAL,
    location_at      TEXT,
    token            TEXT UNIQUE,                  -- secret in the driver's QR link
    code             TEXT UNIQUE,                  -- short login code, e.g. D7K2QP
    created_at       TEXT NOT NULL DEFAULT (datetime('now'))
  );

  -- One batch = one restaurant's order window. Orders collect while it is
  -- 'open'; at closes_at it becomes 'cooking'; drivers pick up at pickup_at.
  CREATE TABLE IF NOT EXISTS batches (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    event_id        TEXT NOT NULL,
    restaurant_id   TEXT NOT NULL,
    restaurant_name TEXT NOT NULL,
    opens_at        TEXT NOT NULL,               -- ISO timestamps (UTC)
    closes_at       TEXT NOT NULL,
    pickup_at       TEXT NOT NULL,
    status          TEXT NOT NULL DEFAULT 'open', -- upcoming (pre-orders) | open | cooking | ready | out | done
    route_notes     TEXT                          -- how the stop order was chosen (planner / AI)
  );

  CREATE TABLE IF NOT EXISTS orders (
    id               INTEGER PRIMARY KEY AUTOINCREMENT,
    public_token     TEXT NOT NULL,               -- secret for the customer status link
    event_id         TEXT NOT NULL,
    restaurant_id    TEXT NOT NULL,               -- restaurant id within the event file
    restaurant_name  TEXT NOT NULL,               -- snapshot at order time
    items_json       TEXT NOT NULL,               -- [{id,name,unit_price_cents,qty,line_total_cents}]
    subtotal_cents   INTEGER NOT NULL,
    delivery_fee_cents INTEGER NOT NULL,
    tax_cents        INTEGER NOT NULL,
    tip_cents        INTEGER NOT NULL DEFAULT 0,  -- full tip the customer left
    tip_driver_cents INTEGER NOT NULL DEFAULT 0,  -- driver's share (TIP_DRIVER_PERCENT, default 50%)
    tip_restaurant_cents INTEGER NOT NULL DEFAULT 0, -- restaurant's share (the rest, default 30%)
    total_cents      INTEGER NOT NULL,            -- subtotal + delivery fee + tax + tip
    customer_name    TEXT NOT NULL,
    customer_phone   TEXT NOT NULL,
    lat              REAL NOT NULL,               -- REQUIRED delivery pin (GPS or dropped on the map)
    lng              REAL NOT NULL,
    location_accuracy_m REAL,                     -- GPS accuracy in metres (null if pin was placed by hand)
    location_source  TEXT,                        -- 'gps' | 'pin'
    location_updated_at TEXT,
    batch_id         INTEGER REFERENCES batches(id),
    route_seq        INTEGER,                     -- stop number in the driver's route (1 = first)
    campsite         TEXT,                        -- festival campsite / site number
    location_note    TEXT,                        -- e.g. "green tent next to the water station"
    address_line1    TEXT,                        -- optional street address (off-site deliveries)
    city             TEXT,
    zip              TEXT,                        -- only checked when ZONE_CHECK=on
    notes            TEXT,
    sms_opt_in       INTEGER NOT NULL DEFAULT 1,  -- customer agreed to text updates (checkbox at checkout)
    eta_at           TEXT,                        -- last ETA we TEXTED the customer (ISO)
    eta_stop         INTEGER,                     -- stop # in that text
    close_alert_sent INTEGER NOT NULL DEFAULT 0,  -- "driver is close" text already sent (once per order)
    payment_method   TEXT NOT NULL,               -- 'stripe' | 'pay_on_delivery'
    payment_status   TEXT NOT NULL,               -- 'awaiting_payment' | 'paid' | 'due_on_delivery'
    stripe_session_id TEXT,
    status           TEXT NOT NULL DEFAULT 'placed',
    ready_for_pickup INTEGER NOT NULL DEFAULT 0,  -- restaurant pressed "ready"
    driver_id        INTEGER REFERENCES drivers(id),
    created_at       TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at       TEXT NOT NULL DEFAULT (datetime('now'))
  );

  -- Secret tokens for restaurant QR codes. Whoever has the token can edit that
  -- restaurant's name/menu (setup.html) and see its dashboard - no password.
  CREATE TABLE IF NOT EXISTS restaurant_tokens (
    token         TEXT PRIMARY KEY,
    event_id      TEXT NOT NULL,
    restaurant_id TEXT NOT NULL,
    code          TEXT UNIQUE,                    -- short login code, e.g. R4M9XT
    created_at    TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE (event_id, restaurant_id)
  );

  -- Every customer text (sent or dry-run), shown per order on the admin page.
  CREATE TABLE IF NOT EXISTS notifications (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    order_id   INTEGER NOT NULL REFERENCES orders(id),
    kind       TEXT NOT NULL,                    -- pickup | eta_update | close | location
    to_phone   TEXT NOT NULL,
    body       TEXT NOT NULL,
    status     TEXT NOT NULL,                    -- dry_run | sent | failed
    error      TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS order_events (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    order_id   INTEGER NOT NULL REFERENCES orders(id),
    status     TEXT NOT NULL,
    note       TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE INDEX IF NOT EXISTS idx_orders_rest   ON orders(event_id, restaurant_id);
  CREATE INDEX IF NOT EXISTS idx_orders_driver ON orders(driver_id);
  CREATE INDEX IF NOT EXISTS idx_orders_batch  ON orders(batch_id);
  CREATE INDEX IF NOT EXISTS idx_batches_rest  ON batches(event_id, restaurant_id, status);
`);

// Upgrade databases created by older versions (adds columns if missing).
function addColumn(table, column, type) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
  if (!cols.includes(column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
}
addColumn('drivers', 'token', 'TEXT');
addColumn('drivers', 'code', 'TEXT');
addColumn('restaurant_tokens', 'code', 'TEXT');
// v3: 4-digit handoff code, driver step times, driver "Today's run" restaurant.
addColumn('orders', 'delivery_code', 'TEXT');        // 4 digits, unique among open orders; customer gives it to the driver
addColumn('orders', 'driver_accepted_at', 'TEXT');   // driver tapped "Accept"
addColumn('orders', 'on_the_way_at', 'TEXT');        // driver tapped "On the way" (heading to this stop)
addColumn('orders', 'picked_up_at', 'TEXT');         // driver marked the batch/order picked up
addColumn('orders', 'delivered_at', 'TEXT');         // handoff confirmed with the code
addColumn('drivers', 'run_restaurant_id', 'TEXT');   // "Today's run": the one restaurant this driver works (NULL = any)
addColumn('drivers', 'is_active', 'INTEGER DEFAULT 1'); // 1 = can log in; 0 = deactivated
// Snapshot of the fee/tax/tip rules used at checkout so later settings changes
// do not rewrite payouts on older orders.
addColumn('orders', 'platform_delivery_cut_cents', 'INTEGER');
addColumn('orders', 'tip_driver_percent', 'INTEGER');
addColumn('orders', 'tax_rate_percent', 'REAL');
addColumn('orders', 'tax_on', 'TEXT');
// Snapshot of partner vs in-person, and who gets the non-driver tip share.
addColumn('orders', 'fulfillment', 'TEXT');
addColumn('orders', 'tip_share_to', 'TEXT');
// Square card payments (in-app Payments API, or "paid by card at booth" via Tap to Pay).
addColumn('orders', 'square_payment_id', 'TEXT');
addColumn('orders', 'square_receipt_url', 'TEXT');
addColumn('orders', 'square_reference', 'TEXT');       // booth: optional receipt / reference typed in
addColumn('orders', 'square_idempotency_key', 'TEXT'); // internal, never sent to a client
addColumn('orders', 'square_card', 'TEXT');            // "VISA ..1234" (brand + last 4 only)
addColumn('orders', 'square_fee_cents', 'INTEGER');    // ESTIMATE, admin only
addColumn('orders', 'paid_at', 'TEXT');
addColumn('orders', 'refunded_cents', 'INTEGER DEFAULT 0');
addColumn('orders', 'square_refund_id', 'TEXT');
// t168: GPS privacy (coordinates blanked after gps_retention_hours) and per-event drivers.
addColumn('orders', 'location_purged_at', 'TEXT');
addColumn('drivers', 'event_id', 'TEXT');               // event this driver works (NULL = any event)
db.exec('CREATE INDEX IF NOT EXISTS idx_orders_code ON orders(delivery_code)');

/** Read a setting (returns null if missing). */
function getSetting(key) {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
  return row ? row.value : null;
}

/** Create or overwrite a setting. */
function setSetting(key, value) {
  db.prepare(
    'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
  ).run(key, value);
}

module.exports = { db, getSetting, setSetting };
