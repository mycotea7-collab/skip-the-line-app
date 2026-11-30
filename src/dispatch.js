/**
 * dispatch.js - Assigns drivers to a closed batch and orders their stops.
 *
 * When a restaurant's order window closes (batches.closeWindow):
 *   1. Take the batch's orders that have no driver yet.
 *   2. Use as few drivers as needed: ceil(orders / MAX_STOPS_PER_DRIVER),
 *      picking on-shift drivers with the fewest active deliveries first
 *      (round-robin on ties).
 *   3. Split the stops between those drivers by direction from the restaurant
 *      (a "sweep" around the pickup point), so each driver gets one area.
 *   4. For each driver, routing.orderStops() decides which stop is 1st, 2nd...
 *      (built-in planner, optionally reviewed by AI) -> orders.route_seq.
 *
 * If no driver is free, orders wait and dispatchPending() retries (every tick,
 * when a driver comes on shift, or when an admin presses "Re-run dispatch").
 */
const config = require('./config');
const { db } = require('./db');
const events = require('./events');
const { addOrderEvent } = require('./orders');
const routing = require('./routing');

const ACTIVE = "('accepted','preparing','out_for_delivery')";

/**
 * On-shift drivers with spare capacity, least busy first. With a restaurant id,
 * only drivers whose "Today's run" is that restaurant (or not set) qualify.
 */
function availableDrivers(restaurantId = null) {
  return db
    .prepare(
      `SELECT d.*, (SELECT COUNT(*) FROM orders o WHERE o.driver_id = d.id AND o.status IN ${ACTIVE}) AS active_count
       FROM drivers d WHERE d.is_available = 1
       ORDER BY active_count ASC, CASE WHEN d.last_assigned_at IS NULL THEN 0 ELSE 1 END, d.last_assigned_at ASC, d.id ASC`
    )
    .all()
    .filter((d) => d.active_count < config.maxStopsPerDriver)
    .filter((d) => !restaurantId || !d.run_restaurant_id || d.run_restaurant_id === restaurantId);
}

/** Pickup point for a batch: restaurant pin if set, else the driver's GPS (when
 *  re-planning at pickup), else the middle of the stops. */
function startPoint(batch, stops, driverId) {
  const r = events.getRestaurant(batch.event_id, batch.restaurant_id);
  if (r && Number.isFinite(r.lat) && Number.isFinite(r.lng)) return { lat: r.lat, lng: r.lng, known: true };
  const pos = driverId && require('./eta').driverPosition(driverId);
  if (pos) return { ...pos, known: true };
  const lat = stops.reduce((s, o) => s + o.lat, 0) / (stops.length || 1);
  const lng = stops.reduce((s, o) => s + o.lng, 0) / (stops.length || 1);
  return { lat, lng, known: false };
}

/** Re-plan the stop order for one driver's not-yet-picked-up orders in a batch. */
async function rerouteDriver(batchId, driverId) {
  const batch = db.prepare('SELECT * FROM batches WHERE id = ?').get(batchId);
  const stops = db
    .prepare("SELECT * FROM orders WHERE batch_id = ? AND driver_id = ? AND status IN ('accepted','preparing')")
    .all(batchId, driverId);
  if (!batch || !stops.length) return;
  const start = startPoint(batch, stops, driverId);
  const { route, notes } = await routing.orderStops(start, stops);
  const set = db.prepare('UPDATE orders SET route_seq = ? WHERE id = ?');
  db.transaction(() => route.forEach((o, i) => set.run(i + 1, o.id)))();
  const note = `${notes}${start.known ? '' : ' (no restaurant pin set - started from the middle of the stops)'}`;
  db.prepare('UPDATE batches SET route_notes = ? WHERE id = ?').run(note, batchId);
}

/** Assign drivers to every unassigned order of a closed batch. Returns number assigned. */
async function dispatchBatch(batchId) {
  const batch = db.prepare('SELECT * FROM batches WHERE id = ?').get(batchId);
  if (!batch || batch.status === 'open') return 0;
  const waiting = db.prepare("SELECT * FROM orders WHERE batch_id = ? AND driver_id IS NULL AND status IN ('accepted','preparing')").all(batchId);
  if (!waiting.length) return 0;

  const drivers = availableDrivers(batch.restaurant_id);
  if (!drivers.length) return 0;
  const k = Math.min(drivers.length, Math.ceil(waiting.length / config.maxStopsPerDriver));
  const start = startPoint(batch, waiting);

  // Sweep: sort stops by compass direction from the pickup point, then cut into k groups.
  const sorted = [...waiting].sort((a, b) => Math.atan2(a.lat - start.lat, a.lng - start.lng) - Math.atan2(b.lat - start.lat, b.lng - start.lng));
  const size = Math.ceil(sorted.length / k);
  let assigned = 0;
  const touched = new Set();
  for (let i = 0; i < k; i++) {
    const d = drivers[i];
    const room = config.maxStopsPerDriver - d.active_count;
    const group = sorted.slice(i * size, (i + 1) * size).slice(0, room);
    for (const o of group) {
      db.prepare("UPDATE orders SET driver_id = ?, updated_at = datetime('now') WHERE id = ?").run(d.id, o.id);
      addOrderEvent(o.id, o.status, `Driver assigned: ${d.name} (#${d.id})`);
      assigned++;
    }
    if (group.length) {
      db.prepare('UPDATE drivers SET last_assigned_at = ? WHERE id = ?').run(new Date().toISOString(), d.id);
      touched.add(d.id);
    }
  }
  for (const id of touched) await rerouteDriver(batchId, id);
  return assigned;
}

/** Retry dispatch for every closed batch that still has unassigned orders. */
async function dispatchPending() {
  const batches = db
    .prepare(
      `SELECT DISTINCT b.id FROM batches b JOIN orders o ON o.batch_id = b.id
       WHERE b.status IN ('cooking','ready') AND o.driver_id IS NULL AND o.status IN ('accepted','preparing') ORDER BY b.id`
    )
    .all();
  let n = 0;
  for (const b of batches) n += await dispatchBatch(b.id);
  return n;
}

/** Take an order off its driver (e.g. driver went off shift); it is re-dispatched. */
function unassignDriver(orderId, reason) {
  const o = db.prepare('SELECT status FROM orders WHERE id = ?').get(orderId);
  db.prepare("UPDATE orders SET driver_id = NULL, route_seq = NULL, updated_at = datetime('now') WHERE id = ?").run(orderId);
  if (o) addOrderEvent(orderId, o.status, `Driver unassigned${reason ? ': ' + reason : ''}`);
}

module.exports = { dispatchBatch, dispatchPending, unassignDriver, rerouteDriver, availableDrivers };
