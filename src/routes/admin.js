/**
 * routes/admin.js - Administrator API (/admin hub). Password required.
 *
 * Weekend set-up (no restaurants exist until the admin adds empty slots):
 *   GET  /api/admin/template                     blank event template JSON
 *   GET  /api/admin/events                       saved events + which is active
 *   GET  /api/admin/events/:id                   one event's JSON
 *   POST /api/admin/events                       create/replace an event (full JSON, or just {id,name,dates,location})
 *   PUT  /api/admin/active-event                 { event_id } (null = nothing open)
 *   POST /api/admin/events/:id/slots             add an EMPTY restaurant slot (+ QR token)
 *   GET  /api/admin/events/:id/slots             slots with setup links
 *   GET  /api/admin/events/:id/slots/:rid/qr.(png|svg)   QR code for the restaurant setup page
 *   POST /api/admin/events/:id/slots/:rid/rotate replace the token (old QR stops working)
 *
 * Order windows / batches:
 *   GET  /api/admin/batches                      all batches for the active event
 *   POST /api/admin/restaurants/:rid/window/open open a window (override)
 *   POST /api/admin/batches/:id/close | /ready   override
 *
 * Map:      GET /api/admin/map                  drivers, restaurant pins, live delivery pins
 * Drivers:  POST /api/admin/drivers  {name, phone};  DELETE /api/admin/drivers/:id
 * Orders:   GET /api/admin/orders;  POST /api/admin/orders/:id/status;  POST /api/admin/dispatch
 * Texts:    GET /api/admin/orders/:id/notifications   SMS history (sent / dry-run)
 * Tips:     GET /api/admin/tips[?event_id=]     totals per driver and per restaurant (50/50 split)
 */
const fs = require('fs');
const path = require('path');
const express = require('express');
const QRCode = require('qrcode');
const config = require('../config');
const square = require('../square');
const cardPayments = require('../cardPayments');
const settings = require('../settings');
const { db } = require('../db');
const events = require('../events');
const tokens = require('../tokens');
const batches = require('../batches');
const orders = require('../orders');
const dispatch = require('../dispatch');
const notifications = require('../notifications');
const { validateLogo } = require('../logo');

const router = express.Router();
const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

router.get('/template', (req, res) => {
  // Template lives in the events folder; falls back to the copy in the repo
  // (e.g. when EVENTS_DIR points at a fresh persistent disk on Render).
  const own = path.join(path.resolve(config.eventsDir), '_template.json');
  const repo = path.join(__dirname, '..', '..', 'data', 'events', '_template.json');
  res.type('json').send(fs.readFileSync(fs.existsSync(own) ? own : repo, 'utf8'));
});

router.get('/events', (req, res) => {
  // Each event with its drivers (drivers.event_id; NULL = any event).
  const drivers = db.prepare('SELECT id, name, event_id FROM drivers WHERE IFNULL(is_active, 1) = 1').all();
  const active = events.getActiveEventId();
  res.json({
    active_event_id: active,
    events: events.listEvents().map((e) => ({
      ...e,
      active: e.id === active,
      drivers: drivers.filter((d) => d.event_id === e.id).map((d) => ({ id: d.id, name: d.name })),
    })),
    any_event_drivers: drivers.filter((d) => !d.event_id).length,
  });
});

router.get('/events/:id', (req, res) => {
  const ev = events.loadEvent(req.params.id);
  if (!ev) return res.status(404).json({ error: 'Event not found or invalid.' });
  res.json(ev);
});

router.post('/events', (req, res) => {
  try {
    const body = { restaurants: [], ...req.body };
    // Quick-create from the form keeps any existing slots of the same event.
    const existing = events.loadEvent(body.id);
    if (existing && !Array.isArray(req.body.restaurants)) body.restaurants = existing.restaurants;
    res.status(201).json(events.saveEvent(body));
  } catch (e) {
    res.status(400).json({ error: e.errors ? e.errors.join(' ') : e.message, errors: e.errors || [] });
  }
});

router.put('/active-event', (req, res) => {
  try {
    const id = req.body && req.body.event_id ? String(req.body.event_id) : null;
    events.setActiveEventId(id);
    res.json({ active_event_id: id });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

const setupUrl = (token) => `${config.baseUrl}/setup.html?token=${encodeURIComponent(token)}`;
// What the restaurant / driver QR codes encode: straight into their own page.
const restaurantLoginUrl = (token) => `${config.baseUrl}/r?token=${encodeURIComponent(token)}`;
const driverLoginUrl = (token) => `${config.baseUrl}/d?token=${encodeURIComponent(token)}`;

/** Send a QR code for url as PNG or SVG (?download=1 forces a file download). */
async function sendQr(req, res, url, filename) {
  const opts = { margin: 2, width: 600, color: { dark: '#000000', light: '#ffffff' }, errorCorrectionLevel: 'M' };
  if (req.query.download) res.attachment(`${filename}.${req.params.fmt}`);
  if (req.params.fmt === 'svg') return res.type('image/svg+xml').send(await QRCode.toString(url, { ...opts, type: 'svg' }));
  res.type('png').send(await QRCode.toBuffer(url, opts));
}

/** Customer QR code: opens food ordering (the site's front page). Put it on festival signs. */
router.get('/qr/customer.:fmt(png|svg)', wrap(async (req, res) => sendQr(req, res, `${config.baseUrl}/`, 'qr-customers-order-food')));

router.get('/events/:id/slots', (req, res) => {
  const ev = events.loadEvent(req.params.id);
  if (!ev) return res.status(404).json({ error: 'Event not found.' });
  res.json(ev.restaurants.map((r) => {
    const { token, code } = tokens.getOrCreateRow(ev.id, r.id);
    const open = batches.getOpenBatch(ev.id, r.id);
    return {
      id: r.id, name: r.name, listed: events.isListed(r), items: r.menu.length, image: r.image || '',
      wiped: Boolean(r.wiped && !String(r.name || '').trim()),
      fulfillment: events.fulfillmentOf(r),
      menu: (r.menu || []).map((m) => ({ id: m.id, name: m.name, image: m.image || '', image_credit: m.image_credit || null, available: m.available !== false, price: m.price, description: m.description || '', category: m.category || 'Menu', option_groups: m.option_groups || [] })),
      sample_ids: require('../demoSeed').untouchedSampleIds(r, r.menu),
      has_pin: Number.isFinite(r.lat), lat: Number.isFinite(r.lat) ? r.lat : null, lng: Number.isFinite(r.lng) ? r.lng : null, window_open: Boolean(open),
      window_offset: batches.windowOffset(r),
      window_minutes: batches.windowMinutes(r),
      prep_minutes: batches.prepMinutes(r),
      hourly_cap: batches.hourlyCap(r),
      hours: r.hours || null,
      uses_global_window: r.window_minutes == null,
      uses_global_prep: r.prep_minutes == null,
      uses_global_cap: r.hourly_cap == null,
      code, login_url: restaurantLoginUrl(token), setup_url: setupUrl(token),
      dashboard_url: `${config.baseUrl}/restaurant.html?r=${encodeURIComponent(r.id)}&token=${encodeURIComponent(token)}`,
    };
  }));
});

router.post('/events/:id/slots', (req, res, next) => {
  try {
    const slot = events.addSlot(req.params.id);
    const { token, code } = tokens.getOrCreateRow(req.params.id, slot.id);
    res.status(201).json({
      ...slot,
      window_offset: batches.windowOffset(slot),
      code,
      login_url: restaurantLoginUrl(token),
      setup_url: setupUrl(token),
      dashboard_url: `${config.baseUrl}/restaurant.html?r=${encodeURIComponent(slot.id)}&token=${encodeURIComponent(token)}`,
    });
  } catch (e) {
    next(e);
  }
});

/** Organizer only: when this restaurant's order windows close (0 = on the hour, 30 = half past). */
router.put('/events/:id/slots/:rid/window-offset', (req, res) => {
  if (!events.getRestaurant(req.params.id, req.params.rid)) return res.status(404).json({ error: 'Slot not found.' });
  const off = Number(req.body && req.body.window_offset);
  if (!(Number.isInteger(off) && off >= 0 && off <= 59)) return res.status(400).json({ error: 'Pick on the hour (0) or half past (30).' });
  const saved = events.updateRestaurant(req.params.id, req.params.rid, { window_offset: off });
  res.json({ id: saved.id, window_offset: batches.windowOffset(saved) });
});

/** Organizer can set a restaurant's public name (and tagline) from Admin → Restaurants. */
/** Remove the untouched stock sample items (only those). Never called automatically. */
router.post('/events/:id/slots/:rid/remove-samples', (req, res) => {
  const current = events.getRestaurant(req.params.id, req.params.rid);
  if (!current) return res.status(404).json({ error: 'Slot not found.' });
  const demoSeed = require('../demoSeed');
  try {
    const { menu, removed } = demoSeed.menuWithoutSamples(current, current.menu || []);
    const saved = removed ? events.updateRestaurant(req.params.id, req.params.rid, { menu, demo_seeded: false }) : current;
    res.json({ removed, sample_ids: demoSeed.untouchedSampleIds(saved, saved.menu), menu: (saved.menu || []).map((m) => ({ id: m.id, name: m.name, image: m.image || '', image_credit: m.image_credit || null, available: m.available !== false, price: m.price, description: m.description || '', category: m.category || 'Menu', option_groups: m.option_groups || [] })) });
  } catch (e) { res.status(e.status || 400).json({ error: e.errors ? e.errors.join(' ') : e.message }); }
});

router.put('/events/:id/slots/:rid', (req, res) => {
  const current = events.getRestaurant(req.params.id, req.params.rid);
  if (!current) return res.status(404).json({ error: 'Slot not found.' });
  const demoSeed = require('../demoSeed');
  const fields = {};
  if (req.body && req.body.name !== undefined) {
    const name = String(req.body.name || '').trim().slice(0, 80);
    if (!name) return res.status(400).json({ error: 'Type the restaurant name.' });
    fields.name = name;
  }
  if (req.body && req.body.tagline !== undefined) fields.tagline = String(req.body.tagline || '').trim().slice(0, 100);
  if (req.body && req.body.logo_text !== undefined) fields.logo_text = String(req.body.logo_text || '').trim().slice(0, 4);
  if (req.body && req.body.image !== undefined) {
    try { fields.image = validateLogo(req.body.image); }
    catch (e) { return res.status(e.status || 400).json({ error: e.message }); }
  }
  if (req.body && req.body.window_offset !== undefined) {
    if (req.body.window_offset === null || req.body.window_offset === '') {
      fields.window_offset = 0;
    } else {
      const off = Number(req.body.window_offset);
      if (!(Number.isInteger(off) && off >= 0 && off <= 59)) return res.status(400).json({ error: 'Pick on the hour (0) or half past (30).' });
      fields.window_offset = off;
    }
  }
  if (req.body && req.body.window_minutes !== undefined) {
    if (req.body.window_minutes === null || req.body.window_minutes === '') fields.window_minutes = null;
    else {
      const n = Number(req.body.window_minutes);
      if (!(Number.isInteger(n) && n >= 15 && n <= 180)) return res.status(400).json({ error: 'How often pickups happen must be between 15 and 180 minutes.' });
      fields.window_minutes = n;
    }
  }
  if (req.body && req.body.prep_minutes !== undefined) {
    if (req.body.prep_minutes === null || req.body.prep_minutes === '') fields.prep_minutes = null;
    else {
      const n = Number(req.body.prep_minutes);
      if (!(Number.isInteger(n) && n >= 0 && n <= 180)) return res.status(400).json({ error: 'Pickup delay must be between 0 and 180 minutes.' });
      fields.prep_minutes = n;
    }
  }
  if (req.body && req.body.hourly_cap !== undefined) {
    if (req.body.hourly_cap === null || req.body.hourly_cap === '') fields.hourly_cap = null;
    else {
      const n = Number(req.body.hourly_cap);
      if (!(Number.isInteger(n) && n >= 1 && n <= 500)) return res.status(400).json({ error: 'The order cap must be a whole number from 1 to 500.' });
      fields.hourly_cap = n;
    }
  }
  if (req.body && req.body.menu !== undefined) {
    try { fields.menu = events.normaliseMenu(req.body.menu); }
    catch (e) { return res.status(e.status || 400).json({ error: e.message }); }
  }
  if (req.body && req.body.hours !== undefined) {
    const h = req.body.hours;
    if (h === null || h === '') fields.hours = null;
    else if (h && events.HHMM.test(h.opens || '') && events.HHMM.test(h.closes || '') && h.opens !== h.closes) fields.hours = { opens: h.opens, closes: h.closes };
    else return res.status(400).json({ error: 'Pick an opening and a closing time (they must be different).' });
  }
  if (req.body && req.body.fulfillment !== undefined) {
    const mode = String(req.body.fulfillment || '').trim();
    if (mode !== 'partner' && mode !== 'in_person') return res.status(400).json({ error: 'Pick Partner (has portal) or I order in person.' });
    fields.fulfillment = mode;
  }
  if (req.body && (req.body.lat !== undefined || req.body.lng !== undefined)) {
    try { Object.assign(fields, events.parsePin(req.body.lat, req.body.lng)); }
    catch (e) { return res.status(e.status || 400).json({ error: e.message }); }
  }
  if (!Object.keys(fields).length) return res.status(400).json({ error: 'Nothing to save.' });
  demoSeed.applyNameSideEffects(current, fields);
    let saved;
  try {
    saved = events.updateRestaurant(req.params.id, req.params.rid, fields);
  } catch (e) {
    const msg = (e.errors && e.errors.length) ? e.errors.join(' ') : e.message;
    return res.status(e.status || 400).json({ error: msg || 'Could not save the restaurant.' });
  }
  res.json({
    id: saved.id,
    name: saved.name,
    tagline: saved.tagline || '',
    logo_text: saved.logo_text || '',
    image: saved.image || '',
    listed: events.isListed(saved),
    window_offset: batches.windowOffset(saved),
    window_minutes: batches.windowMinutes(saved),
    prep_minutes: batches.prepMinutes(saved),
    hourly_cap: batches.hourlyCap(saved),
    hours: saved.hours || null,
    fulfillment: events.fulfillmentOf(saved),
    lat: Number.isFinite(saved.lat) ? saved.lat : null,
    lng: Number.isFinite(saved.lng) ? saved.lng : null,
    has_pin: Number.isFinite(saved.lat) && Number.isFinite(saved.lng),
    uses_global_window: saved.window_minutes == null,
    uses_global_prep: saved.prep_minutes == null,
    uses_global_cap: saved.hourly_cap == null,
    sample_ids: require('../demoSeed').untouchedSampleIds(saved, saved.menu),
    menu: (saved.menu || []).map((m) => ({ id: m.id, name: m.name, image: m.image || '', image_credit: m.image_credit || null, available: m.available !== false, price: m.price, description: m.description || '', category: m.category || 'Menu', option_groups: m.option_groups || [] })),
  });
});

/**
 * t188: "Wipe kitchen". Clears a kitchen out of the app when it is done for the weekend,
 * but keeps the slot so the next kitchen can use it.
 *  - the slot is reset: name, logo, tagline, cuisine, menu (items, photos, options), hours,
 *    pickup pin, paused flag; marked wiped so the demo seed does not refill it
 *  - the kitchen login code / QR is replaced, so the old kitchen screen stops working
 *  - drivers on that kitchen's team are taken off the team
 *  - orders not delivered yet (including out for delivery) are canceled; delivered orders,
 *    payouts and totals stay for the records
 *  - its open order windows are closed
 * Orders keep their rows, so nothing is orphaned.
 */
router.post('/events/:id/slots/:rid/wipe', wrap(async (req, res) => {
  const current = events.getRestaurant(req.params.id, req.params.rid);
  if (!current) return res.status(404).json({ error: 'Restaurant not found.' });
  const confirm = String((req.body && req.body.confirm) || '').trim();
  if (confirm.toUpperCase() !== 'WIPE') return res.status(400).json({ error: 'Type WIPE to confirm.' });
  const eventId = req.params.id;
  const rid = current.id;
  const oldName = String(current.name || '').trim();

  // Cancel live orders for this kitchen.
  const live = db.prepare(
    "SELECT * FROM orders WHERE event_id = ? AND restaurant_id = ? AND status NOT IN ('delivered','cancelled')"
  ).all(eventId, rid);
  const canceled = [];
  const batchIds = new Set();
  for (const o of live) {
    orders.setStatus(o.id, 'cancelled', `kitchen wiped by admin${oldName ? ` (${oldName})` : ''}`);
    db.prepare('UPDATE orders SET driver_id = NULL, route_seq = NULL WHERE id = ?').run(o.id);
    canceled.push(o.id);
    if (o.batch_id) batchIds.add(o.batch_id);
  }
  // Close this kitchen's windows that are still open or waiting.
  const openBatches = db.prepare(
    "SELECT id FROM batches WHERE event_id = ? AND restaurant_id = ? AND status IN ('upcoming','open','cooking','ready','out')"
  ).all(eventId, rid);
  for (const b of openBatches) {
    const stillLive = db.prepare("SELECT COUNT(*) AS n FROM orders WHERE batch_id = ? AND status NOT IN ('delivered','cancelled')").get(b.id).n;
    if (!stillLive) db.prepare("UPDATE batches SET status = 'done' WHERE id = ?").run(b.id);
    else batchIds.add(b.id);
  }
  for (const id of batchIds) { try { batches.refreshStatus(id); } catch { /* ignore */ } }

  // Drivers on this team go back to no team.
  const unteamed = db.prepare('UPDATE drivers SET run_restaurant_id = NULL WHERE run_restaurant_id = ?').run(rid).changes;

  // Reset the slot, keeping its id, window timing, and wipe history cutoffs so reusing
  // this slot later in the same event starts fresh and never merges old orders/payouts.
  const maxOrderId = db.prepare('SELECT COALESCE(MAX(id), 0) AS m FROM orders WHERE event_id = ? AND restaurant_id = ?').get(eventId, rid).m;
  const maxBatchId = db.prepare('SELECT COALESCE(MAX(id), 0) AS m FROM batches WHERE event_id = ? AND restaurant_id = ?').get(eventId, rid).m;
  const maxPayoutId = db.prepare('SELECT COALESCE(MAX(id), 0) AS m FROM payouts WHERE event_id = ? AND restaurant_id = ?').get(eventId, rid).m;
  const wipedAt = new Date().toISOString();
  const file = events.loadEvent(eventId);
  const slot = file.restaurants.find((x) => x.id === rid);
  const prevHistory = Array.isArray(slot.wipe_history) ? slot.wipe_history.slice() : [];
  const lastEra = prevHistory[prevHistory.length - 1];
  const hasNewActivity = Boolean(oldName)
    || maxOrderId > (lastEra ? Number(lastEra.max_order_id || 0) : 0)
    || maxBatchId > (lastEra ? Number(lastEra.max_batch_id || 0) : 0)
    || maxPayoutId > (lastEra ? Number(lastEra.max_payout_id || 0) : 0);
  if (hasNewActivity) {
    prevHistory.push({
      name: oldName,
      fulfillment: events.fulfillmentOf(slot),
      wiped_at: wipedAt,
      max_order_id: maxOrderId,
      max_batch_id: maxBatchId,
      max_payout_id: maxPayoutId,
    });
  }
  const keep = { id: slot.id, window_offset: slot.window_offset };
  for (const k of Object.keys(slot)) delete slot[k];
  Object.assign(slot, {
    id: keep.id, name: '', logo_text: '', tagline: '', menu: [], fulfillment: 'partner',
    ...(keep.window_offset !== undefined ? { window_offset: keep.window_offset } : {}),
    wiped: true, wiped_at: wipedAt, wiped_order_id: maxOrderId, wiped_batch_id: maxBatchId, wipe_history: prevHistory,
  });
  events.saveEvent(file);

  // New login code: the old kitchen link and code stop working.
  tokens.rotate(eventId, rid);

  try { await dispatch.dispatchPending(); } catch { /* ignore */ }
  res.json({ wiped: true, id: rid, old_name: oldName, canceled_orders: canceled, drivers_removed_from_team: unteamed });
}));

router.post('/events/:id/slots/:rid/rotate', (req, res) => {
  if (!events.getRestaurant(req.params.id, req.params.rid)) return res.status(404).json({ error: 'Slot not found.' });
  tokens.rotate(req.params.id, req.params.rid);
  const { token, code } = tokens.getOrCreateRow(req.params.id, req.params.rid);
  res.json({ code, login_url: restaurantLoginUrl(token), setup_url: setupUrl(token) });
});

/** Restaurant QR code: opens their dashboard (or menu setup while empty). ?download=1 forces a file download. */
router.get('/events/:id/slots/:rid/qr.:fmt(png|svg)', wrap(async (req, res) => {
  if (!events.getRestaurant(req.params.id, req.params.rid)) return res.status(404).json({ error: 'Slot not found.' });
  const { token } = tokens.getOrCreateRow(req.params.id, req.params.rid);
  return sendQr(req, res, restaurantLoginUrl(token), `qr-${req.params.id}-${req.params.rid}`);
}));

router.get('/batches', (req, res) => {
  batches.tick();
  const id = events.getActiveEventId();
  res.json(
    db.prepare(
      `SELECT b.*, (SELECT COUNT(*) FROM orders o WHERE o.batch_id = b.id AND o.status != 'cancelled') AS order_count
       FROM batches b WHERE b.event_id = ? ORDER BY b.opens_at DESC LIMIT 100`
    ).all(id || '').map((b) => ({ ...b, restaurant_name: events.currentRestaurantName(b.event_id, b.restaurant_id, b.restaurant_name, { batchId: b.id, opensAt: b.opens_at }) }))
  );
});

router.post('/restaurants/:rid/window/open', (req, res, next) => {
  try {
    res.status(201).json(batches.openWindow(events.getActiveEventId(), req.params.rid));
  } catch (e) {
    next(e);
  }
});
router.post('/batches/:id/close', wrap(async (req, res) => {
  const closed = batches.closeWindow(Number(req.params.id));
  if (closed) await dispatch.dispatchBatch(closed.id);
  res.json(closed ? (batches.getBatch(closed.id) || closed) : closed);
}));
router.post('/batches/:id/ready', wrap(async (req, res) => {
  const ready = batches.markReady(Number(req.params.id));
  await dispatch.dispatchPending();
  res.json(ready ? (batches.getBatch(ready.id) || ready) : ready);
}));
/** Everything the admin map needs: drivers, restaurant pickup pins, live deliveries. */
router.get('/map', (req, res) => {
  const ev = events.getActiveEvent();
  res.json({
    center: ev && ev.location ? ev.location : null,
    drivers: db.prepare('SELECT id, name, is_available, lat, lng, location_at FROM drivers WHERE lat IS NOT NULL').all(),
    restaurants: ev ? ev.restaurants.filter((r) => Number.isFinite(r.lat)).map((r) => ({ id: r.id, name: r.name || r.id, lat: r.lat, lng: r.lng })) : [],
    deliveries: db
      .prepare(
        `SELECT o.id, o.event_id, o.restaurant_id, o.lat, o.lng, o.status, o.campsite, o.route_seq, o.restaurant_name, o.customer_name, d.name AS driver_name
         FROM orders o LEFT JOIN drivers d ON d.id = o.driver_id
         WHERE o.event_id = ? AND o.status IN ('placed','accepted','preparing','out_for_delivery') AND o.location_purged_at IS NULL`
      )
      .all(ev ? ev.id : '')
      .map((o) => ({ ...o, restaurant_name: events.currentRestaurantName(o.event_id, o.restaurant_id, o.restaurant_name, { orderId: o.id, createdAt: o.created_at }) })),
  });
});

/** Drivers with their login code + QR link (admin only). */
router.get('/drivers', (req, res) => {
  const list = db.prepare('SELECT id, name, phone, is_available, is_active, lat, lng, location_at, run_restaurant_id, event_id FROM drivers ORDER BY name').all();
  res.json(list.map((d) => {
    const c = tokens.driverCredentials(d.id);
    const active = db.prepare("SELECT COUNT(*) AS n FROM orders WHERE driver_id = ? AND status IN ('accepted','preparing','out_for_delivery')").get(d.id).n;
    return { ...d, team_restaurant_id: d.run_restaurant_id || null, is_available: Boolean(d.is_available), is_active: d.is_active !== 0, active_orders: active, code: c.code, login_url: driverLoginUrl(c.token) };
  }));
});

/** Organizer only: put a driver on a restaurant's team ({restaurant_id} or null = any restaurant). */
router.put('/drivers/:id/team', wrap(async (req, res) => {
  const rid = req.body && req.body.restaurant_id ? String(req.body.restaurant_id) : null;
  try {
    res.json(await dispatch.assignTeam(Number(req.params.id), rid));
  } catch (e) {
    res.status(e.status || 500).json({ error: e.message });
  }
}));

/**
 * TEAMS + SPLIT view: per restaurant, its team drivers, and for each batch still being cooked /
 * delivered, which driver has which stops (in route order) plus any orders still waiting.
 */
router.get('/teams', (req, res) => {
  batches.tick();
  const ev = events.getActiveEvent();
  if (!ev) return res.json({ restaurants: [] });
  const drivers = db.prepare('SELECT id, name, is_available, run_restaurant_id FROM drivers ORDER BY name').all();
  res.json({
    restaurants: ev.restaurants.filter((r) => r.name).map((r) => {
      const team = drivers.filter((d) => d.run_restaurant_id === r.id);
      const bl = db.prepare("SELECT * FROM batches WHERE event_id = ? AND restaurant_id = ? AND status IN ('cooking','ready','out') ORDER BY id DESC LIMIT 4").all(ev.id, r.id);
      return {
        id: r.id, name: r.name,
        drivers: team.map((d) => ({ id: d.id, name: d.name, is_available: Boolean(d.is_available) })),
        on_shift: team.filter((d) => d.is_available).length,
        batches: bl.map((b) => {
          const os = db.prepare("SELECT id, status, driver_id, route_seq, campsite, customer_name, driver_accepted_at FROM orders WHERE batch_id = ? AND status != 'cancelled' ORDER BY route_seq, id").all(b.id);
          const byDriver = new Map();
          os.filter((o) => o.driver_id).forEach((o) => { (byDriver.get(o.driver_id) || byDriver.set(o.driver_id, []).get(o.driver_id)).push(o); });
          return {
            id: b.id, status: b.status, closes_at: b.closes_at, pickup_at: b.pickup_at, route_notes: b.route_notes || '',
            unassigned: os.filter((o) => !o.driver_id && ['accepted', 'preparing'].includes(o.status)).length,
            drivers: [...byDriver].map(([id, list]) => ({
              id, name: (drivers.find((d) => d.id === id) || {}).name || `#${id}`,
              stops: list.map((o) => ({ order_id: o.id, stop: o.route_seq, campsite: o.campsite, customer: o.customer_name, status: o.status })),
            })),
          };
        }),
      };
    }),
  });
});

/** Organizer only: deal a batch's not-yet-picked-up orders out again between the team. */
router.post('/batches/:id/resplit', wrap(async (req, res) => {
  const b = batches.getBatch(Number(req.params.id));
  if (!b) return res.status(404).json({ error: 'Batch not found.' });
  if (!['cooking', 'ready'].includes(b.status)) return res.status(409).json({ error: 'Only a closed batch that is still waiting for pickup can be re-split.' });
  if (!dispatch.teamDrivers(b.restaurant_id).length) return res.status(409).json({ error: 'No team driver is on shift for this restaurant.' });
  const n = await dispatch.resplitBatch(b.id, { force: true });
  res.json({ batch_id: b.id, assigned: n });
}));

/** Driver QR code: opens that driver's map + route. */
router.get('/drivers/:id/qr.:fmt(png|svg)', wrap(async (req, res) => {
  const c = tokens.driverCredentials(Number(req.params.id));
  if (!c) return res.status(404).json({ error: 'Driver not found.' });
  return sendQr(req, res, driverLoginUrl(c.token), `qr-driver-${c.id}`);
}));

/** New code + QR for a driver (the old ones stop working). */
router.post('/drivers/:id/rotate', (req, res) => {
  const c = tokens.rotateDriver(Number(req.params.id));
  if (!c) return res.status(404).json({ error: 'Driver not found.' });
  res.json({ code: c.code, login_url: driverLoginUrl(c.token) });
});

function driverPublic(row) {
  const c = tokens.driverCredentials(row.id);
  const active = db.prepare("SELECT COUNT(*) AS n FROM orders WHERE driver_id = ? AND status IN ('accepted','preparing','out_for_delivery')").get(row.id).n;
  return {
    id: row.id,
    name: row.name,
    phone: row.phone,
    is_available: Boolean(row.is_available),
    is_active: row.is_active !== 0,
    run_restaurant_id: row.run_restaurant_id || null,
    team_restaurant_id: row.run_restaurant_id || null,
    event_id: row.event_id || null, // NULL = works any event
    active_orders: active,
    code: c.code,
    login_url: driverLoginUrl(c.token),
  };
}

/** Edit a driver's name, phone, login code, on/off shift, active/inactive, or team. */
router.put('/drivers/:id', wrap(async (req, res) => {
  const id = Number(req.params.id);
  const d = db.prepare('SELECT * FROM drivers WHERE id = ?').get(id);
  if (!d) return res.status(404).json({ error: 'Driver not found.' });
  const b = req.body && typeof req.body === 'object' ? req.body : {};
  const sets = [];
  const args = [];
  if (b.name !== undefined) {
    const name = String(b.name || '').trim().slice(0, 100);
    if (!name) return res.status(400).json({ error: 'Driver name is required.' });
    sets.push('name = ?'); args.push(name);
  }
  if (b.phone !== undefined) {
    sets.push('phone = ?'); args.push(String(b.phone || '').trim().slice(0, 30) || null);
  }
  let wantActive = d.is_active !== 0;
  if (b.is_active !== undefined) {
    wantActive = !(b.is_active === false || b.is_active === 0 || b.is_active === '0');
    sets.push('is_active = ?'); args.push(wantActive ? 1 : 0);
    if (!wantActive) { sets.push('is_available = ?'); args.push(0); }
  }
  if (b.is_available !== undefined && wantActive) {
    sets.push('is_available = ?'); args.push(b.is_available ? 1 : 0);
  }
  if (sets.length) {
    args.push(id);
    db.prepare(`UPDATE drivers SET ${sets.join(', ')} WHERE id = ?`).run(...args);
  }
  if (b.event_id !== undefined) {
    // Assign the driver to one event (or '' / 'any' / null = any event).
    const eid = b.event_id && b.event_id !== 'any' ? String(b.event_id) : null;
    if (eid && !events.loadEvent(eid)) return res.status(400).json({ error: 'Pick one of your events.' });
    db.prepare('UPDATE drivers SET event_id = ? WHERE id = ?').run(eid, id);
  }
  if (b.code !== undefined && String(b.code).trim()) {
    try { tokens.setDriverCode(id, b.code); }
    catch (e) { return res.status(e.status || 400).json({ error: e.message }); }
  }
  if (b.restaurant_id !== undefined) {
    const rid = b.restaurant_id ? String(b.restaurant_id) : null;
    const ev = events.getActiveEvent();
    if (rid && rid !== 'any' && !(ev && ev.restaurants.some((r) => r.id === rid))) {
      return res.status(400).json({ error: "Pick one of this weekend's restaurants." });
    }
    try { await dispatch.assignTeam(id, !rid || rid === 'any' ? null : rid); }
    catch (e) { return res.status(e.status || 500).json({ error: e.message }); }
  }
  const row = db.prepare('SELECT * FROM drivers WHERE id = ?').get(id);
  res.json(driverPublic(row));
}));

router.post('/drivers', wrap(async (req, res) => {
  const name = String((req.body && req.body.name) || '').trim().slice(0, 100);
  const phone = String((req.body && req.body.phone) || '').trim().slice(0, 30);
  if (!name) return res.status(400).json({ error: 'Driver name is required.' });
  // Team: the restaurant's id, "any" (no team), or left out = the listed restaurant with the fewest
  // team drivers, so four drivers added one after another end up two and two.
  const want = req.body && req.body.restaurant_id;
  const ev = events.getActiveEvent();
  let team = null;
  if (want && want !== 'any') {
    if (!(ev && ev.restaurants.some((r) => r.id === String(want)))) return res.status(400).json({ error: "Pick one of this weekend's restaurants." });
    team = String(want);
  } else if (!want) team = dispatch.defaultTeamFor();
  const info = db.prepare('INSERT INTO drivers (name, phone, run_restaurant_id) VALUES (?, ?, ?)').run(name, phone || null, team);
  if (req.body && req.body.code) {
    try { tokens.setDriverCode(info.lastInsertRowid, req.body.code); }
    catch (e) {
      db.prepare('DELETE FROM drivers WHERE id = ?').run(info.lastInsertRowid);
      return res.status(e.status || 400).json({ error: e.message });
    }
  }
  tokens.driverCredentials(info.lastInsertRowid);
  await dispatch.dispatchPending();
  const d = db.prepare('SELECT * FROM drivers WHERE id = ?').get(info.lastInsertRowid);
  res.status(201).json(driverPublic(d));
}));

router.delete('/drivers/:id', (req, res) => {
  const id = Number(req.params.id);
  const busy = db.prepare("SELECT COUNT(*) AS n FROM orders WHERE driver_id = ? AND status IN ('accepted','preparing','out_for_delivery')").get(id).n;
  if (busy) return res.status(409).json({ error: 'Driver has active deliveries.' });
  db.prepare('UPDATE orders SET driver_id = NULL WHERE driver_id = ?').run(id); // keep order history
  const r = db.prepare('DELETE FROM drivers WHERE id = ?').run(id);
  if (!r.changes) return res.status(404).json({ error: 'Driver not found.' });
  res.json({ deleted: id });
});

router.get('/orders', (req, res) => {
  const rows = db
    .prepare(
      `SELECT o.*, d.name AS driver_name, (SELECT COUNT(*) FROM notifications n WHERE n.order_id = o.id) AS text_count
       FROM orders o LEFT JOIN drivers d ON d.id = o.driver_id ORDER BY o.id DESC LIMIT 300`
    )
    .all()
    .map(orders.hydrate)
    .map(withMoney);
  res.json(rows);
});

/** Admin-only money fields: Square fee is an ESTIMATE (2.9%+30c in app, 2.6%+15c booth tap). Never sent to restaurants or drivers. */
function withMoney(o) {
  const card = ['square_card', 'stripe', 'card_booth'].includes(o.payment_method);
  const paid = o.payment_status === 'paid';
  const fee = card && (paid || o.payment_status === 'refunded') ? (o.square_fee_cents != null ? o.square_fee_cents : square.estimateFeeCents(o.total_cents, o.payment_method === 'card_booth' ? 'booth' : 'in_app')) : 0;
  return { ...o, square_fee_cents: card ? fee : 0, net_cents: card ? (paid ? o.total_cents - fee : o.payment_status === 'refunded' ? -fee : null) : o.total_cents };
}

router.get('/orders/:id/notifications', (req, res) => res.json(notifications.historyFor(Number(req.params.id))));

router.post('/orders/:id/status', wrap(async (req, res) => {
  const order = orders.getOrder(Number(req.params.id));
  if (!order) return res.status(404).json({ error: 'Order not found.' });
  const to = req.body && req.body.status;
  if (!orders.canTransition('admin', order.status, to)) return res.status(409).json({ error: `Cannot change from ${order.status} to ${to}.` });
  orders.setStatus(order.id, to, 'by admin');
  if (order.batch_id) batches.refreshStatus(order.batch_id);
  await dispatch.dispatchPending();
  res.json(orders.getOrder(order.id));
}));

// ---- Square card payments ----
// Paid by card at the booth (Square POS / Tap to Pay on Michael's phone). No Square API call; optional receipt/reference.
router.post('/orders/:id/booth-card', wrap(async (req, res) => {
  const o = cardPayments.markBoothCard(Number(req.params.id), { reference: req.body && req.body.reference, by: 'admin' });
  res.json(withMoney(orders.hydrate(o)));
}));
router.post('/orders/:id/booth-card/undo', wrap(async (req, res) => {
  res.json(withMoney(orders.hydrate(cardPayments.undoBoothCard(Number(req.params.id), { by: 'admin' }))));
}));
// Full refund of an in-app card order through Square's Refunds API.
router.post('/orders/:id/refund', wrap(async (req, res) => {
  const o = await cardPayments.refundOrder(Number(req.params.id), { by: 'admin' });
  if (o.batch_id) { try { batches.refreshStatus(o.batch_id); } catch { /* ignore */ } }
  res.json(withMoney(orders.hydrate(o)));
}));

router.post('/dispatch', wrap(async (req, res) => res.json({ assigned: await dispatch.dispatchPending() })));

/**
 * Tip totals. Each tip is split driver/restaurant (TIP_DRIVER_PERCENT, default 50/50).
 *   drivers:     driver's share. "earned" = delivered orders, "pending" = still on the way.
 *   restaurants: restaurant's share on delivered orders.
 * Cancelled orders are excluded. Optional ?event_id= limits it to one weekend.
 */
/**
 * OWED TO EACH RESTAURANT (owner screen). ASSUMPTION, flagged on screen:
 * restaurants get 100% of their food sales. Of each $10 delivery fee the platform
 * keeps $6 (PLATFORM_DELIVERY_CUT) and the driver gets $4, plus 50% of the tip.
 * The restaurant's 30% tip share is listed separately. OWNER_CUT_PERCENT (default 0)
 * takes a share of food sales for the owner.
 * ?date=YYYY-MM-DD for one day (server local date); default = the whole weekend.
 */
router.get('/owed', (req, res) => {
  const ev = events.getActiveEvent();
  if (!ev) return res.json({ event_id: null, restaurants: [], owner_cut_percent: settings.live().owner_cut_percent });
  // ?date=YYYY-MM-DD, ?date=today (server local day), or nothing = the whole event.
  const t = new Date();
  const today = `${t.getFullYear()}-${String(t.getMonth() + 1).padStart(2, '0')}-${String(t.getDate()).padStart(2, '0')}`;
  const q = String(req.query.date || '') === 'today' ? today : String(req.query.date || '');
  const date = /^\d{4}-\d{2}-\d{2}$/.test(q) ? q : null;
  const onDate = (iso) => {
    if (!date || !iso) return !date;
    const d = new Date(String(iso).includes('T') ? iso : String(iso).replace(' ', 'T') + 'Z');
    const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    return key === date;
  };
  const { salesByDay } = require('./restaurant');
  const fulfillmentMod = require('../fulfillment');
  const cut = settings.live().owner_cut_percent;
  const allOrders = db.prepare("SELECT id, restaurant_id, restaurant_name, subtotal_cents, tip_restaurant_cents, tax_cents, tax_rate_percent, fulfillment, tip_share_to, items_json, created_at, delivered_at, status FROM orders WHERE event_id = ? AND status != 'cancelled' AND IFNULL(payment_status,'') != 'awaiting_payment'").all(ev.id);
  const buildOwedRow = ({ id, name, fulfillment, rows, days }) => {
    const items = {};
    days.forEach((d) => d.items.forEach((i) => {
      const it = (items[i.name] = items[i.name] || { name: i.name, qty: 0, cents: 0 });
      it.qty += i.qty; it.cents += i.cents;
    }));
    const food = rows.reduce((n, o) => n + (o.subtotal_cents || 0), 0);
    let partnerFood = 0, paidAtCounter = 0, tipRestaurant = 0, tipBusiness = 0;
    rows.forEach((o) => {
      const mode = fulfillmentMod.fulfillmentOf(o);
      const shareTo = o.tip_share_to || fulfillmentMod.tipShareTo(mode);
      const tip = o.tip_restaurant_cents || 0;
      if (mode === 'in_person') paidAtCounter += o.subtotal_cents || 0;
      else partnerFood += o.subtotal_cents || 0;
      if (shareTo === 'business') tipBusiness += tip;
      else tipRestaurant += tip;
    });
    const partnerCut = Math.round((partnerFood * cut) / 100);
    return {
      id, name,
      fulfillment,
      orders: rows.length,
      food_sales_cents: food,
      owner_cut_cents: partnerCut,
      owed_cents: Math.max(0, partnerFood - partnerCut),
      paid_at_counter_cents: paidAtCounter,
      food_status: paidAtCounter && !partnerFood ? 'paid_at_counter' : (paidAtCounter && partnerFood ? 'mixed' : 'owed'),
      tip_share_cents: tipRestaurant,
      business_tip_cents: tipBusiness,
      tax_cents: 0,
      days: days.map((d) => ({ date: d.date, orders: d.orders, food_cents: d.food_cents })),
      items: Object.values(items).sort((a, b) => b.qty - a.qty),
    };
  };
  const daysFromOrders = (rows) => {
    const byDay = {};
    for (const o of rows) {
      const d = new Date(String(o.created_at).replace(' ', 'T') + 'Z');
      const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
      const day = (byDay[key] = byDay[key] || { date: key, orders: 0, food_cents: 0, items: {} });
      day.orders += 1; day.food_cents += o.subtotal_cents || 0;
      for (const i of JSON.parse(o.items_json || '[]')) {
        const it = (day.items[i.name] = day.items[i.name] || { name: i.name, qty: 0, cents: 0 });
        it.qty += i.qty; it.cents += i.line_total_cents;
      }
    }
    return Object.values(byDay).sort((a, b) => (a.date < b.date ? 1 : -1))
      .map((d) => ({ ...d, items: Object.values(d.items).sort((a, b) => b.qty - a.qty) }));
  };
  const list = [];
  ev.restaurants.forEach((r) => {
    const history = Array.isArray(r.wipe_history) ? r.wipe_history : [];
    let prevOrderMax = 0;
    history.forEach((h, i) => {
      const orderMax = Number(h.max_order_id || 0);
      const eraAll = allOrders.filter((o) => o.restaurant_id === r.id && o.id > prevOrderMax && o.id <= orderMax);
      const eraRows = eraAll.filter((o) => onDate(o.created_at));
      if (eraRows.length) {
        const days = daysFromOrders(eraRows);
        list.push(buildOwedRow({
          id: `${r.id}::w${i + 1}`,
          name: h.name || (eraRows[0] && eraRows[0].restaurant_name) || r.id,
          fulfillment: h.fulfillment || events.fulfillmentOf(r),
          rows: eraRows,
          days,
        }));
      }
      prevOrderMax = orderMax;
    });
    if (r.name) {
      const s = salesByDay(ev.id, r.id, { slot: r });
      const days = date ? s.days.filter((d) => d.date === date) : s.days;
      const rows = allOrders.filter((o) => o.restaurant_id === r.id && o.id > prevOrderMax && !events.isOrderBeforeWipe(r, o) && onDate(o.created_at));
      list.push(buildOwedRow({ id: r.id, name: r.name, fulfillment: events.fulfillmentOf(r), rows, days }));
    }
  });
  const taxRows = db.prepare("SELECT id, restaurant_id, tax_cents, created_at, delivered_at FROM orders WHERE event_id = ? AND status != 'cancelled'").all(ev.id)
    .filter((o) => onDate(o.delivered_at || o.created_at));
  const taxByRest = {};
  taxRows.forEach((o) => {
    const slot = ev.restaurants.find((x) => x.id === o.restaurant_id);
    const eraIdx = events.orderWipeEraIndex(slot, o);
    const key = eraIdx >= 0 ? `${o.restaurant_id}::w${eraIdx + 1}` : o.restaurant_id;
    taxByRest[key] = (taxByRest[key] || 0) + (o.tax_cents || 0);
  });
  list.forEach((r) => { r.tax_cents = taxByRest[r.id] || 0; });
  const tax_collected_cents = list.reduce((n, r) => n + r.tax_cents, 0);
  const delivered = db.prepare("SELECT delivery_fee_cents, platform_delivery_cut_cents, tax_cents, tip_driver_cents, tip_restaurant_cents, fulfillment, tip_share_to, delivered_at FROM orders WHERE event_id = ? AND status = 'delivered'").all(ev.id)
    .filter((o) => onDate(o.delivered_at));
  const live = settings.live();
  const feeCut = live.platform_delivery_cut_cents;
  const feeShare = live.driver_delivery_share_cents;
  const platform_revenue_cents = delivered.reduce((n, o) => n + orders.platformCutCents(o), 0);
  const driver_fee_cents = delivered.reduce((n, o) => n + orders.driverFeeCents(o), 0);
  const driver_tip_cents = delivered.reduce((n, o) => n + (o.tip_driver_cents || 0), 0);
  const business_tip_cents = list.reduce((n, r) => n + (r.business_tip_cents || 0), 0);
  const total_paid_at_counter_cents = list.reduce((n, r) => n + (r.paid_at_counter_cents || 0), 0);
  // Payments by method (Cash / Card in app / Card at booth) with Square's estimated fee and the net.
  const payRows = db.prepare("SELECT id, customer_name, subtotal_cents, delivery_fee_cents, platform_delivery_cut_cents, tax_cents, tip_cents, tip_driver_cents, tip_restaurant_cents, tip_share_to, fulfillment, total_cents, payment_method, payment_status, status, square_payment_id, square_reference, square_card, square_fee_cents, refunded_cents, paid_at, created_at FROM orders WHERE event_id = ? AND IFNULL(payment_status,'') != 'awaiting_payment' ORDER BY id DESC").all(ev.id)
    .filter((o) => onDate(o.created_at));
  const grp = () => ({ orders: 0, gross_cents: 0, fee_cents: 0, net_cents: 0 });
  const payments = { cash: grp(), card_app: grp(), card_booth: grp(), refunded_cents: 0, refunded_orders: 0 };
  const cardOrders = [];
  const breakdown = {
    orders: 0,
    food_subtotal_cents: 0,
    delivery_fee_cents: 0,
    tax_cents: 0,
    tip_cents: 0,
    order_total_cents: 0,
    driver_delivery_share_cents: 0,
    driver_tip_share_cents: 0,
    business_delivery_share_cents: 0,
    business_tip_share_cents: 0,
    restaurant_tip_share_cents: 0,
    restaurant_food_owed_cents: 0,
    food_paid_at_counter_cents: 0,
    owner_food_cut_cents: 0,
  };
  const addBreakdown = (o) => {
    breakdown.orders += 1;
    breakdown.food_subtotal_cents += o.subtotal_cents || 0;
    breakdown.delivery_fee_cents += o.delivery_fee_cents || 0;
    breakdown.tax_cents += o.tax_cents || 0;
    breakdown.tip_cents += o.tip_cents || 0;
    breakdown.order_total_cents += o.total_cents || 0;
    breakdown.driver_delivery_share_cents += orders.driverFeeCents(o);
    breakdown.business_delivery_share_cents += orders.platformCutCents(o);
    breakdown.driver_tip_share_cents += o.tip_driver_cents || 0;
    const mode = fulfillmentMod.fulfillmentOf(o);
    const shareTo = o.tip_share_to || fulfillmentMod.tipShareTo(mode);
    if (shareTo === 'business') breakdown.business_tip_share_cents += o.tip_restaurant_cents || 0;
    else breakdown.restaurant_tip_share_cents += o.tip_restaurant_cents || 0;
    if (mode === 'in_person') breakdown.food_paid_at_counter_cents += o.subtotal_cents || 0;
    else {
      const ownerCut = Math.round(((o.subtotal_cents || 0) * cut) / 100);
      breakdown.owner_food_cut_cents += ownerCut;
      breakdown.restaurant_food_owed_cents += (o.subtotal_cents || 0) - ownerCut;
    }
  };
  payRows.forEach((o) => {
    if (o.payment_status === 'refunded') { payments.refunded_cents += o.refunded_cents || o.total_cents || 0; payments.refunded_orders += 1; }
    if (o.status === 'cancelled' && o.payment_status !== 'refunded') return;
    const g = o.payment_method === 'card_booth' ? payments.card_booth : ['square_card', 'stripe'].includes(o.payment_method) ? payments.card_app : payments.cash;
    if (g === payments.cash) { if (o.status === 'cancelled') return; g.orders += 1; g.gross_cents += o.total_cents; g.net_cents += o.total_cents; addBreakdown(o); return; }
    if (o.payment_status === 'refunded') { cardOrders.push({ ...o, fee_cents: o.square_fee_cents || 0, net_cents: -(o.square_fee_cents || 0) }); return; }
    if (o.payment_status !== 'paid') return;
    const fee = o.square_fee_cents != null ? o.square_fee_cents : square.estimateFeeCents(o.total_cents, g === payments.card_booth ? 'booth' : 'in_app');
    g.orders += 1; g.gross_cents += o.total_cents; g.fee_cents += fee; g.net_cents += o.total_cents - fee;
    cardOrders.push({ ...o, fee_cents: fee, net_cents: o.total_cents - fee });
    addBreakdown(o);
  });
  payments.total_fee_cents = payments.card_app.fee_cents + payments.card_booth.fee_cents;
  payments.card_gross_cents = payments.card_app.gross_cents + payments.card_booth.gross_cents;
  payments.card_net_cents = payments.card_app.net_cents + payments.card_booth.net_cents;
  payments.fee_note = 'Estimates: 2.9% + 30c for in-app cards, 2.6% + 15c for Tap to Pay at the booth. Your Square dashboard has the real fees.';
  res.json({
    event_id: ev.id, date, today, payments, card_orders: cardOrders.slice(0, 60), all_days: [...new Set(ev.restaurants.filter((r) => r.name).flatMap((r) => salesByDay(ev.id, r.id).days.map((d) => d.date)))].sort().reverse(), owner_cut_percent: cut, restaurants: list,
    total_owed_cents: list.reduce((n, r) => n + r.owed_cents, 0),
    total_paid_at_counter_cents,
    business_tip_cents,
    tax_collected_cents,
    delivery_fee_cents: live.delivery_fee_cents,
    platform_delivery_cut_cents: feeCut,
    driver_delivery_share_cents: feeShare,
    delivered_orders: delivered.length,
    platform_revenue_cents,
    driver_payout_cents: driver_fee_cents + driver_tip_cents,
    driver_fee_cents,
    driver_tip_cents,
    money_breakdown: {
      ...breakdown,
      driver_earnings_cents: breakdown.driver_delivery_share_cents + breakdown.driver_tip_share_cents,
      business_share_cents: breakdown.business_delivery_share_cents + breakdown.business_tip_share_cents,
      restaurant_share_cents: breakdown.restaurant_food_owed_cents + breakdown.food_paid_at_counter_cents + breakdown.restaurant_tip_share_cents,
      // OWNER TAKE (what Michael keeps): the business share of each delivery fee ($6 of $10)
      // + the business half of in-app tips at restaurants with no portal (in person)
      // + any food commission (0% unless set). Driver pay is already separate and not in here.
      owner_take_cents: breakdown.business_delivery_share_cents + breakdown.business_tip_share_cents + breakdown.owner_food_cut_cents,
    },
    assumption: `Partner restaurants get ${100 - cut}% of food sales${cut ? ` (owner keeps ${cut}%)` : ''}. Food for in-person orders is paid at the counter, not owed to the restaurant. Of each $${(live.delivery_fee_cents/100).toFixed(0)} delivery fee the platform keeps $${(feeCut/100).toFixed(0)} and the driver gets $${(feeShare/100).toFixed(0)}. In-app tips: partner ${live.tip_driver_percent}% driver / ${live.tip_restaurant_percent}% restaurant; in-person ${live.tip_in_person_driver_percent}% driver / ${live.tip_in_person_business_percent}% business.`,
    unassigned: dispatch.unassignedWaiting(ev.id),
  });
});

/**
 * RESTAURANT PAYOUTS (Money view): per-restaurant settlement for one event
 * (?event_id=, default the active one). Mark paid records a payout; CSV export.
 */
const payouts = require('../payouts');
router.get('/payouts', (req, res) => res.json(payouts.settlement(req.query.event_id ? String(req.query.event_id) : null)));
router.get('/payouts.csv', (req, res) => {
  const out = payouts.csv(req.query.event_id ? String(req.query.event_id) : null);
  res.type('text/csv').attachment(out.filename).send(out.body);
});
router.post('/payouts/mark-paid', (req, res, next) => {
  try {
    const b = req.body || {};
    res.status(201).json(payouts.markPaid({ event_id: b.event_id || null, restaurant_id: String(b.restaurant_id || ''), amount_cents: b.amount_cents, method: b.method, note: b.note }));
  } catch (e) { next(e); }
});
router.delete('/payouts/:id', (req, res, next) => {
  try { res.json(payouts.undo(req.params.id)); } catch (e) { next(e); }
});

router.get('/tips', (req, res) => {
  const eventId = req.query.event_id ? String(req.query.event_id) : null;
  const drivers = db
    .prepare(
      `SELECT d.id AS driver_id, d.name AS driver_name,
              COUNT(CASE WHEN o.status = 'delivered' THEN 1 END) AS delivered_orders,
              COALESCE(SUM(CASE WHEN o.status = 'delivered' THEN o.tip_driver_cents END), 0) AS earned_cents,
              COALESCE(SUM(CASE WHEN o.status IN ('accepted','preparing','out_for_delivery') THEN o.tip_driver_cents END), 0) AS pending_cents
       FROM drivers d
       LEFT JOIN orders o ON o.driver_id = d.id AND (? IS NULL OR o.event_id = ?)
       GROUP BY d.id ORDER BY earned_cents DESC, d.name`
    )
    .all(eventId, eventId);
  const tipOrderRows = db
    .prepare(
      `SELECT id, event_id, restaurant_id, restaurant_name, tip_restaurant_cents, created_at
       FROM orders WHERE status = 'delivered' AND IFNULL(tip_share_to, 'restaurant') = 'restaurant' AND (? IS NULL OR event_id = ?)`
    )
    .all(eventId, eventId);
  const tipGroups = new Map();
  for (const o of tipOrderRows) {
    const slot = events.getRestaurant(o.event_id, o.restaurant_id);
    const eraIdx = events.orderWipeEraIndex(slot, o);
    const key = `${o.event_id}::${o.restaurant_id}::${eraIdx}`;
    const eraName = eraIdx >= 0
      ? ((slot.wipe_history[eraIdx] && slot.wipe_history[eraIdx].name) || o.restaurant_name || o.restaurant_id)
      : events.currentRestaurantName(o.event_id, o.restaurant_id, o.restaurant_name, { orderId: o.id, createdAt: o.created_at });
    const g = tipGroups.get(key) || { event_id: o.event_id, restaurant_id: eraIdx >= 0 ? `${o.restaurant_id}::w${eraIdx + 1}` : o.restaurant_id, restaurant_name: eraName, delivered_orders: 0, earned_cents: 0 };
    g.delivered_orders += 1;
    g.earned_cents += o.tip_restaurant_cents || 0;
    tipGroups.set(key, g);
  }
  const restaurants = [...tipGroups.values()].sort((a, b) => b.earned_cents - a.earned_cents);
  const live = settings.live();
  const businessRows = db
    .prepare(
      `SELECT COUNT(*) AS delivered_orders, COALESCE(SUM(tip_restaurant_cents), 0) AS earned_cents
       FROM orders WHERE status = 'delivered' AND IFNULL(tip_share_to, 'restaurant') = 'business' AND (? IS NULL OR event_id = ?)`
    )
    .get(eventId, eventId);
  res.json({
    event_id: eventId,
    driver_percent: live.tip_driver_percent,
    tip_in_person_driver_percent: live.tip_in_person_driver_percent,
    total_driver_cents: drivers.reduce((s, r) => s + r.earned_cents, 0),
    total_restaurant_cents: restaurants.reduce((s, r) => s + r.earned_cents, 0),
    total_business_cents: businessRows.earned_cents || 0,
    business_orders: businessRows.delivered_orders || 0,
    drivers,
    restaurants,
  });
});

/** Every automatic customer text with a sample, for the admin Texts preview. */
router.get('/text-templates', (req, res) => {
  const n = require('../notifications');
  res.json({ mode: n.isLive && n.isLive() ? 'live' : 'dry_run', templates: require('../deliveryAlerts').templates() });
});

/** Recent text messages across all orders (newest first) for the admin text log. */
router.get('/notifications', (req, res) => {
  res.json(
    db.prepare(
      `SELECT n.id, n.order_id, n.kind, n.to_phone, n.body, n.status, n.error, n.created_at, o.customer_name, o.campsite
       FROM notifications n LEFT JOIN orders o ON o.id = n.order_id ORDER BY n.id DESC LIMIT 300`
    ).all()
  );
});

/**
 * Current settings for the admin hub. Values come from .env (edit .env and
 * restart to change them). Secret keys are NEVER returned - only whether each is set.
 */
const WIPE_NOTE = 'Free hosting plan: every update, and about 15 minutes with no visitors, wipes the saved data. Orders, payouts, tips, texts, restaurants, menus, drivers, settings, and every restaurant and driver login code are lost. New login codes are made and the demo restaurants come back. A paid plan with a disk keeps everything (set DB_PATH=/var/data/app.db and EVENTS_DIR=/var/data/events, or PERSISTENT_DISK=1).';
function settingsPayload(live) {
  const set = (v) => Boolean(v && String(v).trim());
  return {
    ...live,
    tax_rate: live.tax_rate_percent / 100,
    editable: true,
    storage_persistent: config.persistentStorage,
    persistence_note: config.persistentStorage
      ? 'You can change these here. New orders use the new numbers; orders already placed keep the old ones.'
      : WIPE_NOTE,
    wipe_note: config.persistentStorage ? '' : WIPE_NOTE,
    tip_presets_cents: config.tipPresetsCents,
    max_tip_cents: live.max_tip_cents,
    order_window_minutes: live.order_window_minutes,
    prep_minutes: live.prep_minutes,
    tz: live.tz,
    driver_speed_kmh: live.driver_speed_kmh,
    stop_minutes: live.stop_minutes,
    eta_change_minutes: live.eta_change_minutes,
    close_alert_meters: live.close_alert_meters,
    close_alert_minutes: live.close_alert_minutes,
    zone_check: live.zone_check,
    card_enabled: live.card_enabled,
    delivery_zips: live.delivery_zips,
    owner_cut_percent: live.owner_cut_percent,
    base_url: config.baseUrl,
    base_url_source: config.baseUrlSource(),
    keys: {
      stripe: { set: set(config.stripeSecretKey), webhook_set: set(config.stripeWebhookSecret), effect: config.stripeEnabled ? 'Card payments via Stripe Checkout' : 'Pay on delivery (no STRIPE_SECRET_KEY)' },
      // Square: only "set" flags and the environment name, never the values.
      square: {
        set: square.configured(),
        application_id_set: set(process.env.SQUARE_APPLICATION_ID),
        access_token_set: set(process.env.SQUARE_ACCESS_TOKEN),
        location_id_set: set(process.env.SQUARE_LOCATION_ID),
        env: square.envName(),
        enabled: square.enabled(),
        effect: !square.configured() ? 'Card option hidden: cash on delivery only (Square env vars not set)'
          : square.enabled() ? `Card payments on (Square ${square.envName()})` : `Square ${square.envName()} is set up, card payments switched off below`,
      },
      twilio: { set: set(config.twilioSid) && set(config.twilioToken) && set(config.twilioFrom), dry_run: !notifications.isLive(), effect: notifications.isLive() ? 'Real texts via Twilio' : 'Dry-run: texts are logged, not sent' },
      openai: { set: set(config.openaiApiKey), model: config.openaiModel, effect: set(config.openaiApiKey) ? 'AI menu assistant + AI route review on' : 'Built-in menu parser + route planner (no AI key)' },
      admin_password_default: config.adminPassword === 'change-me',
    },
  };
}

router.get('/settings', (req, res) => {
  res.json(settingsPayload(settings.live()));
});

router.put('/settings', (req, res, next) => {
  try {
    res.json(settingsPayload(settings.save(req.body || {})));
  } catch (e) { next(e); }
});

module.exports = router;
