/**
 * routes/menuImport.js - "Import menu from photo" API (restaurant session or admin only).
 *
 *   GET  /api/restaurant/:rid/menu-import   { enabled, model, max_files, max_mb }  (so the app can show "not set up" before an upload)
 *   POST /api/restaurant/:rid/menu-import   { files:[{ name, data:"data:image/jpeg;base64,..." }] } -> { items:[{name,price_cents,price,description,category}], message }
 *
 * Mounted in server.js BEFORE the global 1 MB JSON parser because photos are bigger than that.
 * Nothing is saved here: the app shows the items for review and saves them with the normal
 * PUT /api/restaurant/:rid/menu.
 */
const express = require('express');
const config = require('../config');
const events = require('../events');
const { requireRestaurantOrAdmin } = require('../auth');
const mi = require('../menuImport');

const router = express.Router({ mergeParams: true });

// Simple in-memory limits (they reset on restart, which is fine for a cost guard).
const WINDOW_MS = 10 * 60 * 1000;
const PER_WINDOW = 6; // scans per restaurant per 10 minutes
const PER_DAY = 25; // scans per restaurant per day
const hits = new Map();
function rateLimited(key, now = Date.now()) {
  const list = (hits.get(key) || []).filter((t) => now - t < 24 * 3600 * 1000);
  const recent = list.filter((t) => now - t < WINDOW_MS).length;
  if (recent >= PER_WINDOW || list.length >= PER_DAY) { hits.set(key, list); return true; }
  list.push(now);
  hits.set(key, list);
  return false;
}
const resetLimits = () => hits.clear();

router.use(requireRestaurantOrAdmin);
router.use((req, res, next) => {
  const rid = String(req.params.rid);
  if (req.restaurantScope && req.restaurantScope.restaurant_id !== rid) return res.status(403).json({ error: 'This link only opens its own restaurant.' });
  const eventId = req.restaurantScope ? req.restaurantScope.event_id : events.getActiveEventId();
  if (!(eventId && events.getRestaurant(eventId, rid))) return res.status(404).json({ error: 'Restaurant not found in this event.' });
  req.importKey = `${eventId}/${rid}`;
  next();
});

router.get('/', (req, res) => {
  res.json({ enabled: Boolean(config.openaiApiKey), model: config.openaiApiKey ? config.menuAiModel : null, max_files: mi.MAX_FILES, max_mb: mi.MAX_TOTAL_BYTES / 1024 / 1024 });
});

// 12 MB of files is ~16 MB as base64.
router.post('/', express.json({ limit: '17mb' }), async (req, res, next) => {
  try {
    if (!config.openaiApiKey) return res.status(503).json({ error: "AI menu import isn't set up yet.", code: 'not_configured' });
    const files = mi.validateFiles(req.body && req.body.files); // throws a friendly 400 / 413
    if (rateLimited(req.importKey)) return res.status(429).json({ error: "That's a lot of scans in a short time. Wait a few minutes and try again.", code: 'rate_limited' });
    const out = await mi.extractMenu(files);
    res.json({ items: out.items, message: out.message, model: out.model });
  } catch (e) {
    if (e.status) return res.status(e.status).json({ error: e.message, code: e.code });
    next(e);
  }
});

module.exports = router;
module.exports.resetLimits = resetLimits;
