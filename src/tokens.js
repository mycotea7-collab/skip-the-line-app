/**
 * tokens.js - Login links and codes for restaurants and drivers.
 *
 * No role-picker page: each person goes straight to their own part of the site.
 *   - A long random TOKEN goes inside their QR code link:
 *       restaurant  BASE_URL/r?token=...   -> their dashboard (or menu setup if empty)
 *       driver      BASE_URL/d?token=...   -> their driver map/route
 *   - A short CODE they can type at BASE_URL/r or BASE_URL/d instead,
 *       e.g. R4M9XT (restaurants start with R, drivers with D).
 * Whoever has the token/code gets in, so treat printed QR codes like keys.
 * The admin can replace them any time ("New code"), which disables the old ones.
 */
const crypto = require('crypto');
const { db } = require('./db');

// No 0/O, 1/I/L so codes are easy to read off a card.
const ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
const newToken = () => crypto.randomBytes(18).toString('base64url');
function newCode(prefix, table) {
  for (;;) {
    let c = prefix;
    for (const b of crypto.randomBytes(5)) c += ALPHABET[b % ALPHABET.length];
    if (!db.prepare(`SELECT 1 FROM ${table} WHERE code = ?`).get(c)) return c;
  }
}
/** Normalise what someone typed: "r4m 9xt" -> "R4M9XT". */
const cleanCode = (s) => String(s || '').toUpperCase().replace(/[^0-9A-Z]/g, '').slice(0, 12);

// ---------- Restaurants (one token + code per restaurant slot per event) ----------
function getOrCreateRow(eventId, restaurantId) {
  const find = () => db.prepare('SELECT token, code FROM restaurant_tokens WHERE event_id = ? AND restaurant_id = ?').get(eventId, restaurantId);
  const row = find();
  if (!row) {
    db.prepare('INSERT INTO restaurant_tokens (token, event_id, restaurant_id, code) VALUES (?, ?, ?, ?)')
      .run(newToken(), eventId, restaurantId, newCode('R', 'restaurant_tokens'));
  } else if (!row.code) {
    db.prepare('UPDATE restaurant_tokens SET code = ? WHERE token = ?').run(newCode('R', 'restaurant_tokens'), row.token);
  }
  return find();
}
const getOrCreate = (eventId, restaurantId) => getOrCreateRow(eventId, restaurantId).token;

function rotate(eventId, restaurantId) {
  db.prepare('DELETE FROM restaurant_tokens WHERE event_id = ? AND restaurant_id = ?').run(eventId, restaurantId);
  return getOrCreate(eventId, restaurantId);
}

/** @returns {{event_id, restaurant_id} | null} */
function lookup(token) {
  if (typeof token !== 'string' || token.length < 10) return null;
  return db.prepare('SELECT event_id, restaurant_id FROM restaurant_tokens WHERE token = ?').get(token) || null;
}

// ---------- Drivers (one token + code per driver) ----------
function driverCredentials(driverId) {
  const d = db.prepare('SELECT id, token, code FROM drivers WHERE id = ?').get(driverId);
  if (!d) return null;
  if (!d.token || !d.code) {
    db.prepare('UPDATE drivers SET token = ?, code = ? WHERE id = ?').run(d.token || newToken(), d.code || newCode('D', 'drivers'), d.id);
    return db.prepare('SELECT id, token, code FROM drivers WHERE id = ?').get(driverId);
  }
  return d;
}
function rotateDriver(driverId) {
  db.prepare('UPDATE drivers SET token = NULL, code = NULL WHERE id = ?').run(driverId);
  return driverCredentials(driverId);
}
/** @returns {{id}} driver or null */
function lookupDriver(token) {
  if (typeof token !== 'string' || token.length < 10) return null;
  const d = db.prepare('SELECT id, is_active FROM drivers WHERE token = ?').get(token);
  if (!d || d.is_active === 0) return null;
  return { id: d.id };
}

/** Set a custom login code / PIN for a driver. 4–12 letters or digits, unique. */
function setDriverCode(driverId, raw) {
  const code = cleanCode(raw);
  if (code.length < 4) throw Object.assign(new Error('The login code must be at least 4 letters or digits.'), { status: 400 });
  const taken = db.prepare('SELECT 1 FROM drivers WHERE code = ? AND id != ?').get(code, driverId)
    || db.prepare('SELECT 1 FROM restaurant_tokens WHERE code = ?').get(code);
  if (taken) throw Object.assign(new Error('That login code is already in use. Pick a different one.'), { status: 409 });
  const n = db.prepare('UPDATE drivers SET code = ? WHERE id = ?').run(code, driverId);
  if (!n.changes) throw Object.assign(new Error('Driver not found.'), { status: 404 });
  return driverCredentials(driverId);
}

/**
 * Typed code -> where to go. Restaurant codes start with R, driver codes with D.
 * @returns {{type, token, ...}} or null
 */
function loginWithCode(raw) {
  const code = cleanCode(raw);
  if (code.length < 4) return null;
  const r = db.prepare('SELECT token, event_id, restaurant_id FROM restaurant_tokens WHERE code = ?').get(code);
  if (r) return { type: 'restaurant', ...r };
  const d = db.prepare('SELECT id, token, is_active FROM drivers WHERE code = ?').get(code);
  if (d) {
    if (d.is_active === 0) return null;
    return { type: 'driver', driver_id: d.id, token: d.token };
  }
  return null;
}

module.exports = { getOrCreate, getOrCreateRow, rotate, lookup, driverCredentials, rotateDriver, lookupDriver, setDriverCode, loginWithCode, cleanCode };
