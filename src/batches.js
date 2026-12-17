/**
 * batches.js - Batch ordering ("order windows").
 *
 * How a festival restaurant works (Michael's rules):
 *   1. Each restaurant takes orders during a ONE-HOUR window (ORDER_WINDOW_MINUTES).
 *   2. When the window closes, the kitchen starts cooking every order from
 *      that window. It has 30 MINUTES (PREP_MINUTES) until pickup.
 *   3. Drivers pick up the whole batch at once at the pickup time and deliver
 *      in the order chosen by the route planner (see routing.js).
 *
 * Batch status:  upcoming -> open -> cooking -> ready -> out (picked up) -> done
 *
 * A restaurant's FIRST window opens when it (or the admin) presses "Open order
 * window", or at a time listed in its "window_starts" in the event file.
 *
 * MISSED THE WINDOW? GO IN THE NEXT HOUR (Michael's rule): once a restaurant
 * has started service, its windows roll on back-to-back, one hour each. An
 * order that arrives after a window closed (while that batch is cooking or
 * out for delivery) is NOT refused - it joins the restaurant's next hour slot,
 * which starts where the last one ended. Customers are told which window
 * they're in before checkout. Before the first window of the day, orders
 * join the next scheduled window (status "upcoming" = pre-orders).
 * HOURLY CAP: each restaurant takes at most `hourly_cap` orders per window
 * (default HOURLY_ORDER_CAP = 10, editable on its page). A full window sends
 * new orders to the next one, which starts when the full one closes.
 * "Stop taking orders" on the dashboard ends service: no new orders at all.
 * WINDOWS CLOSE ON THE CLOCK (Michael, t88u / t119u): each restaurant has a `window_offset`
 * (minutes past the hour its windows close on). Close times stay on two waves, :00 and :30,
 * even when there are more than two restaurants: new slots are assigned to the less-used
 * wave (tie goes to :00), so restaurant 3 shares the hour with restaurant 1, restaurant 4
 * shares :30 with restaurant 2, and so on. The organizer can still move a restaurant.
 * Every window ends on the restaurant's next boundary, never "60 minutes after the tap": a window
 * opened at 6:50 runs to 7:00 (offset 0) or 7:30 (offset 30), then they roll hourly.
 * It always closes at the very next boundary, even if that's only minutes away (t89u).
 * Only the organizer (admin) sets the offset; restaurant owners can't (t89u).
 * "CLOSE NOW" ends ordering early but keeps the schedule: cooking starts at the
 * boundary and pickup is boundary + 30 min, exactly as if the window had run its
 * full time, so drivers always pick up at :00 / :30. The next window opens at the
 * boundary as usual; orders placed after an early close pre-order into it.
 * Boundaries use the server clock (TZ=America/New_York on Render).
 * tick() runs every 15 seconds to close windows and update batch status.
 */
const config = require('./config');
const settings = require('./settings');
const { db } = require('./db');
const events = require('./events');
const orders = require('./orders');

const MIN = 60 * 1000;
const iso = (d) => new Date(d).toISOString();
const nowIso = () => new Date().toISOString();

function getBatch(id) {
  return db.prepare('SELECT * FROM batches WHERE id = ?').get(id) || null;
}

/** The currently open window for a restaurant, or null. */
function getOpenBatch(eventId, restaurantId) {
  return (
    db.prepare("SELECT * FROM batches WHERE event_id = ? AND restaurant_id = ? AND status = 'open' AND closes_at > ? ORDER BY id DESC LIMIT 1")
      .get(eventId, restaurantId, nowIso()) || null
  );
}

/** A not-yet-open (pre-order) window for a restaurant, or null. */
function getUpcomingBatch(eventId, restaurantId) {
  return db.prepare("SELECT * FROM batches WHERE event_id = ? AND restaurant_id = ? AND status = 'upcoming' ORDER BY opens_at LIMIT 1").get(eventId, restaurantId) || null;
}

/** This restaurant's window length in minutes (its own setting, else the admin default). */
function windowMinutes(r) {
  const n = Number(r && r.window_minutes);
  if (Number.isInteger(n) && n >= 15 && n <= 180) return n;
  const g = settings.live().order_window_minutes;
  return Number.isInteger(g) && g >= 15 ? g : 60;
}

/** Minutes after a window closes before pickup (its own setting, else the admin default). */
function prepMinutes(r) {
  const n = Number(r && r.prep_minutes);
  if (Number.isInteger(n) && n >= 0 && n <= 180) return n;
  const g = settings.live().prep_minutes;
  return Number.isInteger(g) && g >= 0 ? g : 30;
}

/** Minutes past the hour this restaurant's windows close on (0-59; its setting, else the slot default). */
function windowOffset(r) {
  const W = windowMinutes(r);
  return events.chosenWindowOffset(r) % W;
}

/** Window boundaries for r: local midnight + offset + k * window length. Returns the first one >= t. */
function boundaryAtOrAfter(r, t) {
  const W = windowMinutes(r) * MIN;
  const mid = new Date(t); mid.setHours(0, 0, 0, 0);
  const base = mid.getTime() - 24 * 60 * MIN + windowOffset(r) * MIN; // start a day back so the offset never overshoots
  return base + Math.ceil((t - base) / W) * W;
}
/** The latest boundary <= t. */
function boundaryAtOrBefore(r, t) {
  const b = boundaryAtOrAfter(r, t);
  return b === t ? b : b - windowMinutes(r) * MIN;
}
/** When a window that opens at `opens` closes: the very next boundary after it. */
function alignedClose(r, opens) {
  return boundaryAtOrAfter(r, opens + 1);
}

function insertBatch(eventId, r, opens, status) {
  const closes = alignedClose(r, opens);
  const info = db
    .prepare('INSERT INTO batches (event_id, restaurant_id, restaurant_name, opens_at, closes_at, pickup_at, status) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(eventId, r.id, r.name, iso(opens), iso(closes), iso(closes + prepMinutes(r) * MIN), status);
  return getBatch(info.lastInsertRowid);
}

/**
 * Which window a NEW order for this restaurant goes into right now.
 *   1. the open window, if there is one;
 *   2. else, if the restaurant already started service (has an earlier window),
 *      the NEXT hour slot: starts where the last window ended, moved forward
 *      in 1-hour steps until it contains "now";
 *   3. else a pre-order ("upcoming") window: an existing one, or the next time
 *      in "window_starts";
 *   4. else null (the restaurant hasn't started taking orders).
 * Paused restaurants ("Stop taking orders") always get null.
 * With create=false nothing is written - used to SHOW the window before checkout.
 * @returns batch row | plan {opens_at, closes_at, pickup_at, status, planned:true} | null
 */
function targetWindow(eventId, restaurantId, { create = false } = {}) {
  closeDueWindows();
  const r = events.getRestaurant(eventId, restaurantId);
  if (!r || !events.isListed(r) || r.paused) return null;
  const plan = (opens, status) => {
    if (create) return insertBatch(eventId, r, opens, status);
    const closes = alignedClose(r, opens);
    return { opens_at: iso(opens), closes_at: iso(closes), pickup_at: iso(closes + prepMinutes(r) * MIN), status, planned: true };
  };
  let w = getOpenBatch(eventId, restaurantId) || getUpcomingBatch(eventId, restaurantId);
  if (!w) {
    const last = db.prepare("SELECT * FROM batches WHERE event_id = ? AND restaurant_id = ? AND status != 'upcoming' ORDER BY closes_at DESC LIMIT 1").get(eventId, restaurantId);
    if (last) {
      const now = Date.now();
      let opens = Date.parse(last.closes_at);
      // Missed the last window: join the slot running now (skip whole empty hours), still on the clock.
      if (now >= alignedClose(r, opens)) opens = Math.max(opens, boundaryAtOrBefore(r, now));
      w = plan(opens, opens > now ? 'upcoming' : 'open');
    } else {
      const next = nextScheduled(r);
      w = next ? plan(Date.parse(next), 'upcoming') : null;
    }
  }
  // Hourly cap: a full window sends the order to the next one (up to a day ahead).
  const cap = hourlyCap(r);
  let full = false;
  for (let i = 0; w && w.id && i < 24 && liveCount(w.id) >= cap; i++) {
    full = true;
    const nextOpens = Date.parse(w.closes_at);
    w = db.prepare("SELECT * FROM batches WHERE event_id = ? AND restaurant_id = ? AND status IN ('upcoming','open') AND opens_at = ?").get(eventId, restaurantId, iso(nextOpens))
      || plan(nextOpens, 'upcoming');
  }
  if (w && full) w = { ...w, reason: 'full' };
  return w;
}

/** This restaurant's orders-per-window limit (its own setting, else HOURLY_ORDER_CAP). */
function hourlyCap(r) {
  const n = Number(r && r.hourly_cap);
  return Number.isInteger(n) && n > 0 ? n : settings.live().hourly_order_cap;
}

/** Orders counted against a window's cap (everything except cancelled). */
function liveCount(batchId) {
  return db.prepare("SELECT COUNT(*) AS n FROM orders WHERE batch_id = ? AND status != 'cancelled'").get(batchId).n;
}

/** Open a window now (or at `start`). Returns the open batch (existing one if already open). */
function openWindow(eventId, restaurantId, start = Date.now()) {
  const existing = getOpenBatch(eventId, restaurantId);
  if (existing) return existing;
  const r = events.getRestaurant(eventId, restaurantId);
  if (!r) throw Object.assign(new Error('Restaurant not found.'), { status: 404 });
  if (!events.isListed(r)) throw Object.assign(new Error('Add a restaurant name and at least one menu item before opening a window.'), { status: 409 });
  // Opening now (early or on time) turns the pre-order window into the open one,
  // so pre-orders are never stranded in a slot that hasn't started.
  const up = getUpcomingBatch(eventId, restaurantId);
  if (up) {
    const o = Math.min(new Date(start).getTime(), Date.parse(up.opens_at));
    const c = alignedClose(r, o);
    db.prepare("UPDATE batches SET status = 'open', opens_at = ?, closes_at = ?, pickup_at = ? WHERE id = ?")
      .run(iso(o), iso(c), iso(c + prepMinutes(r) * MIN), up.id);
    return getBatch(up.id);
  }
  const opens = new Date(start).getTime();
  const closes = alignedClose(r, opens); // runs to the next :00 / :30 boundary, not 60 min from the tap
  const info = db
    .prepare('INSERT INTO batches (event_id, restaurant_id, restaurant_name, opens_at, closes_at, pickup_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(eventId, restaurantId, r.name, iso(opens), iso(closes), iso(closes + prepMinutes(r) * MIN));
  return getBatch(info.lastInsertRowid);
}

// Unpaid card checkouts younger than this move to the next window at close;
// older ones are treated as abandoned and cancelled. (ASSUMPTION, see README.)
const UNPAID_CARRY_MINUTES = 30;

/**
 * Close a window (on time, or early when the restaurant presses "Close now").
 * Every paid / pay-on-delivery order moves to "preparing" and the batch is
 * handed to dispatch. A card checkout still being paid is MOVED to the next
 * hour slot (not cancelled), unless it is abandoned (older than 30 min) or the
 * restaurant has stopped taking orders.
 */
function closeWindow(batchId) {
  const b = getBatch(batchId);
  if (!b || b.status !== 'open') return b;
  // Closing early only stops new orders: closes_at (cooking start) and pickup_at stay on the
  // fixed :00 / :30 schedule so drivers' pickup times never move (Michael, t89u).
  db.prepare("UPDATE batches SET status = 'cooking' WHERE id = ?").run(b.id);
  const pickupAt = b.pickup_at;

  const list = db.prepare("SELECT * FROM orders WHERE batch_id = ? AND status IN ('placed','accepted')").all(b.id);
  for (const o of list) {
    if (o.payment_status === 'awaiting_payment') {
      const age = Date.now() - Date.parse(String(o.created_at).replace(' ', 'T') + (String(o.created_at).includes('Z') ? '' : 'Z'));
      const next = age < UNPAID_CARRY_MINUTES * MIN && targetWindow(b.event_id, b.restaurant_id, { create: true });
      if (next && next.id) {
        db.prepare("UPDATE orders SET batch_id = ?, route_seq = NULL, updated_at = datetime('now') WHERE id = ?").run(next.id, o.id);
        orders.addOrderEvent(o.id, o.status, `Missed the window - moved to the next one (${iso(next.opens_at)} to ${iso(next.closes_at)})`);
      } else {
        orders.setStatus(o.id, 'cancelled', 'Order window closed before payment was completed');
      }
      continue;
    }
    if (o.status === 'placed') orders.setStatus(o.id, 'accepted', 'Order window closed - accepted');
    orders.setStatus(o.id, 'preparing', `Order window closed - cooking from ${iso(b.closes_at)}, pickup at ${iso(pickupAt)}`);
  }
  // If the kitchen already bumped every ticket during the window, flip the batch now.
  // Empty windows stay "cooking" — they are not ready just because there is nothing left to bump.
  const stats = db.prepare(
    "SELECT SUM(CASE WHEN ready_for_pickup = 0 THEN 1 ELSE 0 END) AS waiting, COUNT(*) AS live FROM orders WHERE batch_id = ? AND status != 'cancelled' AND IFNULL(payment_status,'') != 'awaiting_payment'"
  ).get(b.id);
  if (stats.live > 0 && stats.waiting === 0) markReady(b.id);
  // Routes and the 15s tick call dispatch after this returns, so tests that
  // close a window synchronously still get a batch object back immediately.
  return getBatch(b.id);
}

/** Restaurant pressed "Batch ready": every cooking order is ready for pickup. */
function markReady(batchId) {
  const b = getBatch(batchId);
  if (!b) throw Object.assign(new Error('Batch not found.'), { status: 404 });
  if (b.status === 'open') throw Object.assign(new Error('Close the order window first.'), { status: 409 });
  if (b.status !== 'cooking') return b;
  db.prepare("UPDATE batches SET status = 'ready' WHERE id = ?").run(b.id);
  const list = db.prepare("SELECT id FROM orders WHERE batch_id = ? AND status = 'preparing' AND ready_for_pickup = 0").all(b.id);
  for (const o of list) {
    db.prepare("UPDATE orders SET ready_for_pickup = 1, updated_at = datetime('now') WHERE id = ?").run(o.id);
    orders.addOrderEvent(o.id, 'preparing', 'Batch ready for pickup');
  }
  return getBatch(b.id);
}

/** Kitchen bumped (or recalled) one ticket. When every ticket in a cooking batch is bumped, the batch goes ready. */
function setOrderReady(orderId, ready) {
  const o = db.prepare('SELECT * FROM orders WHERE id = ?').get(orderId);
  if (!o) throw Object.assign(new Error('Order not found.'), { status: 404 });
  if (['cancelled', 'delivered', 'out_for_delivery'].includes(o.status)) {
    throw Object.assign(new Error('That order is no longer in the kitchen.'), { status: 409 });
  }
  const b = getBatch(o.batch_id);
  if (!b) throw Object.assign(new Error('Batch not found.'), { status: 404 });
  const flag = ready ? 1 : 0;
  db.prepare("UPDATE orders SET ready_for_pickup = ?, updated_at = datetime('now') WHERE id = ?").run(flag, o.id);
  orders.addOrderEvent(o.id, o.status, ready ? 'Ticket bumped: ready for pickup' : 'Ticket recalled: back on the board');
  if (ready && b.status === 'cooking') {
    const left = db.prepare(
      "SELECT COUNT(*) AS n FROM orders WHERE batch_id = ? AND status != 'cancelled' AND IFNULL(payment_status,'') != 'awaiting_payment' AND ready_for_pickup = 0"
    ).get(b.id).n;
    if (left === 0) markReady(b.id);
  } else if (!ready && b.status === 'ready') {
    const out = db.prepare("SELECT COUNT(*) AS n FROM orders WHERE batch_id = ? AND status IN ('out_for_delivery','delivered')").get(b.id).n;
    if (!out) db.prepare("UPDATE batches SET status = 'cooking' WHERE id = ?").run(b.id);
  }
  return getBatch(b.id);
}

/** Recompute out/done from the orders in the batch. */
function refreshStatus(batchId) {
  const b = getBatch(batchId);
  if (!b || ['open', 'done'].includes(b.status)) return;
  const counts = db.prepare('SELECT status, COUNT(*) AS n FROM orders WHERE batch_id = ? GROUP BY status').all(b.id);
  const n = Object.fromEntries(counts.map((c) => [c.status, c.n]));
  const live = (n.placed || 0) + (n.accepted || 0) + (n.preparing || 0);
  const out = n.out_for_delivery || 0;
  if (!live && !out) db.prepare("UPDATE batches SET status = 'done' WHERE id = ?").run(b.id);
  else if (!live && out) db.prepare("UPDATE batches SET status = 'out' WHERE id = ?").run(b.id);
}

/** Open any scheduled windows ("window_starts") of the active event that are due now. */
function openScheduledWindows() {
  const ev = events.getActiveEvent();
  if (!ev) return;
  const now = Date.now();
  for (const r of ev.restaurants) {
    for (const t of r.window_starts || []) {
      const start = Date.parse(t); // no zone in the string = server local time
      if (!(start <= now && now < start + windowMinutes(r) * MIN)) continue;
      const already = db.prepare('SELECT 1 FROM batches WHERE event_id = ? AND restaurant_id = ? AND opens_at = ?').get(ev.id, r.id, iso(start));
      if (already || getOpenBatch(ev.id, r.id) || !events.isListed(r) || r.paused) continue;
      openWindow(ev.id, r.id, start);
    }
  }
}

/** Close every open window whose hour is up; open pre-order windows that are due. */
function closeDueWindows() {
  db.prepare("SELECT id FROM batches WHERE status = 'open' AND closes_at <= ?").all(nowIso()).forEach((b) => closeWindow(b.id));
  db.prepare("UPDATE batches SET status = 'open' WHERE status = 'upcoming' AND opens_at <= ? AND closes_at > ?").run(nowIso(), nowIso());
}

/** Runs every 15 s from server.js. */
function tick() {
  openScheduledWindows();
  closeDueWindows();
  db.prepare("SELECT id FROM batches WHERE status IN ('cooking','ready','out')").all().forEach((b) => refreshStatus(b.id));
}

/** Next scheduled window start for a restaurant (ISO) or null. */
function nextScheduled(r) {
  const now = Date.now();
  const next = (r.window_starts || []).map(Date.parse).filter((t) => t > now).sort((a, b) => a - b)[0];
  return next ? iso(next) : null;
}

/** Batches for one restaurant (newest first) with order counts / revenue. */
function listForRestaurant(eventId, restaurantId, slot) {
  const r = slot || events.getRestaurant(eventId, restaurantId);
  const minBatchId = r && Number.isFinite(r.wiped_batch_id) ? r.wiped_batch_id : 0;
  return db
    .prepare(
      `SELECT b.*,
         (SELECT COUNT(*) FROM orders o WHERE o.batch_id = b.id AND o.status != 'cancelled' AND o.payment_status != 'awaiting_payment') AS order_count,
         (SELECT COALESCE(SUM(subtotal_cents), 0) FROM orders o WHERE o.batch_id = b.id AND o.status != 'cancelled' AND o.payment_status != 'awaiting_payment') AS food_revenue_cents,
         (SELECT COALESCE(SUM(tip_restaurant_cents), 0) FROM orders o WHERE o.batch_id = b.id AND o.status != 'cancelled' AND o.payment_status != 'awaiting_payment') AS tip_cents
       FROM batches b WHERE b.event_id = ? AND b.restaurant_id = ? AND b.id > ? ORDER BY b.opens_at DESC LIMIT 24`
    )
    .all(eventId, restaurantId, minBatchId)
    .filter((b) => !events.isBatchBeforeWipe(r, b));
}

module.exports = { windowOffset, windowMinutes, prepMinutes, alignedClose, boundaryAtOrAfter, hourlyCap, liveCount, getBatch, getOpenBatch, getUpcomingBatch, targetWindow, closeDueWindows, openWindow, closeWindow, markReady, setOrderReady, refreshStatus, tick, nextScheduled, listForRestaurant };
