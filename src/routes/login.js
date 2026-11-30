/**
 * routes/login.js - "Enter your code" for restaurants (/r) and drivers (/d).
 *
 *   POST /api/login  { code, restaurant_id? }  -> { type, name, redirect }
 *   (restaurant_id = the chip picked on the vendor sign-in page; the code must belong to it)
 *
 * Codes are short (e.g. R4M9XT / D7K2QP), so wrong guesses are rate-limited
 * per IP address (10 per 10 minutes) to stop people trying codes at random.
 */
const express = require('express');
const { db } = require('../db');
const events = require('../events');
const tokens = require('../tokens');

const router = express.Router();
const fails = new Map(); // ip -> { n, since }
const WINDOW_MS = 10 * 60 * 1000;
const MAX_FAILS = 10;

/** Where a restaurant lands: its dashboard, or menu setup if the menu is still empty. */
function restaurantLanding(eventId, restaurantId, token) {
  const r = events.getRestaurant(eventId, restaurantId);
  const t = encodeURIComponent(token);
  // Everyone lands on their dashboard, which opens on the simple menu editor
  // (type item + price, tap Add). The AI setup page is linked from there.
  return { name: (r && r.name) || '', redirect: `/restaurant.html?r=${encodeURIComponent(restaurantId)}&token=${t}` };
}

router.post('/', (req, res) => {
  const ip = req.ip;
  const f = fails.get(ip);
  if (f && Date.now() - f.since < WINDOW_MS && f.n >= MAX_FAILS) {
    return res.status(429).json({ error: 'Too many wrong codes. Wait 10 minutes and try again.' });
  }
  let hit = tokens.loginWithCode(req.body && req.body.code);
  // Vendor sign-in page: the restaurant chip picked must match the code typed.
  const picked = req.body && req.body.restaurant_id ? String(req.body.restaurant_id) : null;
  if (hit && picked && (hit.type !== 'restaurant' || hit.restaurant_id !== picked)) hit = null;
  if (!hit) {
    const cur = f && Date.now() - f.since < WINDOW_MS ? f : { n: 0, since: Date.now() };
    cur.n += 1;
    fails.set(ip, cur);
    return res.status(401).json({ error: "That code didn't work. Check it and try again." });
  }
  fails.delete(ip);
  if (hit.type === 'restaurant') return res.json({ type: 'restaurant', token: hit.token, ...restaurantLanding(hit.event_id, hit.restaurant_id, hit.token) });
  const d = db.prepare('SELECT name FROM drivers WHERE id = ?').get(hit.driver_id);
  res.json({ type: 'driver', token: hit.token, name: d.name, redirect: `/driver.html?token=${encodeURIComponent(hit.token)}` });
});

module.exports = { router, restaurantLanding };
