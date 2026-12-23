/**
 * routes/restaurant.js - Restaurant dashboard API.
 * Access: admin password, or the restaurant's QR token (own restaurant only).
 *
 *   GET  /api/restaurant/:rid/dashboard          time slots (order windows) with orders, prep list, totals
 *   POST /api/restaurant/:rid/window/open        open a 1-hour order window now
 *   POST /api/restaurant/:rid/batches/:bid/close close the window early -> cooking (30-min prep timer starts)
 *   POST /api/restaurant/:rid/batches/:bid/ready "Batch ready" -> drivers can pick up
 *   POST /api/restaurant/:rid/orders/:oid/cancel cancel one order (before pickup)
 *   PUT  /api/restaurant/:rid/menu               { menu }   add / edit items + prices, sold-out per item
 *   POST /api/restaurant/:rid/sales              { paused } "Stop taking orders" (cap off sales) / resume
 *   PUT  /api/restaurant/:rid/profile            { name, tagline, cuisine, hourly_cap, hours, image, lat, lng }  (window times: organizer only)  rename / orders-per-hour limit / opening hours
 *   GET  /api/restaurant/:rid/sales              items sold + dollars per day (to settle up with the owner)
 */
const express = require('express');
const config = require('../config');
const settings = require('../settings');
const { db } = require('../db');
const events = require('../events');
const batches = require('../batches');
const orders = require('../orders');
const dispatch = require('../dispatch');
const demoSeed = require('../demoSeed');
const { validateLogo } = require('../logo');

const router = express.Router();

const STATUS_LABEL = { upcoming: 'Upcoming - pre-orders', open: 'Open - taking orders', cooking: 'Cooking', ready: 'Ready for pickup', out: 'Picked up', done: 'Delivered' };

/** Resolve which event/restaurant this request may touch, or send an error. */
function scope(req, res) {
  const rid = String(req.params.rid);
  const eventId = req.restaurantScope ? req.restaurantScope.event_id : events.getActiveEventId();
  if (req.restaurantScope && req.restaurantScope.restaurant_id !== rid) {
    res.status(403).json({ error: 'This link only opens its own restaurant.' });
    return null;
  }
  const r = eventId && events.getRestaurant(eventId, rid);
  if (!r) {
    res.status(404).json({ error: 'Restaurant not found in this event.' });
    return null;
  }
  return { eventId, rid, r };
}

/** Load a batch and make sure it belongs to this restaurant. */
function ownBatch(s, bid, res) {
  const b = batches.getBatch(Number(bid));
  if (!b || b.event_id !== s.eventId || b.restaurant_id !== s.rid || events.isBatchBeforeWipe(s.r, b)) {
    res.status(404).json({ error: 'Time slot not found.' });
    return null;
  }
  return b;
}

router.get('/:rid/dashboard', (req, res) => {
  const s = scope(req, res);
  if (!s) return;
  batches.tick(); // make sure statuses are current
  const slots = batches.listForRestaurant(s.eventId, s.rid, s.r).map((b) => {
    const list = db
      .prepare(
        `SELECT o.*, d.name AS driver_name FROM orders o LEFT JOIN drivers d ON d.id = o.driver_id
         WHERE o.batch_id = ? AND o.payment_status != 'awaiting_payment' ORDER BY o.id`
      )
      .all(b.id)
      .filter((o) => !events.isOrderBeforeWipe(s.r, o))
      .map(orders.hydrate);
    // Aggregated prep list: item x total qty across the slot, with special-request notes.
    const prep = {};
    list.filter((o) => o.status !== 'cancelled').forEach((o) => o.items.forEach((i) => {
      // Same item with different options is a different thing to make: "Burger · Size: Large, + Bacon".
      const pname = i.name + ((i.options || []).length ? ' · ' + i.options.map((x) => x.label).join(', ') : '');
      const row = prep[pname] || (prep[pname] = { qty: 0, notes: [] });
      row.qty += i.qty;
      if (i.note) row.notes.push({ qty: i.qty, note: i.note, order_id: o.id });
    }));
    return {
      ...b,
      status_label: STATUS_LABEL[b.status] || b.status,
      prep_list: Object.entries(prep).map(([name, row]) => ({ name, qty: row.qty, notes: row.notes })).sort((a, z) => z.qty - a.qty),
      orders: list.map((o) => ({
        id: o.id, status: o.status, items: o.items, notes: o.notes, customer_name: o.customer_name,
        customer_phone: o.customer_phone, address_line1: o.address_line1, city: o.city, zip: o.zip,
        campsite: o.campsite, location_note: o.location_note, restaurant_name: s.r.name || o.restaurant_name,
        subtotal_cents: o.subtotal_cents, tax_cents: o.tax_cents, tax_rate_percent: o.tax_rate_percent,
        delivery_fee_cents: o.delivery_fee_cents, tip_cents: o.tip_cents, tip_restaurant_cents: o.tip_restaurant_cents,
        total_cents: o.total_cents, payment_method: o.payment_method, payment_status: o.payment_status,
        payment_label: o.payment_label, square_payment_id: o.square_payment_id || null, square_reference: o.square_reference || null,
        driver_name: o.driver_name, route_seq: o.route_seq, created_at: o.created_at, stage: orders.stage(o),
        picked_up_at: o.picked_up_at || null, on_the_way_at: o.on_the_way_at || null,
        ready_for_pickup: Boolean(o.ready_for_pickup),
      })),
    };
  });
  const minOrderId = Number.isFinite(s.r.wiped_order_id) ? s.r.wiped_order_id : 0;
  const tips = db
    .prepare("SELECT COALESCE(SUM(tip_restaurant_cents), 0) AS earned_cents FROM orders WHERE event_id = ? AND restaurant_id = ? AND id > ? AND status = 'delivered'")
    .get(s.eventId, s.rid, minOrderId);
  res.json({
    event_id: s.eventId,
    restaurant: { id: s.r.id, name: s.r.name, tagline: s.r.tagline || '', cuisine: s.r.cuisine || '', hourly_cap: batches.hourlyCap(s.r), window_offset: batches.windowOffset(s.r), hours: s.r.hours || null, hours_open: events.hoursState(s.r).open, logo_text: s.r.logo_text || '', listed: events.isListed(s.r), paused: Boolean(s.r.paused), menu: s.r.menu, image: s.r.image || '', lat: Number.isFinite(s.r.lat) ? s.r.lat : null, lng: Number.isFinite(s.r.lng) ? s.r.lng : null, demo: demoSeed.looksLikeDemo(s.r), sample_ids: demoSeed.untouchedSampleIds(s.r, s.r.menu) },
    event_location: (events.loadEvent(s.eventId) || {}).location || null,
    window_minutes: batches.windowMinutes(s.r),
    prep_minutes: batches.prepMinutes(s.r),
    tip_restaurant_percent: settings.live().tip_restaurant_percent,
    next_window: batches.nextScheduled(s.r),
    slots,
    tips,
    server_time: new Date().toISOString(),
  });
});

router.post('/:rid/window/open', (req, res, next) => {
  const s = scope(req, res);
  if (!s) return;
  try {
    res.status(201).json(batches.openWindow(s.eventId, s.rid));
  } catch (e) {
    next(e);
  }
});

router.post('/:rid/batches/:bid/close', async (req, res, next) => {
  const s = scope(req, res);
  const b = s && ownBatch(s, req.params.bid, res);
  if (!b) return;
  if (b.status !== 'open') return res.status(409).json({ error: 'This window is already closed.' });
  try {
    const closed = batches.closeWindow(b.id);
    await dispatch.dispatchBatch(closed.id);
    res.json(batches.getBatch(closed.id) || closed);
  } catch (e) { next(e); }
});

router.post('/:rid/batches/:bid/ready', async (req, res, next) => {
  const s = scope(req, res);
  const b = s && ownBatch(s, req.params.bid, res);
  if (!b) return;
  try {
    const ready = batches.markReady(b.id);
    await dispatch.dispatchPending();
    res.json(batches.getBatch(ready.id) || ready);
  } catch (e) {
    next(e);
  }
});

router.post('/:rid/orders/:oid/ready', async (req, res, next) => {
  const s = scope(req, res);
  if (!s) return;
  const id = Number(req.params.oid);
  const o = orders.getOrder(id);
  if (!o || o.event_id !== s.eventId || o.restaurant_id !== s.rid || events.isOrderBeforeWipe(s.r, o)) return res.status(404).json({ error: 'Order not found.' });
  const ready = !(req.body && req.body.ready === false);
  try {
    const batch = batches.setOrderReady(id, ready);
    if (batch && batch.status === 'ready') await dispatch.dispatchPending();
    const fresh = orders.getOrder(id);
    res.json({ id, ready_for_pickup: Boolean(fresh && fresh.ready_for_pickup), batch_status: batch && batch.status, batch });
  } catch (e) { next(e); }
});

router.post('/:rid/orders/:oid/cancel', (req, res) => {
  const s = scope(req, res);
  if (!s) return;
  const o = orders.getOrder(Number(req.params.oid));
  if (!o || o.event_id !== s.eventId || o.restaurant_id !== s.rid || events.isOrderBeforeWipe(s.r, o)) return res.status(404).json({ error: 'Order not found.' });
  if (!orders.canTransition('restaurant', o.status, 'cancelled')) return res.status(409).json({ error: `Cannot cancel an order that is ${o.status}.` });
  res.json(orders.setStatus(o.id, 'cancelled', 'by restaurant'));
});

/** Remove the untouched stock sample items (only those), after the owner confirmed in the page. */
router.post('/:rid/menu/remove-samples', (req, res) => {
  const s = scope(req, res);
  if (!s) return;
  try {
    const { menu, removed } = demoSeed.menuWithoutSamples(s.r, s.r.menu || []);
    const saved = removed ? events.updateRestaurant(s.eventId, s.rid, { menu, demo_seeded: false }) : s.r;
    res.json({ removed, menu: saved.menu, listed: events.isListed(saved), sample_ids: demoSeed.untouchedSampleIds(saved, saved.menu) });
  } catch (e) {
    res.status(e.status || 400).json({ error: e.errors ? e.errors.join(' ') : e.message });
  }
});

/** Edit the menu right from the dashboard (same rules as the setup page). */
router.put('/:rid/menu', (req, res) => {
  const s = scope(req, res);
  if (!s) return;
  try {
    // Nothing is ever dropped implicitly: the menu saved is exactly the menu sent.
    // Sample items go only through POST /menu/remove-samples.
    const menu = events.normaliseMenu(req.body && req.body.menu);
    // The first-run wizard sends replace:true (it replaces the whole menu). If that would drop real items that are not
    // untouched samples and that are not in the new list, refuse unless the owner explicitly confirmed (confirm_drop:true).
    if (req.body && req.body.replace === true && req.body.confirm_drop !== true) {
      const sent = new Set(menu.map((m) => m.id));
      const samples = new Set(demoSeed.untouchedSampleIds(s.r, s.r.menu || []));
      const dropped = (s.r.menu || []).filter((m) => !sent.has(m.id) && !samples.has(m.id));
      if (dropped.length) {
        return res.status(409).json({
          error: `Saving would remove ${dropped.length} item${dropped.length === 1 ? '' : 's'} that ${dropped.length === 1 ? 'is' : 'are'} on your menu now: ${dropped.map((m) => m.name).join(', ')}. Confirm to remove ${dropped.length === 1 ? 'it' : 'them'}, or add ${dropped.length === 1 ? 'it' : 'them'} back.`,
          code: 'confirm_drop', dropped: dropped.map((m) => ({ id: m.id, name: m.name })),
        });
      }
    }
    const fields = { menu };
    const saved = events.updateRestaurant(s.eventId, s.rid, fields);
    res.json({ menu: saved.menu, listed: events.isListed(saved), sample_ids: demoSeed.untouchedSampleIds(saved, saved.menu) });
  } catch (e) {
    res.status(e.status || 400).json({ error: e.errors ? e.errors.join(' ') : e.message });
  }
});

/**
 * SALES: a running count through the day so the restaurant can settle up with the
 * owner. One row per day (server local date): orders, every item x qty sold, food
 * sales $, and the restaurant's tip share (shown separately). Cancelled and unpaid
 * card checkouts are left out.
 */
router.get('/:rid/sales', (req, res) => {
  const s = scope(req, res);
  if (!s) return;
  res.json(salesByDay(s.eventId, s.rid, { slot: s.r }));
});

function salesByDay(eventId, rid, opts = {}) {
  const slot = opts && opts.slot ? opts.slot : null;
  const minOrderId = slot && Number.isFinite(slot.wiped_order_id) ? slot.wiped_order_id : 0;
  const rows = db
    .prepare("SELECT id, items_json, subtotal_cents, tip_restaurant_cents, created_at FROM orders WHERE event_id = ? AND restaurant_id = ? AND id > ? AND status != 'cancelled' AND payment_status != 'awaiting_payment' ORDER BY id")
    .all(eventId, rid, minOrderId)
    .filter((o) => !slot || !events.isOrderBeforeWipe(slot, o));
  const days = {};
  for (const o of rows) {
    const d = new Date(String(o.created_at).replace(' ', 'T') + 'Z');
    const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    const day = (days[key] = days[key] || { date: key, orders: 0, food_cents: 0, tip_cents: 0, items: {} });
    day.orders += 1;
    day.food_cents += o.subtotal_cents;
    day.tip_cents += o.tip_restaurant_cents;
    for (const i of JSON.parse(o.items_json)) {
      const it = (day.items[i.name] = day.items[i.name] || { name: i.name, qty: 0, cents: 0 });
      it.qty += i.qty;
      it.cents += i.line_total_cents;
    }
  }
  const list = Object.values(days).sort((a, b) => (a.date < b.date ? 1 : -1))
    .map((d) => ({ ...d, items: Object.values(d.items).sort((a, b) => b.qty - a.qty) }));
  return {
    days: list,
    total: { orders: list.reduce((n, d) => n + d.orders, 0), food_cents: list.reduce((n, d) => n + d.food_cents, 0), tip_cents: list.reduce((n, d) => n + d.tip_cents, 0) },
  };
}
router.salesByDay = salesByDay;

/** Rename the restaurant / change its one-line description. */
router.put('/:rid/profile', (req, res) => {
  const s = scope(req, res);
  if (!s) return;
  const fields = {};
  if (req.body && req.body.name !== undefined) {
    const name = String(req.body.name || '').trim().slice(0, 60);
    if (!name) return res.status(400).json({ error: 'Type your restaurant name.' });
    fields.name = name;
  }
  if (req.body && req.body.hourly_cap !== undefined) {
    const cap = Number(req.body.hourly_cap);
    if (!(Number.isInteger(cap) && cap >= 1 && cap <= 500)) return res.status(400).json({ error: 'Orders per hour must be a whole number from 1 to 500.' });
    fields.hourly_cap = cap;
  }
  // Window times are the organizer's call (drivers' schedule), never the restaurant's (t89u).
  if (req.body && (req.body.window_offset !== undefined || req.body.window_minutes !== undefined || req.body.prep_minutes !== undefined)) {
    return res.status(403).json({ error: 'Order window times are set by the festival organizer.' });
  }
  if (req.body && req.body.hours !== undefined) {
    const h = req.body.hours;
    if (h === null) fields.hours = null;
    else if (h && events.HHMM.test(h.opens || '') && events.HHMM.test(h.closes || '') && h.opens !== h.closes) fields.hours = { opens: h.opens, closes: h.closes };
    else return res.status(400).json({ error: 'Pick an opening and a closing time (they must be different).' });
  }
  if (req.body && req.body.tagline !== undefined) fields.tagline = String(req.body.tagline || '').trim().slice(0, 100);
  if (req.body && req.body.cuisine !== undefined) fields.cuisine = String(req.body.cuisine || '').replace(/[<>]/g, '').trim().slice(0, 40);
  if (req.body && req.body.image !== undefined) {
    try { fields.image = validateLogo(req.body.image); }
    catch (e) { return res.status(e.status || 400).json({ error: e.message }); }
  }
  // Map pin: { lat, lng } sets it, { lat: null, lng: null } clears it. Shown on the customer's tracking map.
  if (req.body && (req.body.lat !== undefined || req.body.lng !== undefined)) {
    try { Object.assign(fields, events.parsePin(req.body.lat, req.body.lng)); }
    catch (e) { return res.status(e.status || 400).json({ error: e.message }); }
  }
  if (!Object.keys(fields).length) return res.status(400).json({ error: 'Type your restaurant name.' });
  demoSeed.applyNameSideEffects(s.r, fields);
  const saved = events.updateRestaurant(s.eventId, s.rid, fields);
  res.json({ lat: Number.isFinite(saved.lat) ? saved.lat : null, lng: Number.isFinite(saved.lng) ? saved.lng : null, name: saved.name, tagline: saved.tagline || '', cuisine: saved.cuisine || '', logo_text: saved.logo_text || '', image: saved.image || '', hourly_cap: batches.hourlyCap(saved), window_offset: batches.windowOffset(saved), hours: saved.hours || null, listed: events.isListed(saved), demo: demoSeed.looksLikeDemo(saved) });
});

/**
 * Cap off sales: { paused: true } = "Stop taking orders" - customers see "Not taking orders right now"
 * and new orders are refused, even inside an open window. { paused: false } resumes.
 * Orders already placed are not affected.
 */
router.post('/:rid/sales', (req, res) => {
  const s = scope(req, res);
  if (!s) return;
  const saved = events.updateRestaurant(s.eventId, s.rid, { paused: Boolean(req.body && req.body.paused) });
  res.json({ paused: Boolean(saved.paused) });
});

module.exports = router;
