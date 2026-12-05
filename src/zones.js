/**
 * zones.js - Delivery location checks.
 *
 * Festival deliveries go to a CAMPSITE / SITE NUMBER (plus an optional note
 * like "blue tent by the water tower"). A street address is optional.
 *
 * The ZIP-code zone check is OFF by default (ZONE_CHECK=off). When it's on,
 * any order with a street address must have a ZIP from DELIVERY_ZIPS.
 * ASSUMPTION: the DELIVERY_ZIPS values are placeholders.
 */
const config = require('./config');
const settings = require('./settings');

/** Normalise "10001-1234" -> "10001"; returns null if not a US ZIP. */
function normaliseZip(zip) {
  const m = String(zip || '').trim().match(/^(\d{5})(-\d{4})?$/);
  return m ? m[1] : null;
}

/**
 * Check a ZIP against the zone list.
 * @param {string} zip
 * @param {boolean} required - true when the order has a street address and ZONE_CHECK is on
 * @returns {{ok:boolean, zip:string|null, reason?:string}}
 */
function checkZone(zip, required = settings.live().zone_check) {
  const raw = String(zip || '').trim();
  const z = normaliseZip(raw);
  if (!raw && !required) return { ok: true, zip: null };
  if (!z) return { ok: false, zip: null, reason: 'Please enter a valid 5-digit ZIP code.' };
  if (settings.live().zone_check && settings.live().delivery_zips.length && !settings.live().delivery_zips.includes(z)) {
    return { ok: false, zip: z, reason: `Sorry, we don't deliver to ${z} yet.` };
  }
  return { ok: true, zip: z };
}

module.exports = { checkZone, normaliseZip };
