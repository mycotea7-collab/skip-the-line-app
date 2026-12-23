/**
 * orders.js - Order data access and the status state machine.
 *
 * Status flow:
 *   placed -> accepted -> preparing -> out_for_delivery -> delivered
 *      \________\___________\______________\-----------> cancelled
 *
 *   - placed            customer submitted the order (and paid, if Stripe)
 *   - accepted          restaurant accepted it -> a driver is dispatched
 *   - preparing         restaurant is cooking; it can flag "ready for pickup"
 *   - out_for_delivery  driver picked it up
 *   - delivered         driver handed it over (cash collected if pay-on-delivery)
 *   - cancelled         by restaurant/admin (not allowed once out for delivery,
 *                       except by admin)
 */
const crypto = require('crypto');
const { db } = require('./db');
const config = require('./config');
const fulfillment = require('./fulfillment');

const STATUSES = ['placed', 'accepted', 'preparing', 'out_for_delivery', 'delivered', 'cancelled'];

// Which status changes are allowed, and by whom.
const TRANSITIONS = {
  restaurant: {
    placed: ['accepted', 'cancelled'],
    accepted: ['preparing', 'cancelled'],
    preparing: ['cancelled'],
  },
  driver: {
    preparing: ['out_for_delivery'],
    out_for_delivery: ['delivered'],
  },
  admin: {
    placed: ['accepted', 'cancelled'],
    accepted: ['preparing', 'cancelled'],
    preparing: ['out_for_delivery', 'cancelled'],
    out_for_delivery: ['delivered', 'cancelled'],
  },
};

function canTransition(role, from, to) {
  return Boolean(TRANSITIONS[role] && TRANSITIONS[role][from] && TRANSITIONS[role][from].includes(to));
}

function addOrderEvent(orderId, status, note) {
  db.prepare('INSERT INTO order_events (order_id, status, note) VALUES (?, ?, ?)').run(orderId, status, note || null);
}

/**
 * A 4-digit handoff code ("1234") the customer gives the driver at the door.
 * Unique among OPEN orders (not delivered / cancelled), so a code + phone always
 * finds exactly one live order.
 */
function newDeliveryCode() {
  const taken = new Set(db.prepare("SELECT delivery_code FROM orders WHERE delivery_code IS NOT NULL AND status NOT IN ('delivered','cancelled')").all().map((r) => r.delivery_code));
  for (let i = 0; i < 200; i++) {
    const c = String(crypto.randomInt(1000, 10000));
    if (!taken.has(c)) return c;
  }
  for (let n = 1000; n < 10000; n++) if (!taken.has(String(n))) return String(n);
  throw new Error('No free delivery codes (9,000 open orders).');
}

/** Insert a new order. `o` has already been validated & priced. Returns the new row. */
function createOrder(o) {
  const token = crypto.randomBytes(16).toString('hex');
  const deliveryCode = newDeliveryCode();
  const info = db
    .prepare(
      `INSERT INTO orders (public_token, event_id, restaurant_id, restaurant_name, items_json,
         subtotal_cents, delivery_fee_cents, platform_delivery_cut_cents, tax_cents, tax_rate_percent, tax_on,
         tip_cents, tip_driver_cents, tip_restaurant_cents, tip_driver_percent, fulfillment, tip_share_to, total_cents,
         customer_name, customer_phone, lat, lng, location_accuracy_m, location_source, location_updated_at, batch_id, sms_opt_in, campsite, location_note, address_line1, city, zip, notes,
         payment_method, payment_status, delivery_code)
       VALUES (@token, @event_id, @restaurant_id, @restaurant_name, @items_json,
         @subtotal_cents, @delivery_fee_cents, @platform_delivery_cut_cents, @tax_cents, @tax_rate_percent, @tax_on,
         @tip_cents, @tip_driver_cents, @tip_restaurant_cents, @tip_driver_percent, @fulfillment, @tip_share_to, @total_cents,
         @customer_name, @customer_phone, @lat, @lng, @location_accuracy_m, @location_source, @location_updated_at, @batch_id, @sms_opt_in, @campsite, @location_note, @address_line1, @city, @zip, @notes,
         @payment_method, @payment_status, @delivery_code)`
    )
    .run({ ...o, token, delivery_code: deliveryCode, items_json: JSON.stringify(o.items) });
  addOrderEvent(info.lastInsertRowid, 'placed', `Payment: ${o.payment_method}`);
  return getOrder(info.lastInsertRowid);
}

function getOrder(id) {
  const row = db.prepare('SELECT * FROM orders WHERE id = ?').get(id);
  return row ? hydrate(row) : null;
}

/** Cash / Card in app / Card at booth (what staff and receipts show). */
function paymentLabel(o) {
  if (o.payment_method === 'square_card' || o.payment_method === 'stripe') return 'Card in app';
  if (o.payment_method === 'card_booth') return 'Card at booth';
  return 'Cash';
}

function hydrate(row) {
  const mode = fulfillment.fulfillmentOf(row);
  const { square_idempotency_key: _k, ...rest } = row; // internal, never leaves the server
  // Show the restaurant's CURRENT name; the name saved at order time is only a fallback.
  const currentName = row.event_id && row.restaurant_id
    ? require('./events').currentRestaurantName(row.event_id, row.restaurant_id, row.restaurant_name, { orderId: row.id, createdAt: row.created_at })
    : row.restaurant_name;
  return {
    ...rest,
    restaurant_name: currentName,
    restaurant_name_at_order: row.restaurant_name,
    payment_label: paymentLabel(row),
    items: JSON.parse(row.items_json),
    ready_for_pickup: Boolean(row.ready_for_pickup),
    fulfillment: mode,
    tip_share_to: row.tip_share_to || fulfillment.tipShareTo(mode),
    pay_at_counter_cents: fulfillment.counterPayCents(row),
  };
}

function getHistory(id) {
  return db.prepare('SELECT status, note, created_at FROM order_events WHERE order_id = ? ORDER BY id').all(id);
}

/** Change status (caller must check canTransition first). */
function setStatus(id, status, note) {
  if (!STATUSES.includes(status)) throw new Error(`Unknown status ${status}`);
  db.prepare("UPDATE orders SET status = ?, updated_at = datetime('now') WHERE id = ?").run(status, id);
  if (status === 'delivered') db.prepare('UPDATE orders SET delivered_at = ? WHERE id = ?').run(new Date().toISOString(), id);
  if (status === 'out_for_delivery') {
    const row = db.prepare('SELECT picked_up_at FROM orders WHERE id = ?').get(id);
    if (row && !row.picked_up_at) db.prepare('UPDATE orders SET picked_up_at = ? WHERE id = ?').run(new Date().toISOString(), id);
  }
  addOrderEvent(id, status, note);
  return getOrder(id);
}

/**
 * The 4 steps the customer sees:
 *   ordered     placed / accepted (the window is still collecting orders)
 *   being_made  the kitchen is cooking
 *   on_the_way  the driver has picked the food up and is coming (picked up + on the way are one step)
 *   delivered   handed over (driver typed the customer's code)
 */
const STAGES = ['ordered', 'being_made', 'on_the_way', 'delivered'];
function stage(order) {
  if (order.status === 'cancelled') return 'cancelled';
  if (order.status === 'delivered') return 'delivered';
  if (order.status === 'out_for_delivery') return 'on_the_way';
  if (order.status === 'preparing') return 'being_made';
  return 'ordered';
}

/**
 * Labels for the 4 steps on the customer tracking page (same grouping as stage()):
 *   Ordered                    placed / accepted
 *   Being made                 preparing
 *   Picked up and on the way   out_for_delivery (picked up and on the way are one step)
 *   Delivered                  delivered
 */
const TRACK_STEPS = [
  ['ordered', 'Ordered'],
  ['being_made', 'Being made'],
  ['on_the_way', 'Picked up and on the way'],
  ['delivered', 'Delivered'],
];
function trackProgress(order) {
  const s = stage(order);
  return s === 'cancelled' ? -1 : STAGES.indexOf(s);
}

/** The platform's share of this order's delivery fee (from the checkout snapshot when present). */
function platformCutCents(o) {
  const fee = o.delivery_fee_cents || 0;
  if (o.platform_delivery_cut_cents != null && o.platform_delivery_cut_cents !== '') {
    return Math.min(fee, Math.max(0, Number(o.platform_delivery_cut_cents) || 0));
  }
  // Very old rows with no snapshot: historical default was $4 of a $10 fee.
  return Math.min(fee, 400);
}
/** The driver's share of this order's delivery fee (fee minus the platform cut). */
const driverFeeCents = (o) => (o.delivery_fee_cents || 0) - platformCutCents(o);
/** Driver payout for one order: their share of the $10 fee ($4 by default) + 50% of the in-app tip. */
const driverPayoutCents = (o) => driverFeeCents(o) + (o.tip_driver_cents || 0);

/** What the customer is allowed to see (no internal ids/tokens of others). */
function publicView(order) {
  let driver = null;
  if (order.driver_id) {
    const d = db.prepare('SELECT name FROM drivers WHERE id = ?').get(order.driver_id);
    driver = d ? { first_name: String(d.name).split(' ')[0] } : null;
  }
  return {
    id: order.id,
    status: order.status,
    stage: stage(order),
    progress: trackProgress(order),
    steps: TRACK_STEPS.map(([key, label]) => ({ key, label })),
    delivery_code: order.delivery_code, // shown ONLY to the customer (never in driver views)
    on_the_way_at: order.on_the_way_at,
    picked_up_at: order.picked_up_at,
    delivered_at: order.delivered_at,
    ready_for_pickup: order.ready_for_pickup,
    restaurant_id: order.restaurant_id,
    restaurant_name: order.restaurant_name,
    items: order.items,
    subtotal_cents: order.subtotal_cents,
    delivery_fee_cents: order.delivery_fee_cents,
    tax_cents: order.tax_cents,
    tax_rate_percent: order.tax_rate_percent,
    tax_on: order.tax_on,
    tip_cents: order.tip_cents,
    tip_driver_cents: order.tip_driver_cents,
    tip_restaurant_cents: order.tip_restaurant_cents,
    tip_driver_percent: order.tip_driver_percent,
    fulfillment: order.fulfillment,
    tip_share_to: order.tip_share_to,
    pay_at_counter_cents: order.pay_at_counter_cents,
    total_cents: order.total_cents,
    payment_method: order.payment_method,
    payment_status: order.payment_status,
    payment_label: order.payment_label,
    campsite: order.campsite,
    location_note: order.location_note,
    lat: order.location_purged_at ? null : order.lat, // blanked after gps_retention_hours
    lng: order.location_purged_at ? null : order.lng,
    location_accuracy_m: order.location_accuracy_m,
    location_source: order.location_source,
    location_updated_at: order.location_updated_at,
    // Live tracking stays on until the order is delivered or cancelled.
    can_update_location: !['delivered', 'cancelled'].includes(order.status),
    batch: order.batch_id ? require('./db').db.prepare('SELECT closes_at, pickup_at, status FROM batches WHERE id = ?').get(order.batch_id) : null,
    route_seq: order.route_seq,
    driver,
    created_at: order.created_at,
    updated_at: order.updated_at,
    history: getHistory(order.id).map((h) => ({ status: h.status, at: h.created_at })),
  };
}

module.exports = {
  STAGES,
  stage, trackProgress, TRACK_STEPS,
  driverPayoutCents,
  driverFeeCents,
  platformCutCents,
  newDeliveryCode,
  STATUSES,
  canTransition,
  addOrderEvent,
  createOrder,
  getOrder,
  hydrate,
  paymentLabel,
  getHistory,
  setStatus,
  publicView,
};
