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
 * TEAMS (smart / auto routing, Michael t97u): a driver whose team (drivers.run_restaurant_id)
 * is this restaurant belongs to its team. When the restaurant has team drivers on shift, the
 * whole batch is split between ALL of them (teamSplit.js: balanced counts, one compact area
 * each, nearest stop first), instead of the "as few drivers as needed" rule above. One team
 * driver on shift gets the batch (up to MAX_STOPS_PER_DRIVER, default 5). With no team
 * driver on shift it falls back to the behaviour above (unassigned drivers). Each team
 * driver is capped at MAX_STOPS_PER_DRIVER (5); leftover stops stay unassigned so a
 * 10-order window splits 5 and 5 between two teammates.
 * The split happens when the window closes (drivers see their stops while the food cooks) and
 * re-balances by itself when a team driver goes on/off shift or changes team, as long as the
 * driver hasn't accepted the stop yet. Admin can force a fresh split (resplitBatch).
 *
 * If no driver is free, orders wait and dispatchPending() retries (every tick,
 * when a driver comes on shift, or when an admin presses "Re-run dispatch").
 */
const config = require('./config');
const settings = require('./settings');
const { db } = require('./db');
const events = require('./events');
const { addOrderEvent } = require('./orders');
const routing = require('./routing');
const { splitStops, cappedSizes } = require('./teamSplit');

const ACTIVE = "('accepted','preparing','out_for_delivery')";

/**
 * On-shift drivers with spare capacity, least busy first. With a restaurant id,
 * only drivers whose "Today's run" is that restaurant (or not set) qualify.
 */
function availableDrivers(restaurantId = null) {
  return db
    .prepare(
      `SELECT d.*, (SELECT COUNT(*) FROM orders o WHERE o.driver_id = d.id AND o.status IN ${ACTIVE}) AS active_count
       FROM drivers d WHERE d.is_available = 1 AND IFNULL(d.is_active, 1) = 1
       ORDER BY active_count ASC, CASE WHEN d.last_assigned_at IS NULL THEN 0 ELSE 1 END, d.last_assigned_at ASC, d.id ASC`
    )
    .all()
    .filter((d) => d.active_count < settings.live().max_stops_per_driver)
    .filter((d) => !restaurantId || !d.run_restaurant_id || d.run_restaurant_id === restaurantId)
    .filter((d) => worksEvent(d, activeEventId()));
}

// Per-event drivers: drivers.event_id NULL = works any event; otherwise only that event.
function activeEventId() {
  try { return events.getActiveEventId(); } catch { return null; }
}
function worksEvent(driver, eventId) {
  return !driver || !driver.event_id || !eventId || driver.event_id === eventId;
}

/** On-shift drivers teamed to this restaurant (no stop cap), least busy first. */
function teamDrivers(restaurantId) {
  if (!restaurantId) return [];
  return db
    .prepare(
      `SELECT d.*, (SELECT COUNT(*) FROM orders o WHERE o.driver_id = d.id AND o.status IN ${ACTIVE}) AS active_count
       FROM drivers d WHERE d.is_available = 1 AND IFNULL(d.is_active, 1) = 1 AND d.run_restaurant_id = ?
       ORDER BY active_count ASC, CASE WHEN d.last_assigned_at IS NULL THEN 0 ELSE 1 END, d.last_assigned_at ASC, d.id ASC`
    )
    .all(restaurantId)
    .filter((d) => worksEvent(d, activeEventId()));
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

  const team = teamDrivers(batch.restaurant_id);
  if (team.length) return dispatchToTeam(batch, waiting, team);

  // Prefer drivers already on this restaurant (or with no team). If nobody
  // qualifies — e.g. every on-shift driver is teamed to the other restaurant —
  // fall back to any on-shift driver with spare capacity so the food is not
  // left sitting with no one assigned.
  let drivers = availableDrivers(batch.restaurant_id);
  let fallback = false;
  if (!drivers.length) {
    drivers = availableDrivers(null);
    fallback = drivers.length > 0;
  }
  if (!drivers.length) return 0;
  const k = Math.min(drivers.length, Math.ceil(waiting.length / settings.live().max_stops_per_driver));
  const start = startPoint(batch, waiting);

  // Sweep: sort stops by compass direction from the pickup point, then cut into k groups.
  const sorted = [...waiting].sort((a, b) => Math.atan2(a.lat - start.lat, a.lng - start.lng) - Math.atan2(b.lat - start.lat, b.lng - start.lng));
  const size = Math.ceil(sorted.length / k);
  let assigned = 0;
  const touched = new Set();
  for (let i = 0; i < k; i++) {
    const d = drivers[i];
    const room = settings.live().max_stops_per_driver - d.active_count;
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
  if (fallback) {
    const ev = events.getRestaurant(batch.event_id, batch.restaurant_id);
    const name = (ev && ev.name) || batch.restaurant_id;
    const note = `No ${name} team driver was on shift, so these orders were given to any available driver.`;
    const prev = batch.route_notes || '';
    if (!prev.includes('any available driver')) {
      db.prepare('UPDATE batches SET route_notes = ? WHERE id = ?').run((prev ? prev + ' ' : '') + note, batchId);
    }
  }
  return assigned;
}

/** Smart split of `pool` between the restaurant's on-shift team drivers. Returns number assigned. */
async function dispatchToTeam(batch, pool, team) {
  const start = startPoint(batch, pool);
  const sizes = cappedSizes(pool.length, team.map((d) => d.active_count), settings.live().max_stops_per_driver);
  const groups = splitStops(start, pool, sizes);
  let assigned = 0;
  const touched = [];
  const upd = db.prepare("UPDATE orders SET driver_id = ?, updated_at = datetime('now') WHERE id = ?");
  groups.forEach((group, i) => {
    const d = team[i];
    for (const o of group) {
      upd.run(d.id, o.id);
      addOrderEvent(o.id, o.status, `Driver assigned: ${d.name} (#${d.id}) - team split${team.length > 1 ? ` between ${team.length} drivers` : ''}`);
      assigned++;
    }
    if (group.length) {
      db.prepare('UPDATE drivers SET last_assigned_at = ? WHERE id = ?').run(new Date().toISOString(), d.id);
      touched.push({ d, n: group.length });
    }
  });
  for (const t of touched) await rerouteDriver(batch.id, t.d.id);
  const leftover = pool.length - assigned;
  const note = `Smart split between ${team.length} team driver${team.length === 1 ? '' : 's'}: ${touched.map((t) => `${t.d.name} ${t.n} stop${t.n === 1 ? '' : 's'}`).join(', ')}. ` +
    `Each driver gets one area; stops ordered nearest-first (+ 2-opt).` +
    (leftover ? ` ${leftover} left unassigned (each driver takes up to ${settings.live().max_stops_per_driver} stops).` : '');
  db.prepare('UPDATE batches SET route_notes = ? WHERE id = ?').run(note, batch.id);
  return assigned;
}

/**
 * Re-split a closed batch between its team. Orders already picked up never move.
 * force = true (admin button): every not-yet-picked-up order is re-dealt, including ones a
 * driver accepted. force = false (automatic, when the team changes): only unassigned orders
 * and ones their driver hasn't accepted are re-dealt, and nothing moves if the counts are
 * already within 1 of each other. Returns the number of orders (re)assigned.
 */
async function resplitBatch(batchId, { force = false } = {}) {
  const batch = db.prepare('SELECT * FROM batches WHERE id = ?').get(batchId);
  if (!batch || !['cooking', 'ready'].includes(batch.status)) return 0;
  const team = teamDrivers(batch.restaurant_id);
  if (!team.length) return 0;
  const open = db.prepare("SELECT * FROM orders WHERE batch_id = ? AND status IN ('accepted','preparing')").all(batchId);
  const movable = open.filter((o) => force || !o.driver_id || !o.driver_accepted_at || !team.some((d) => d.id === o.driver_id));
  if (!movable.length) return 0;
  if (!force) {
    const counts = new Map(team.map((d) => [d.id, open.filter((o) => o.driver_id === d.id).length]));
    const vals = [...counts.values()];
    const strays = open.some((o) => o.driver_id && !counts.has(o.driver_id));
    if (!open.some((o) => !o.driver_id) && !strays && Math.max(...vals) - Math.min(...vals) <= 1) return 0;
  }
  for (const o of movable) if (o.driver_id) unassignDriver(o.id, force ? 'admin re-split' : 'team changed');
  return dispatchBatch(batchId);
}

/** Re-balance the current batches of one restaurant (call when its team or shifts change). */
async function rebalanceRestaurant(restaurantId) {
  if (!restaurantId) return 0;
  const list = db.prepare("SELECT id FROM batches WHERE restaurant_id = ? AND status IN ('cooking','ready') ORDER BY id").all(restaurantId);
  let n = 0;
  for (const b of list) n += await resplitBatch(b.id);
  return n;
}

/**
 * Put a driver on a restaurant's team (rid) or take them off teams (null = any restaurant).
 * Unpicked orders from other restaurants are handed back, then both teams re-balance.
 */
async function assignTeam(driverId, rid) {
  const d = db.prepare('SELECT * FROM drivers WHERE id = ?').get(driverId);
  if (!d) throw Object.assign(new Error('Driver not found.'), { status: 404 });
  const ev = events.getActiveEvent();
  if (rid && !(ev && ev.restaurants.some((r) => r.id === rid))) throw Object.assign(new Error("Pick one of this weekend's restaurants."), { status: 400 });
  const before = d.run_restaurant_id || null;
  db.prepare('UPDATE drivers SET run_restaurant_id = ? WHERE id = ?').run(rid || null, driverId);
  if (rid) {
    db.prepare("SELECT id FROM orders WHERE driver_id = ? AND restaurant_id != ? AND status IN ('accepted','preparing')").all(driverId, rid)
      .forEach((o) => unassignDriver(o.id, "driver switched teams to another restaurant"));
  }
  await dispatchPending();
  await rebalanceRestaurant(rid);
  if (before && before !== rid) await rebalanceRestaurant(before);
  return { id: driverId, run_restaurant_id: rid || null };
}

/** Team a brand-new driver joins by default: the listed restaurant with the fewest team drivers. */
function defaultTeamFor() {
  const ev = events.getActiveEvent();
  const list = ev ? ev.restaurants.filter(events.isListed) : [];
  if (!list.length) return null;
  const count = (id) => db.prepare('SELECT COUNT(*) AS n FROM drivers WHERE run_restaurant_id = ?').get(id).n;
  return list.map((r) => ({ id: r.id, n: count(r.id) })).sort((a, b) => a.n - b.n)[0].id;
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


/**
 * Closed batches that still have unassigned cooking/ready orders.
 * Used so the admin screen can warn, and so drivers can still see work
 * waiting even when auto-assign had no one to give it to.
 */
function unassignedWaiting(eventId) {
  const sql = `SELECT b.id AS batch_id, b.event_id, b.restaurant_id, b.status AS batch_status, b.pickup_at,
      COUNT(*) AS order_count
    FROM orders o JOIN batches b ON b.id = o.batch_id
    WHERE b.status IN ('cooking','ready') AND o.driver_id IS NULL AND o.status IN ('accepted','preparing')
      ${eventId ? "AND b.event_id = ?" : ""}
    GROUP BY b.id
    ORDER BY b.pickup_at ASC`;
  const rows = eventId ? db.prepare(sql).all(eventId) : db.prepare(sql).all();
  return rows.map((r) => {
    const rest = events.getRestaurant(r.event_id, r.restaurant_id);
    const name = (rest && rest.name) || r.restaurant_id;
    const teamOn = teamDrivers(r.restaurant_id).length;
    const anyOn = availableDrivers(null).length;
    const why = !anyOn
      ? 'No driver is on shift.'
      : !teamOn
        ? `No driver on the ${name} team is on shift.`
        : 'Drivers may be at the 10-stop cap.';
    const ready = r.batch_status === 'ready';
    return {
      ...r,
      restaurant_name: name,
      ready,
      message: `${r.order_count} order${r.order_count === 1 ? '' : 's'} at ${name} ${ready ? 'are ready for pickup' : 'are waiting'} and have no driver. ${why}`,
    };
  });
}

/**
 * Can this driver take an unassigned order? Same team, no team, or no one on that team is on shift.
 * Once the kitchen has marked the batch READY (batchStatus === 'ready') any driver can take it:
 * a team only decides who gets the work first, it must never leave ready food with no button.
 */
function canClaim(driver, order, batchStatus) {
  if (!driver || !order || order.driver_id) return false;
  if (['delivered', 'cancelled', 'out_for_delivery'].includes(order.status)) return false;
  if (!worksEvent(driver, order.event_id)) return false; // driver is assigned to another event
  if (batchStatus === 'ready') return true;
  if (!driver.run_restaurant_id || driver.run_restaurant_id === order.restaurant_id) return true;
  return teamDrivers(order.restaurant_id).length === 0;
}

module.exports = { dispatchBatch, dispatchPending, unassignDriver, rerouteDriver, availableDrivers, teamDrivers, resplitBatch, rebalanceRestaurant, assignTeam, defaultTeamFor, unassignedWaiting, canClaim };

