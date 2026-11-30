/**
 * routes/driver.js - Delivery driver API. Driver QR token / login code, or admin password.
 *
 *   GET  /api/drivers                                  list drivers (for the picker)
 *   GET  /api/drivers/:id/deliveries                   jobs in route order, pickup times, ETAs, tips
 *   POST /api/drivers/:id/availability                 { available }  on / off shift
 *   POST /api/drivers/:id/location                     { lat, lng }   phone GPS (driver map + ETAs + "close" texts)
 *   POST /api/drivers/:id/batches/:batchId/pickup      "Picked up batch": re-plan route, texts each customer
 *   POST /api/drivers/:id/orders/:orderId/status       { status: 'delivered' }  -> ETA updates for the rest
 *
 * TIPS: the driver who delivers an order earns its tip_driver_cents share
 * (TIP_DRIVER_PERCENT of the tip, default 70%).
 * ACCESS: each driver opens this with their own QR link / login code (token =
 * only their own driver id), or the admin password (any driver).
 */
const express = require('express');
const { db } = require('../db');
const orders = require('../orders');
const dispatch = require('../dispatch');
const batches = require('../batches');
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

router.get('/', (req, res) => {
  const list = req.driverScope
    ? db.prepare('SELECT id, name, phone, is_available, lat, lng, location_at FROM drivers WHERE id = ?').all(req.driverScope.id)
    : db.prepare('SELECT id, name, phone, is_available, lat, lng, location_at FROM drivers ORDER BY name').all();
  res.json(list.map((d) => ({ ...d, is_available: Boolean(d.is_available), active_orders: activeCount(d.id) })));
});

router.get('/:id/deliveries', (req, res) => {
  const driver = getDriver(req.params.id);
  if (!driver) return res.status(404).json({ error: 'Driver not found.' });
  const rows = db
    .prepare(
      `SELECT o.*, b.pickup_at, b.status AS batch_status FROM orders o LEFT JOIN batches b ON b.id = o.batch_id
       WHERE o.driver_id = ? AND (o.status IN ('accepted','preparing','out_for_delivery') OR o.updated_at > datetime('now','-12 hours'))
       ORDER BY CASE WHEN o.status IN ('delivered','cancelled') THEN 1 ELSE 0 END, o.batch_id, o.route_seq, o.id`
    )
    .all(driver.id)
    .map((o) => ({ ...orders.hydrate(o), eta: computeEta(o) }));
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
  res.json({
    driver: { id: driver.id, name: driver.name, is_available: Boolean(driver.is_available), lat: driver.lat, lng: driver.lng },
    deliveries: rows, pickups, event_center: ev && ev.location ? ev.location : null, tips,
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
  res.json({ id, is_available: available });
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
  const batch = batches.getBatch(Number(req.params.batchId));
  if (!driver || !batch) return res.status(404).json({ error: 'Driver or batch not found.' });
  const mine = db.prepare("SELECT * FROM orders WHERE batch_id = ? AND driver_id = ? AND status = 'preparing'").all(batch.id, driver.id);
  if (!mine.length) return res.status(409).json({ error: 'No orders waiting for you in this batch.' });
  if (batch.status !== 'ready' && mine.some((o) => !o.ready_for_pickup)) {
    return res.status(409).json({ error: 'The restaurant has not marked this batch ready yet.' });
  }
  await dispatch.rerouteDriver(batch.id, driver.id); // closest-first from the pickup point
  for (const o of mine) orders.setStatus(o.id, 'out_for_delivery', `Picked up by driver #${driver.id}`);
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
  if (to !== 'delivered' || !orders.canTransition('driver', order.status, to)) {
    return res.status(409).json({ error: order.status === 'preparing' ? 'Use "Picked up batch" first.' : `Cannot change from ${order.status} to ${to}.` });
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

module.exports = router;
