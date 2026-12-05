/**
 * routes/setup.js - Restaurant self-setup via QR code (NO password).
 * The secret token in the QR link (setup.html?token=...) is the key.
 *
 *   GET  /api/setup?token=            this slot's current details (starts EMPTY)
 *   PUT  /api/setup                   save { token, name, logo_text, tagline, lat, lng, menu:[...] }
 *   POST /api/setup/assist            { token, text } -> AI / parser proposes menu items (not saved)
 */
const express = require('express');
const events = require('../events');
const tokens = require('../tokens');
const { proposeItems } = require('../menuAssistant');
const { validateLogo } = require('../logo');

const router = express.Router();

function auth(req, res) {
  const token = String(req.query.token || (req.body && req.body.token) || '');
  const scope = tokens.lookup(token);
  if (!scope) {
    res.status(401).json({ error: 'This setup link is not valid. Ask the organiser for a new QR code.' });
    return null;
  }
  const r = events.getRestaurant(scope.event_id, scope.restaurant_id);
  if (!r) {
    res.status(404).json({ error: 'This restaurant slot was removed from the event.' });
    return null;
  }
  return { ...scope, r };
}


router.get('/', (req, res) => {
  const s = auth(req, res);
  if (!s) return;
  const ev = events.loadEvent(s.event_id);
  res.json({
    event: { id: ev.id, name: ev.name || '', dates: ev.dates || '' },
    restaurant: { id: s.r.id, name: s.r.name, logo_text: s.r.logo_text || '', tagline: s.r.tagline || '', image: s.r.image || '', lat: s.r.lat ?? null, lng: s.r.lng ?? null, menu: s.r.menu, fulfillment: events.fulfillmentOf(s.r) },
    listed: events.isListed(s.r),
    ai: Boolean(require('../config').openaiApiKey),
  });
});

router.put('/', (req, res, next) => {
  const s = auth(req, res);
  if (!s) return;
  try {
    const b = req.body || {};
    const fields = {
      name: String(b.name || '').trim().slice(0, 80),
      logo_text: String(b.logo_text || '').trim().slice(0, 40),
      tagline: String(b.tagline || '').trim().slice(0, 120),
      // Signing up through the restaurant portal makes them a partner.
      fulfillment: 'partner',
    };
    if (b.lat !== undefined && b.lng !== undefined) {
      const lat = b.lat === null || b.lat === '' ? null : Number(b.lat);
      const lng = b.lng === null || b.lng === '' ? null : Number(b.lng);
      if ((lat !== null && !Number.isFinite(lat)) || (lng !== null && !Number.isFinite(lng))) return res.status(400).json({ error: 'Pickup location is invalid.' });
      fields.lat = lat;
      fields.lng = lng;
    }
    if (b.menu !== undefined) fields.menu = events.normaliseMenu(b.menu);
    if (b.image !== undefined) fields.image = validateLogo(b.image);
    const saved = events.updateRestaurant(s.event_id, s.restaurant_id, fields); // validates (throws 400 with .errors)
    res.json({ restaurant: saved, listed: events.isListed(saved) });
  } catch (e) {
    if (e.errors) return res.status(400).json({ error: e.errors.join(' '), errors: e.errors });
    if (e.status === 400) return res.status(400).json({ error: e.message });
    next(e);
  }
});

router.post('/assist', async (req, res, next) => {
  const s = auth(req, res);
  if (!s) return;
  try {
    res.json(await proposeItems(req.body && req.body.text));
  } catch (e) {
    next(e);
  }
});

module.exports = router;
