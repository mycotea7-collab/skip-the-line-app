/**
 * eta.js - Per-stop delivery ETAs.
 *
 * For a driver's remaining stops (in route order):
 *   ETA(stop k) = start time
 *               + cumulative straight-line (haversine) distance from the
 *                 starting point through stops 1..k, at DRIVER_SPEED_KMH
 *               + STOP_MINUTES hand-off time for each stop before k.
 * Starting point:
 *   - out for delivery: the driver's GPS (if shared in the last 10 min), else
 *     the last place we know they were (pickup point / last delivered stop)
 *   - not picked up yet: the restaurant pickup point at the batch pickup time.
 * ASSUMPTION: straight lines + constant speed = a rough guide, not
 * turn-by-turn. Tune DRIVER_SPEED_KMH and STOP_MINUTES after a real weekend.
 */
const config = require('./config');
const { db } = require('./db');
const events = require('./events');
const { distanceM } = require('./geo');

const FRESH_MS = 10 * 60 * 1000;

/** Driver's GPS position if recent, else null. */
function driverPosition(driverId) {
  const d = db.prepare('SELECT lat, lng, location_at FROM drivers WHERE id = ?').get(driverId);
  if (!d || d.lat == null || !d.location_at || Date.now() - Date.parse(d.location_at) > FRESH_MS) return null;
  return { lat: d.lat, lng: d.lng };
}

/** Restaurant pickup point for a batch, or null if the restaurant never set one. */
function pickupPoint(batch) {
  const r = batch && events.getRestaurant(batch.event_id, batch.restaurant_id);
  return r && Number.isFinite(r.lat) && Number.isFinite(r.lng) ? { lat: r.lat, lng: r.lng } : null;
}

/**
 * ETAs for a list of stops in route order.
 * @returns [{ order, stop, eta_ms, metres_from_start }]
 */
function etasAlong(stops, from, startMs) {
  let cum = 0;
  let prev = from;
  return stops.map((o, i) => {
    cum += distanceM(prev, o);
    prev = o;
    const live = require("./settings").live();
    const minutes = (cum / 1000 / live.driver_speed_kmh) * 60 + i * live.stop_minutes;
    return { order: o, stop: o.route_seq, eta_ms: startMs + minutes * 60000, metres_from_start: distanceM(from, o) };
  });
}

/** Remaining out-for-delivery stops of a driver, in route order. */
function remainingStops(driverId) {
  return db
    .prepare("SELECT * FROM orders WHERE driver_id = ? AND status = 'out_for_delivery' ORDER BY batch_id, route_seq, id")
    .all(driverId);
}

/** ETA info for the customer status page. */
function computeEta(order) {
  if (['delivered', 'cancelled'].includes(order.status) || !order.batch_id) return null;
  const batch = db.prepare('SELECT * FROM batches WHERE id = ?').get(order.batch_id);
  if (!batch) return null;

  if (order.status === 'out_for_delivery' && order.driver_id) {
    const pos = driverPosition(order.driver_id);
    const stops = remainingStops(order.driver_id);
    if (pos) {
      const mine = etasAlong(stops, pos, Date.now()).find((e) => e.order.id === order.id);
      if (mine) return pack(mine.eta_ms, order.route_seq, stops.indexOf(stops.find((s) => s.id === order.id)), 'driver GPS');
    }
    // No live GPS: fall back to the ETA we last texted / computed.
    if (order.eta_at) return pack(Date.parse(order.eta_at), order.route_seq, null, 'last estimate');
  }

  // Not picked up yet: planned route from the pickup point at pickup time.
  const planned = order.driver_id
    ? db.prepare("SELECT * FROM orders WHERE batch_id = ? AND driver_id = ? AND status IN ('accepted','preparing') ORDER BY route_seq, id").all(order.batch_id, order.driver_id)
    : [order];
  const from = pickupPoint(batch) || planned[0] || order;
  const startMs = Math.max(Date.now(), Date.parse(batch.pickup_at));
  const mine = etasAlong(planned, from, startMs).find((e) => e.order.id === order.id) || etasAlong([order], from, startMs)[0];
  return pack(mine.eta_ms, order.route_seq, null, batch.status === 'open' ? 'after the order window closes' : 'batch pickup time');
}

function pack(etaMs, stop, stopsBefore, basis) {
  return {
    eta_at: new Date(etaMs).toISOString(),
    minutes: Math.max(0, Math.round((etaMs - Date.now()) / 60000)),
    stop: stop || null,
    stops_before: stopsBefore,
    basis,
  };
}

module.exports = { computeEta, etasAlong, remainingStops, driverPosition, pickupPoint };
