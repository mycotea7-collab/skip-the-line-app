/**
 * deliveryAlerts.js - Texts customers while a driver is on the road.
 *
 *  (a) PICKUP: when the driver taps "Picked up batch", the stops are re-planned
 *      closest-first from the pickup point (routing.js: nearest-neighbour +
 *      2-opt, optional AI review) and every customer gets:
 *        "Your SKIP THE LINE order is on the way! You're stop #N, ETA ~7:45 PM ..."
 *  (b) AFTER EACH DELIVERY: ETAs for the remaining stops are recomputed from
 *      the driver's current GPS (or the stop just delivered). A customer is
 *      re-texted only if their ETA moved >= ETA_CHANGE_MINUTES (default 3) or
 *      their stop number changed - so nobody gets spammed.
 *  (c) DRIVER IS CLOSE: once per order, when the driver is within
 *      CLOSE_ALERT_METERS (default 400 m) OR the customer is next in line with
 *      an ETA of CLOSE_ALERT_MINUTES (default 5) or less. Checked at pickup,
 *      after each delivery, and every time the driver's phone shares GPS.
 * Only customers who left "Text me updates" ticked are texted.
 */
const config = require('./config');
const settings = require('./settings');
const { db } = require('./db');
const { sendText, clock } = require('./notifications');
const { etasAlong, remainingStops, driverPosition, pickupPoint } = require('./eta');
const { distanceM } = require('./geo');

/**
 * (d) ORDER CODE: right after an order is placed (or paid, with Stripe) the customer
 *     gets their 4-digit handoff code by text:
 *       "Skip the Line: your order code is 1234. Give it to your driver. Track: <link>"
 *     Sent even if "text me updates" was unticked - it's the order confirmation.
 *     Dry-run (logged, not sent) until Twilio keys are set.
 */
async function sendOrderCode(order) {
  if (!order || !order.delivery_code) return null;
  const already = db.prepare("SELECT 1 FROM notifications WHERE order_id = ? AND kind = 'code'").get(order.id);
  if (already) return null;
  return sendText({ ...order, sms_opt_in: 1 }, 'code', `Skip the Line: your order code is ${order.delivery_code}. Give it to your driver. Track: ${trackUrl(order)}`);
}

const trackUrl = (o) => `${config.baseUrl}/order.html?id=${o.id}&token=${o.public_token}`;

function saveEta(orderId, etaMs, stop) {
  db.prepare('UPDATE orders SET eta_at = ?, eta_stop = ? WHERE id = ?').run(new Date(etaMs).toISOString(), stop, orderId);
}

/** (c) Send "driver is close" to anyone who qualifies (once per order). */
async function checkClose(driverId, from) {
  const stops = remainingStops(driverId);
  if (!stops.length || !from) return 0;
  const etas = etasAlong(stops, from, Date.now());
  let sent = 0;
  for (const [i, e] of etas.entries()) {
    const o = e.order;
    if (o.close_alert_sent) continue;
    const near = distanceM(from, o) <= settings.live().close_alert_meters;
    const nextAndSoon = i === 0 && (e.eta_ms - Date.now()) / 60000 <= settings.live().close_alert_minutes;
    if (!near && !nextAndSoon) continue;
    db.prepare('UPDATE orders SET close_alert_sent = 1 WHERE id = ?').run(o.id); // mark first: never twice
    const mins = Math.max(1, Math.round((e.eta_ms - Date.now()) / 60000));
    const where = o.campsite ? ` at site ${o.campsite}` : '';
    await sendText(o, 'close', `Heads up! Your SKIP THE LINE driver is almost there (~${mins} min). Please be ready${where}.`);
    sent++;
  }
  return sent;
}

/** (a) Called right after the driver's orders switch to out_for_delivery. */
async function onPickup(driverId, batch) {
  const from = pickupPoint(batch) || driverPosition(driverId);
  const stops = remainingStops(driverId).filter((o) => o.batch_id === batch.id);
  const start = from || stops[0];
  const etas = etasAlong(stops, start, Date.now());
  for (const e of etas) {
    saveEta(e.order.id, e.eta_ms, e.stop);
    await sendText(e.order, 'pickup',
      `Your SKIP THE LINE order is on the way! You're stop #${e.stop}, ETA ~${clock(e.eta_ms)}. Track it: ${trackUrl(e.order)} Reply STOP to opt out.`);
  }
  await checkClose(driverId, driverPosition(driverId) || start);
  return etas;
}

/** (b) Called after the driver marks one delivery complete. */
async function onDelivered(driverId, deliveredOrder) {
  const from = driverPosition(driverId) || { lat: deliveredOrder.lat, lng: deliveredOrder.lng };
  const stops = remainingStops(driverId);
  const etas = etasAlong(stops, from, Date.now());
  let updates = 0;
  for (const e of etas) {
    const o = e.order;
    const moved = o.eta_at ? Math.abs(e.eta_ms - Date.parse(o.eta_at)) / 60000 : Infinity;
    const stopChanged = o.eta_stop !== e.stop;
    if (moved < settings.live().eta_change_minutes && !stopChanged) continue; // anti-spam
    saveEta(o.id, e.eta_ms, e.stop);
    await sendText(o, 'eta_update', `SKIP THE LINE update: you're stop #${e.stop}, new ETA ~${clock(e.eta_ms)}.`);
    updates++;
  }
  const close = await checkClose(driverId, from);
  return { remaining: etas.length, updates, close };
}

/** Driver phone shared a new GPS position. */
async function onDriverLocation(driverId) {
  return checkClose(driverId, driverPosition(driverId));
}

module.exports = {
  sendOrderCode, onPickup, onDelivered, onDriverLocation, checkClose };
