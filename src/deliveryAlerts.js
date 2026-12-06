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
 *  (c) DRIVER IS ARRIVING ("arriving now"): once per order, when the driver is within
 *      CLOSE_ALERT_METERS (default 400 m) OR the customer is next in line with
 *      an ETA of CLOSE_ALERT_MINUTES (default 5) or less. Checked at pickup,
 *      after each delivery, and every time the driver's phone shares GPS.
 * Only customers who left "Text me updates" ticked are texted (the order code
 * text is the one exception - it is the order confirmation).
 * TEXTS holds every message so the admin Texts screen can preview them.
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
const trackUrl = (o) => `${config.baseUrl}/order.html?id=${o.id}&token=${o.public_token}`;
const minsUntil = (ms) => Math.max(1, Math.round((ms - Date.now()) / 60000));

/** Every customer text, in one place (also used for the admin preview). */
const TEXTS = {
  code: (o) => `Skip the Line: your order code is ${o.delivery_code}. Give it to your driver. Track: ${trackUrl(o)}`,
  pickup: (o, stop, etaMs) => `Your SKIP THE LINE order is on the way! You're stop #${stop}, ETA ~${clock(etaMs)} (about ${minsUntil(etaMs)} min). Track it: ${trackUrl(o)} Reply STOP to opt out.`,
  eta_update: (o, stop, etaMs) => `SKIP THE LINE update: you're stop #${stop}, new ETA ~${clock(etaMs)}.`,
  close: (o, mins) => `Heads up! Your SKIP THE LINE driver is arriving now (~${mins} min). Please be ready${o.campsite ? ` at site ${o.campsite}` : ''} with your 4-digit code.`,
};

/** What the admin Texts screen shows: each text, when it goes out, and a sample. */
function templates() {
  const o = { id: 42, public_token: 'sample', delivery_code: '1234', campsite: 'B12' };
  const eta = Date.now() + 12 * 60000;
  return [
    { kind: 'code', label: 'Order received (code)', when: 'Right after the order is placed or paid', respects_opt_in: false, sample: TEXTS.code(o) },
    { kind: 'pickup', label: 'Driver picked up', when: 'Driver taps "Picked up" for the run', respects_opt_in: true, sample: TEXTS.pickup(o, 3, eta) },
    { kind: 'eta_update', label: 'ETA changed', when: `After each delivery, only if the ETA moved ${settings.live().eta_change_minutes}+ min or the stop # changed`, respects_opt_in: true, sample: TEXTS.eta_update(o, 2, eta) },
    { kind: 'close', label: 'Arriving now', when: `Once, when the driver is within ${settings.live().close_alert_meters} m, or you are next and ${settings.live().close_alert_minutes} min or less away`, respects_opt_in: true, sample: TEXTS.close(o, 3) },
  ];
}

async function sendOrderCode(order) {
  if (!order || !order.delivery_code) return null;
  const already = db.prepare("SELECT 1 FROM notifications WHERE order_id = ? AND kind = 'code'").get(order.id);
  if (already) return null;
  return sendText({ ...order, sms_opt_in: 1 }, 'code', TEXTS.code(order));
}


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
    await sendText(o, 'close', TEXTS.close(o, minsUntil(e.eta_ms)));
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
    await sendText(e.order, 'pickup', TEXTS.pickup(e.order, e.stop, e.eta_ms));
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
    await sendText(o, 'eta_update', TEXTS.eta_update(o, e.stop, e.eta_ms));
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
  sendOrderCode, onPickup, onDelivered, onDriverLocation, checkClose, templates, TEXTS };
