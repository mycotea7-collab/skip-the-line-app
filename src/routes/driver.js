/**
 * routes/driver.js - Delivery driver API. Driver QR token / login code, or admin password.
 *
 *   GET  /api/drivers                                  list drivers (for the picker)
 *   GET  /api/drivers/:id/deliveries                   jobs in route order, pickup times, ETAs, tips
 *   POST /api/drivers/:id/availability                 { available }  on / off shift
 *   POST /api/drivers/:id/location                     { lat, lng }   phone GPS (driver map + ETAs + "close" texts)
 *   POST /api/drivers/:id/batches/:batchId/pickup      "Picked up batch": re-plan route, texts each customer
 *   POST /api/drivers/:id/run                          { restaurant_id | null }  the driver's team: one restaurant (null = any)
 *   POST /api/drivers/:id/orders/:orderId/accept       step 1 "Accept"
 *   (step 2 "Picked up" = the batch pickup above: one pickup for the whole run)
 *   POST /api/drivers/:id/orders/:orderId/on-the-way   step 3 "On the way" (customer sees it)
 *   POST /api/drivers/:id/orders/:orderId/status       { status: 'delivered', code: '1234' }  step 4 - the
 *                                                      customer's 4-digit code is REQUIRED -> ETA updates for the rest
 *
 * PAY: each order pays the driver their share of the $10 fee ($4 by default;
 * the business keeps $6, PLATFORM_DELIVERY_CUT) plus 50% of the in-app tip (payout_cents).
 * "Earned today" adds up today's delivered orders.
 * The delivery code is never sent to the driver - they get it from the customer.
 *
 * TIPS: the driver who delivers an order earns its tip_driver_cents share
 * (TIP_DRIVER_PERCENT of the tip, default 50%).
 * ACCESS: each driver opens this with their own QR link / login code (token =
 * only their own driver id), or the admin password (any driver).
 */
const express = require('express');
const { db } = require('../db');
const orders = require('../orders');
const dispatch = require('../dispatch');
const batches = require('../batches');
const config = require('../config');
const settings = require('../settings');
const alerts = require('../deliveryAlerts');
const { computeEta } = require('../eta');
const { validateLocation } = require('../geo');

const router = express.Router();

function activeCount(driverId) {
  return db.prepare("SELECT COUNT(*) AS n FROM orders WHERE driver_id = ? AND status IN ('accepted','preparing','out_for_delivery')").get(driverId).n;
}

function getDriver(id) {
  return db.prepare('SELECT * FROM drivers WHERE id = ?').get(Number(id)) || null;
}

// A driver token may only touch its own driver id.
router.param('id', (req, res, next, id) => {
  if (req.driverScope && Number(id) !== req.driverScope.id) return res.status(403).json({ error: 'This link only opens your own deliveries.' });
  next();
});

// GPS privacy: only the driver assigned to an order gets the customer's
// coordinates (and directions link). Unclaimed orders show the campsite text
// only; blanked (past retention) orders show no coordinates at all.
function publicDelivery(o, driverId) {
  const { delivery_code, public_token, square_fee_cents, square_refund_id, refunded_cents, ...safe } = orders.hydrate(o); // never show the driver the code or Michael's processing fees
  const mine = o.driver_id != null && Number(o.driver_id) === Number(driverId) && !o.location_purged_at;
  if (!mine) { safe.lat = null; safe.lng = null; safe.location_accuracy_m = null; }
  return {
    ...safe, eta: computeEta(o), stage: orders.stage(o), payout_cents: orders.driverPayoutCents(o),
    nav_url: mine ? `https://www.google.com/maps/dir/?api=1&destination=${o.lat},${o.lng}&travelmode=driving` : null,
    unassigned: !o.driver_id,
    claimable: !o.driver_id,
  };
}

router.get('/', (req, res) => {
  const list = req.driverScope
    ? db.prepare('SELECT id, name, phone, is_available, lat, lng, location_at, run_restaurant_id FROM drivers WHERE id = ?').all(req.driverScope.id)
    : db.prepare('SELECT id, name, phone, is_available, lat, lng, location_at, run_restaurant_id FROM drivers ORDER BY name').all();
  res.json(list.map((d) => ({ ...d, is_available: Boolean(d.is_available), active_orders: activeCount(d.id) })));
});

router.get('/:id/deliveries', (req, res) => {
  const driver = getDriver(req.params.id);
  if (!driver) return res.status(404).json({ error: 'Driver not found.' });
  const rows = db
    .prepare(
      `SELECT o.*, b.pickup_at, b.opens_at, b.closes_at, b.status AS batch_status FROM orders o LEFT JOIN batches b ON b.id = o.batch_id
       WHERE o.driver_id = ? AND (o.status IN ('placed','accepted','preparing','out_for_delivery') OR o.updated_at > datetime('now','-12 hours'))
       ORDER BY CASE WHEN o.status IN ('delivered','cancelled') THEN 1 ELSE 0 END, o.batch_id, o.route_seq, o.id`
    )
    .all(driver.id)
    .map((o) => publicDelivery(o, driver.id));
  // Unassigned orders this driver can see (and take), including ones still in
  // an open window — the pickup button must not wait on a kitchen tap.
  const waiting = db
    .prepare(
      `SELECT o.*, b.pickup_at, b.opens_at, b.closes_at, b.status AS batch_status FROM orders o JOIN batches b ON b.id = o.batch_id
       WHERE o.driver_id IS NULL AND o.status IN ('placed','accepted','preparing')
         AND b.status IN ('open','cooking','ready')
         AND IFNULL(o.payment_status,'') != 'awaiting_payment'
       ORDER BY b.pickup_at, o.id`
    )
    .all()
    .filter((o) => dispatch.canClaim(driver, o, o.batch_status))
    .map((o) => ({ ...publicDelivery(o, driver.id), unassigned: true, claimable: true }));
  const seenIds = new Set(rows.map((o) => o.id));
  waiting.forEach((o) => { if (!seenIds.has(o.id)) rows.push(o); });
  // "Earned today" = driver's fee share + tip share of every order delivered since local midnight.
  const midnight = new Date(); midnight.setHours(0, 0, 0, 0);
  const todayRows = db
    .prepare("SELECT delivery_fee_cents, platform_delivery_cut_cents, tip_driver_cents FROM orders WHERE driver_id = ? AND status = 'delivered' AND delivered_at >= ?")
    .all(driver.id, midnight.toISOString());
  const today = { n: todayRows.length, cents: todayRows.reduce((n, o) => n + orders.driverPayoutCents(o), 0) };
  const tips = db
    .prepare(
      `SELECT COALESCE(SUM(CASE WHEN updated_at > datetime('now','-12 hours') THEN tip_driver_cents END), 0) AS recent_cents,
              COALESCE(SUM(tip_driver_cents), 0) AS all_time_cents
       FROM orders WHERE driver_id = ? AND status = 'delivered'`
    )
    .get(driver.id);
  // Restaurant pickup pins for batches this driver still has to collect.
  const events = require('../events');
  const seen = new Set();
  const pickups = [];
  rows.filter((o) => ['accepted', 'preparing'].includes(o.status)).forEach((o) => {
    const k = `${o.event_id}/${o.restaurant_id}`;
    if (seen.has(k)) return;
    seen.add(k);
    const r = events.getRestaurant(o.event_id, o.restaurant_id);
    if (r && Number.isFinite(r.lat)) pickups.push({ name: r.name, lat: r.lat, lng: r.lng });
  });
  const ev = events.getActiveEvent();
  const batches = require('../batches');
  const nextPickup = (() => {
    const active = rows.filter((o) => !['delivered', 'cancelled'].includes(o.status) && o.pickup_at);
    const assigned = [...active].sort((a, b) => Date.parse(a.pickup_at) - Date.parse(b.pickup_at) || (a.batch_id || 0) - (b.batch_id || 0));
    if (assigned.length) {
      const o = assigned[0];
      const mine = active.filter((x) => x.batch_id === o.batch_id);
      return {
        restaurant_id: o.restaurant_id,
        restaurant_name: o.restaurant_name,
        pickup_at: o.pickup_at,
        batch_id: o.batch_id,
        assigned: mine.some((x) => x.driver_id === driver.id),
        picked_up: mine.every((x) => x.status === 'out_for_delivery'),
        order_count: mine.length,
        ready: o.batch_status === 'ready' || mine.some((x) => x.ready_for_pickup),
        status: o.batch_status || null,
      };
    }
    const rid = driver.run_restaurant_id;
    if (!ev || !rid) return null;
    const r = ev.restaurants.find((x) => x.id === rid) || events.getRestaurant(ev.id, rid);
    if (!r) return null;
    const openish = db.prepare(
      "SELECT * FROM batches WHERE event_id = ? AND restaurant_id = ? AND status IN ('open','cooking','ready','upcoming') ORDER BY pickup_at ASC LIMIT 1"
    ).get(ev.id, rid);
    const w = openish || batches.targetWindow(ev.id, rid, { create: false });
    if (!w || !w.pickup_at) return null;
    return {
      restaurant_id: rid,
      restaurant_name: r.name || '',
      pickup_at: w.pickup_at,
      batch_id: w.id || null,
      assigned: false,
      picked_up: false,
      ready: w.status === 'ready',
      status: w.status,
      order_count: 0,
    };
  })();
  const runs = (() => {
    const active = rows.filter((o) => !['delivered', 'cancelled'].includes(o.status) && o.restaurant_id);
    const by = new Map();
    active.forEach((o) => {
      const list = by.get(o.restaurant_id) || [];
      list.push(o);
      by.set(o.restaurant_id, list);
    });
    const list = [...by.entries()].map(([rid, mine]) => {
      const o = [...mine].sort((a, b) => Date.parse(a.pickup_at || 0) - Date.parse(b.pickup_at || 0) || (a.batch_id || 0) - (b.batch_id || 0))[0];
      return {
        restaurant_id: rid,
        restaurant_name: o.restaurant_name,
        pickup_at: o.pickup_at,
        batch_id: o.batch_id,
        assigned: mine.some((x) => x.driver_id === driver.id),
        picked_up: mine.every((x) => x.status === 'out_for_delivery'),
        order_count: mine.length,
        ready: mine.some((x) => x.batch_status === 'ready' || x.ready_for_pickup),
        status: o.batch_status || null,
      };
    }).sort((a, b) => Date.parse(a.pickup_at || 0) - Date.parse(b.pickup_at || 0));
    if (!list.length && nextPickup) list.push({ ...nextPickup, order_count: nextPickup.order_count || 0 });
    return list;
  })();
  res.json({
    driver: { id: driver.id, name: driver.name, is_available: Boolean(driver.is_available), lat: driver.lat, lng: driver.lng, run_restaurant_id: driver.run_restaurant_id || null },
    deliveries: rows.map(({ restaurant_name_at_order: _old, ...o }) => o), pickups, next_pickup: nextPickup, runs, event_center: ev && ev.location ? ev.location : null, tips,
    earned_today_cents: today.cents, delivered_today: today.n,
    pay: (() => {
      const live = settings.live();
      return {
        delivery_fee_cents: live.delivery_fee_cents,
        platform_cut_cents: live.platform_delivery_cut_cents,
        driver_fee_cents: live.driver_delivery_share_cents,
        tip_driver_percent: live.tip_driver_percent,
        tip_in_person_driver_percent: live.tip_in_person_driver_percent,
      };
    })(),
    restaurants: ev ? ev.restaurants.filter(events.isListed).map((r) => ({ id: r.id, name: r.name })) : [],
    unassigned: dispatch.unassignedWaiting(ev && ev.id).filter((w) => !driver.run_restaurant_id || w.restaurant_id === driver.run_restaurant_id || !dispatch.teamDrivers(w.restaurant_id).length),
  });
});

router.post('/:id/availability', async (req, res) => {
  const id = Number(req.params.id);
  const available = Boolean(req.body && req.body.available);
  const r = db.prepare('UPDATE drivers SET is_available = ? WHERE id = ?').run(available ? 1 : 0, id);
  if (!r.changes) return res.status(404).json({ error: 'Driver not found.' });
  if (!available) {
    // Hand back jobs not yet picked up so another driver gets them.
    db.prepare("SELECT id FROM orders WHERE driver_id = ? AND status IN ('accepted','preparing')").all(id)
      .forEach((o) => dispatch.unassignDriver(o.id, 'driver went off shift'));
  }
  await dispatch.dispatchPending();
  const mine = getDriver(id);
  if (mine && mine.run_restaurant_id) await dispatch.rebalanceRestaurant(mine.run_restaurant_id); // team re-splits when a teammate comes on/off shift
  res.json({ id, is_available: available });
});

/**
 * "Today's run": the driver works ONE restaurant per run (null = any). Orders from
 * other restaurants that aren't picked up yet are handed back for re-dispatch.
 */
router.post('/:id/run', async (req, res) => {
  const driver = getDriver(req.params.id);
  if (!driver) return res.status(404).json({ error: 'Driver not found.' });
  const rid = req.body && req.body.restaurant_id ? String(req.body.restaurant_id) : null;
  try {
    res.json(await dispatch.assignTeam(driver.id, rid)); // team = the restaurant this driver works (smart split)
  } catch (e) {
    res.status(e.status || 500).json({ error: e.message });
  }
});

/** Load one of this driver's orders, or send 404. */
function ownOrder(req, res) {
  const order = orders.getOrder(Number(req.params.orderId));
  if (!order || order.driver_id !== Number(req.params.id)) {
    res.status(404).json({ error: 'Delivery not assigned to this driver.' });
    return null;
  }
  return order;
}

/** Step 1 "Accept" — also used to claim an unassigned ready/cooking order. */
router.post('/:id/orders/:orderId/accept', (req, res) => {
  const driver = getDriver(req.params.id);
  if (!driver) return res.status(404).json({ error: 'Driver not found.' });
  let o = orders.getOrder(Number(req.params.orderId));
  if (!o) return res.status(404).json({ error: 'Delivery not found.' });
  if (o.driver_id && o.driver_id !== driver.id) return res.status(404).json({ error: 'Delivery not assigned to this driver.' });
  if (['delivered', 'cancelled'].includes(o.status)) return res.status(409).json({ error: `This order is ${o.status}.` });
  if (!o.driver_id) {
    const ob = o.batch_id ? batches.getBatch(o.batch_id) : null;
    if (!dispatch.canClaim(driver, o, ob && ob.status)) return res.status(409).json({ error: "This order is waiting for this restaurant's team." });
    if (!driver.is_available) return res.status(409).json({ error: 'Go on shift to take this order.' });
    const room = settings.live().max_stops_per_driver - activeCount(driver.id);
    if (room < 1) return res.status(409).json({ error: `You already have ${settings.live().max_stops_per_driver} stops.` });
    db.prepare("UPDATE orders SET driver_id = ?, updated_at = datetime('now') WHERE id = ?").run(driver.id, o.id);
    orders.addOrderEvent(o.id, o.status, `Driver assigned: ${driver.name} (#${driver.id}) — took a waiting order`);
    o = orders.getOrder(o.id);
  }
  if (!o.driver_accepted_at) {
    db.prepare('UPDATE orders SET driver_accepted_at = ? WHERE id = ?').run(new Date().toISOString(), o.id);
    orders.addOrderEvent(o.id, o.status, `Driver #${o.driver_id} accepted`);
  }
  res.json({ id: o.id, driver_accepted_at: orders.getOrder(o.id).driver_accepted_at });
});

/** Step 3 "On the way": heading to this customer now (after the pickup). */
router.post('/:id/orders/:orderId/on-the-way', (req, res) => {
  const o = ownOrder(req, res);
  if (!o) return;
  if (o.status !== 'out_for_delivery') return res.status(409).json({ error: 'Pick up the food first.' });
  if (!o.on_the_way_at) {
    db.prepare("UPDATE orders SET on_the_way_at = ?, updated_at = datetime('now') WHERE id = ?").run(new Date().toISOString(), o.id);
    orders.addOrderEvent(o.id, o.status, 'Driver on the way');
  }
  res.json({ id: o.id, stage: 'on_the_way' });
});

router.post('/:id/location', async (req, res) => {
  const driver = getDriver(req.params.id);
  if (!driver) return res.status(404).json({ error: 'Driver not found.' });
  const loc = validateLocation({ lat: req.body && req.body.lat, lng: req.body && req.body.lng });
  if (!loc.ok) return res.status(400).json({ error: loc.reason });
  db.prepare('UPDATE drivers SET lat = ?, lng = ?, location_at = ? WHERE id = ?').run(loc.lat, loc.lng, new Date().toISOString(), driver.id);
  const close = await alerts.onDriverLocation(driver.id); // "driver is close" texts (once per order)
  res.json({ ok: true, close_alerts_sent: close });
});

/**
 * "Picked up batch": every one of this driver's orders in the batch goes out
 * at once. The route is re-planned closest-first from the pickup point and
 * every customer is texted their stop # and ETA.
 */
router.post('/:id/batches/:batchId/pickup', async (req, res) => {
  const driver = getDriver(req.params.id);
  let batch = batches.getBatch(Number(req.params.batchId));
  if (!driver || !batch) return res.status(404).json({ error: 'Driver or batch not found.' });
  // Picking up during an open window closes it first so orders move placed -> preparing.
  if (batch.status === 'open') {
    batches.closeWindow(batch.id);
    batch = batches.getBatch(batch.id);
  }
  if (batch.status === 'upcoming') {
    return res.status(409).json({ error: 'This order is for a later window. Pick it up when that window is open or the kitchen is done.' });
  }
  // Include placed / accepted / preparing and unassigned claimable orders, so one
  // "Picked up the food" tap is enough — no hidden accept step, and no wait for
  // the kitchen to mark the batch ready.
  const candidates = db.prepare(
    "SELECT * FROM orders WHERE batch_id = ? AND status IN ('placed','accepted','preparing') AND (driver_id = ? OR driver_id IS NULL) AND IFNULL(payment_status,'') != 'awaiting_payment'"
  ).all(batch.id, driver.id);
  const mine = [];
  let claimed = 0;
  for (const o of candidates) {
    if (o.driver_id === driver.id) { mine.push(o); continue; }
    if (!dispatch.canClaim(driver, o, batch.status)) continue;
    if (!driver.is_available) { // tapping "Picked up the food" means you are working: put the driver on shift
      db.prepare('UPDATE drivers SET is_available = 1 WHERE id = ?').run(driver.id);
      driver.is_available = 1;
    }
    const room = settings.live().max_stops_per_driver - activeCount(driver.id) - claimed;
    if (room < 1) return res.status(409).json({ error: `You already have ${settings.live().max_stops_per_driver} stops.` });
    mine.push(o);
    claimed += 1;
  }
  if (!mine.length) {
    // t185 offline sync: a queued "Picked up" sent again (or after the driver already picked up online) is harmless.
    const already = db.prepare("SELECT COUNT(*) AS n FROM orders WHERE batch_id = ? AND driver_id = ? AND status IN ('out_for_delivery','delivered')").get(batch.id, driver.id).n;
    if (already) return res.json({ picked_up: 0, already_picked_up: true, route: [] });
    const cancelled = db.prepare("SELECT COUNT(*) AS n FROM orders WHERE batch_id = ? AND driver_id = ? AND status = 'cancelled'").get(batch.id, driver.id).n;
    if (cancelled) return res.status(409).json({ error: 'These orders were canceled, so there is nothing to pick up.', code: 'cancelled' });
    return res.status(409).json({ error: 'No orders waiting for you in this batch.' });
  }
  for (const o of mine) {
    if (!o.driver_id) {
      db.prepare("UPDATE orders SET driver_id = ?, updated_at = datetime('now') WHERE id = ?").run(driver.id, o.id);
      orders.addOrderEvent(o.id, o.status, `Driver assigned: ${driver.name} (#${driver.id}) — picked up`);
    }
    if (!o.driver_accepted_at) {
      db.prepare('UPDATE orders SET driver_accepted_at = ? WHERE id = ?').run(new Date().toISOString(), o.id);
    }
  }
  await dispatch.rerouteDriver(batch.id, driver.id); // closest-first from the pickup point
  for (const row of mine) {
    const o = orders.getOrder(row.id);
    let cur = orders.getOrder(row.id);
    if (cur.status === 'placed') cur = orders.setStatus(cur.id, 'accepted', `Picked up by driver #${driver.id}`);
    if (cur.status === 'accepted') cur = orders.setStatus(cur.id, 'preparing', `Picked up by driver #${driver.id}`);
    if (cur.status === 'preparing') orders.setStatus(cur.id, 'out_for_delivery', `Picked up by driver #${driver.id}`);
    // "Picked up" and "on the way" are one step: no separate "Start delivery" tap.
    db.prepare("UPDATE orders SET on_the_way_at = COALESCE(on_the_way_at, ?), updated_at = datetime('now') WHERE id = ? AND status = 'out_for_delivery'").run(new Date().toISOString(), row.id);
  }
  batches.refreshStatus(batch.id);
  const etas = await alerts.onPickup(driver.id, batch);
  res.json({
    picked_up: mine.length,
    route: etas.map((e) => ({ order_id: e.order.id, stop: e.stop, eta_at: new Date(e.eta_ms).toISOString() })),
  });
});

router.post('/:id/orders/:orderId/status', async (req, res) => {
  const driverId = Number(req.params.id);
  const order = orders.getOrder(Number(req.params.orderId));
  if (!order || order.driver_id !== driverId) return res.status(404).json({ error: 'Delivery not assigned to this driver.' });
  const to = req.body && req.body.status;
  // t185 offline sync: a "Delivered" sent twice (queued offline, then retried) changes nothing and answers ok.
  if (to === 'delivered' && order.status === 'delivered') {
    const code = String((req.body && req.body.code) || '').replace(/\D/g, '');
    if (order.delivery_code && code && code !== order.delivery_code) return res.status(400).json({ error: 'That code is wrong. Ask the customer for the 4-digit code on their phone.' });
    return res.json({ ...order, already_delivered: true });
  }
  if (to === 'delivered' && order.status === 'cancelled') {
    return res.status(409).json({ error: `Order #${order.id} was canceled, so it was not marked delivered.`, code: 'cancelled', order_id: order.id });
  }
  if (to !== 'delivered' || !orders.canTransition('driver', order.status, to)) {
    return res.status(409).json({ error: order.status === 'preparing' ? 'Use "Picked up" first.' : `Cannot change from ${order.status} to ${to}.` });
  }
  // Handoff check: the customer reads their 4-digit code to the driver.
  const code = String((req.body && req.body.code) || '').replace(/\D/g, '');
  if (order.delivery_code && code !== order.delivery_code) {
    return res.status(400).json({ error: code ? 'That code is wrong. Ask the customer for the 4-digit code on their phone.' : 'Type the customer\'s 4-digit code to mark it delivered.' });
  }
  let updated = orders.setStatus(order.id, 'delivered', `by driver #${driverId}`);
  if (order.payment_status === 'due_on_delivery') {
    db.prepare("UPDATE orders SET payment_status = 'collected_on_delivery' WHERE id = ?").run(order.id);
    updated = orders.getOrder(order.id);
  }
  batches.refreshStatus(order.batch_id);
  const summary = await alerts.onDelivered(driverId, order); // re-ETA the remaining stops, text changes
  await dispatch.dispatchPending(); // driver has capacity again
  res.json({ ...updated, alerts: summary });
});

/**
 * "Paid by card (Square Tap to Pay)": the customer tapped a card on Michael's phone in the Square POS app.
 * Marks the order paid so the driver does not collect cash. No Square API call. Optional receipt/reference.
 */
router.post('/:id/orders/:orderId/paid-by-card', (req, res, next) => {
  try {
    const driverId = Number(req.params.id);
    const order = orders.getOrder(Number(req.params.orderId));
    if (!order || order.driver_id !== driverId) return res.status(404).json({ error: 'Delivery not assigned to this driver.' });
    const updated = require('../cardPayments').markBoothCard(order.id, { reference: req.body && req.body.reference, by: `driver #${driverId}` });
    res.json(publicDelivery(updated, Number(req.params.id)));
  } catch (e) { next(e); }
});

module.exports = router;
