/**
 * gpsRetention.js - Customer GPS privacy.
 *
 * Customer coordinates are only shown to the driver assigned to that order
 * and to the admin (and to the customer on their own tracking link).
 * A set time after an order is delivered or cancelled (admin setting
 * gps_retention_hours, default 24), or after its event is no longer the
 * active one, the coordinates are blanked: lat/lng set to 0 (the columns are
 * NOT NULL), accuracy cleared, and location_purged_at stamped. Views treat a
 * purged order as "no location". Runs every 15 s with the server tick.
 */
const { db } = require('./db');
const settings = require('./settings');

function hours() {
  return settings.live().gps_retention_hours;
}

/** Blank coordinates that are past the retention time. Returns how many orders were blanked. */
function purge(now = new Date()) {
  const h = hours();
  const cutoff = new Date(now.getTime() - h * 3600e3).toISOString();
  const cutoffSql = cutoff.replace('T', ' ').slice(0, 19); // updated_at uses datetime('now') format
  let active = null;
  try { active = require('./events').getActiveEventId(); } catch { active = null; }
  const r = db.prepare(
    `UPDATE orders SET lat = 0, lng = 0, location_accuracy_m = NULL, location_purged_at = ?
     WHERE location_purged_at IS NULL AND (
       (status = 'delivered' AND ((delivered_at IS NOT NULL AND delivered_at <= ?) OR (delivered_at IS NULL AND updated_at <= ?)))
       OR (status = 'cancelled' AND updated_at <= ?)
       OR (status IN ('delivered','cancelled') AND event_id != ? AND updated_at <= ?)
     )`
  ).run(now.toISOString(), cutoff, cutoffSql, cutoffSql, active || '', cutoffSql);
  return r.changes;
}

/** Coordinates to show for an order, or nulls when they were blanked. */
function coords(o) {
  if (!o || o.location_purged_at) return { lat: null, lng: null };
  return { lat: o.lat, lng: o.lng };
}

module.exports = { purge, coords, hours };
