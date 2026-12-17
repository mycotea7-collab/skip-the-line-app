/**
 * events.js - Per-event (per-weekend) restaurant line-up.
 *
 * IMPORTANT: there are NO hardcoded restaurants in this codebase.
 * Each weekend/festival Michael partners with a different set of restaurants.
 * The line-up lives in an event JSON file: data/events/<event-id>.json
 *
 * Restaurant entries start as EMPTY SLOTS. The admin adds a slot and prints
 * its QR code; the restaurant scans it and fills in its own name, logo text
 * and menu on the setup page (setup.html). Until a slot has a name and at
 * least one menu item, customers never see it.
 *
 * Restaurant entry shape (all optional except id):
 *   { id, name, logo_text, tagline, image, lat, lng,
 *     window_starts: ["2026-12-05T17:00", ...],   // scheduled 1-hour order windows (server local time)
 *     menu: [{ id, name, description, price, category, available }] }
 *
 *   paused: true   // optional: "Stop taking orders" from the restaurant dashboard
 *   hourly_cap: 10 // optional: max orders per window (default HOURLY_ORDER_CAP)
 *   window_offset: 30 // optional: minutes past the hour its windows close on (restaurant-1 = 0, restaurant-2 = 30)
 *   hours: { opens: "07:00", closes: "14:00" } // optional opening hours in config.tz
 *          (default America/New_York, 24h). Outside them customers see "Closed" and orders are refused.
 *          No hours = open whenever a window is running. closes < opens = past midnight.
 *
 * Restaurants are an open list per weekend (never hardcoded in code).
 */
const fs = require('fs');
const path = require('path');
const config = require('./config');
const settings = require('./settings');
const { validateLogo } = require('./logo');
const { getSetting, setSetting } = require('./db');
const fulfillment = require('./fulfillment');

const EVENTS_DIR = path.resolve(config.eventsDir);
fs.mkdirSync(EVENTS_DIR, { recursive: true });

// Event and restaurant ids end up in file names / URLs, so keep them simple.
const ID_PATTERN = /^[a-z0-9][a-z0-9-_]{0,63}$/i;
const isNum = (v) => typeof v === 'number' && Number.isFinite(v);

/** Validate one menu item; pushes problems into `errors`. `label` names it for people ("Pop", or "item 3"). */
function validateItem(item, w, errors, ids, label) {
  if (!item || typeof item !== 'object') return errors.push(`${w} must be an object.`);
  const who = label || w;
  if (typeof item.id !== 'string' || !item.id.trim()) errors.push(`${who}: the item has no id.`);
  else if (ids.has(item.id)) errors.push(`${who}: the id "${item.id}" is used twice.`);
  else ids.add(item.id);
  if (typeof item.name !== 'string' || !item.name.trim()) errors.push(`${who} needs a name.`);
  if (!isNum(item.price) || item.price < 0 || item.price > 10000) errors.push(`${who} needs a price like 2.00 (numbers only, $0 to $10,000).`);
  if (item.option_groups !== undefined) require('./options').validateGroups(item.option_groups, who, errors);
}

/** Validate an event object; returns a list of problems (empty = valid). */
function validateEvent(ev) {
  const errors = [];
  if (!ev || typeof ev !== 'object') return ['Event must be a JSON object.'];
  if (!ID_PATTERN.test(ev.id || '')) errors.push('id must be letters, numbers, dashes (e.g. "2026-12-05-weekend").');
  if (ev.location !== undefined && ev.location !== null) {
    const l = ev.location;
    if (!isNum(l.lat) || !isNum(l.lng)) errors.push('location needs numeric lat and lng (or remove it).');
    if (l.radius_km !== undefined && !isNum(l.radius_km)) errors.push('location.radius_km must be a number.');
  }
  if (!Array.isArray(ev.restaurants)) {
    errors.push('restaurants must be an array (it can be empty).');
    return errors;
  }
  const seen = new Set();
  ev.restaurants.forEach((r, i) => {
    const where = `restaurants[${i}]`;
    if (!r || typeof r !== 'object') return errors.push(`${where} must be an object.`);
    if (!ID_PATTERN.test(r.id || '')) errors.push(`${where}.id must be a short slug, e.g. "restaurant-1".`);
    else if (seen.has(r.id)) errors.push(`${where}.id "${r.id}" is used twice.`);
    else seen.add(r.id);
    if (r.name !== undefined && typeof r.name !== 'string') errors.push(`${where}.name must be text (it may be blank for an empty slot).`);
    if ((r.lat !== undefined && r.lat !== null && !isNum(r.lat)) || (r.lng !== undefined && r.lng !== null && !isNum(r.lng))) {
      errors.push(`${where}.lat/lng must be numbers.`);
    }
    if (r.window_starts !== undefined) {
      if (!Array.isArray(r.window_starts) || r.window_starts.some((t) => Number.isNaN(Date.parse(t)))) {
        errors.push(`${where}.window_starts must be a list of date-times like "2026-12-05T17:00".`);
      }
    }
    if (r.hourly_cap !== undefined && r.hourly_cap !== null && !(Number.isInteger(r.hourly_cap) && r.hourly_cap >= 1 && r.hourly_cap <= 500)) {
      errors.push(`${where}.hourly_cap must be a whole number from 1 to 500.`);
    }
    if (r.window_minutes !== undefined && r.window_minutes !== null && !(Number.isInteger(r.window_minutes) && r.window_minutes >= 15 && r.window_minutes <= 180)) {
      errors.push(`${where}.window_minutes must be a whole number from 15 to 180.`);
    }
    if (r.prep_minutes !== undefined && r.prep_minutes !== null && !(Number.isInteger(r.prep_minutes) && r.prep_minutes >= 0 && r.prep_minutes <= 180)) {
      errors.push(`${where}.prep_minutes must be a whole number from 0 to 180.`);
    }
    if (r.window_offset !== undefined && r.window_offset !== null && !(Number.isInteger(r.window_offset) && r.window_offset >= 0 && r.window_offset <= 59)) {
      errors.push(`${where}.window_offset must be minutes past the hour from 0 to 59 (0 = windows close on the hour, 30 = at half past).`);
    }
    if (r.hours !== undefined && r.hours !== null) {
      const ok = r.hours && HHMM.test(r.hours.opens || '') && HHMM.test(r.hours.closes || '') && r.hours.opens !== r.hours.closes;
      if (!ok) errors.push(`${where}.hours must look like {"opens":"07:00","closes":"14:00"} (different times).`);
    }
    if (r.fulfillment !== undefined && r.fulfillment !== null && r.fulfillment !== '' && r.fulfillment !== 'partner' && r.fulfillment !== 'in_person') {
      errors.push(`${where}.fulfillment must be "partner" or "in_person".`);
    }
    if (r.image) {
      try { validateLogo(r.image); }
      catch (e) { errors.push(`${where}.image: ${e.message}`); }
    }
    const menu = r.menu === undefined ? [] : r.menu;
    if (!Array.isArray(menu)) return errors.push(`${where}.menu must be an array.`);
    const ids = new Set();
    menu.forEach((item, j) => validateItem(item, `${where}.menu[${j}]`, errors, ids, item && typeof item.name === 'string' && item.name.trim() ? `"${item.name.trim().slice(0, 40)}"` : `Item ${j + 1}`));
  });
  return errors;
}

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;
const minutesOf = (hhmm) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3));
/** "14:00" -> "2:00 PM" */
function hhmmLabel(hhmm) {
  const h = Number(hhmm.slice(0, 2));
  return `${h % 12 || 12}:${hhmm.slice(3)} ${h < 12 ? 'AM' : 'PM'}`;
}
/**
 * Minutes past midnight for `now` in a named time zone (e.g. America/New_York).
 * Opening hours then don't depend on the host's TZ (Render often has none).
 */
function minutesInZone(now, tz = (settings.live && settings.live().tz) || config.tz) {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: tz, hour: 'numeric', minute: 'numeric', hourCycle: 'h23', hour12: false }).formatToParts(now);
  const n = (type) => Number(parts.find((p) => p.type === type).value);
  return n('hour') * 60 + n('minute');
}

/**
 * Opening hours check in the festival time zone (config.tz, default America/New_York).
 * Returns { set, open, opens, closes, label }. No hours set = always open.
 */
function hoursState(r, now = new Date()) {
  const h = r && r.hours;
  if (!h) return { set: false, open: true, opens: null, closes: null, label: '' };
  const m = minutesInZone(now);
  const o = minutesOf(h.opens);
  const c = minutesOf(h.closes);
  const open = o < c ? m >= o && m < c : m >= o || m < c; // closes < opens = runs past midnight
  return { set: true, open, opens: h.opens, closes: h.closes, label: `${hhmmLabel(h.opens)}-${hhmmLabel(h.closes)}` };
}

/** A restaurant is "listed" once it has a name and at least one available item. */
function isListed(r) {
  return Boolean(r && r.name && r.name.trim() && (r.menu || []).some((m) => m.available !== false));
}

function listEvents() {
  return fs
    .readdirSync(EVENTS_DIR)
    .filter((f) => f.endsWith('.json') && !f.startsWith('_'))
    .map((f) => {
      try {
        const ev = JSON.parse(fs.readFileSync(path.join(EVENTS_DIR, f), 'utf8'));
        const loc = ev.location || {};
        return {
          id: ev.id, name: ev.name || '', dates: ev.dates || '', restaurants: (ev.restaurants || []).length,
          named_restaurants: (ev.restaurants || []).filter((r) => r && r.name).length,
          area: Number.isFinite(loc.lat) ? { lat: loc.lat, lng: loc.lng, radius_km: loc.radius_km || null } : null,
          file: f,
        };
      } catch (e) {
        return { id: f.replace(/\.json$/, ''), name: '(unreadable JSON)', file: f, error: e.message };
      }
    });
}

/** Load one event (null if missing/invalid). Read from disk each time so edits show up live. */
function loadEvent(id) {
  if (!id || !ID_PATTERN.test(id)) return null;
  const file = path.join(EVENTS_DIR, `${id}.json`);
  if (!fs.existsSync(file)) return null;
  try {
    const ev = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (validateEvent(ev).length) return null;
    ev.restaurants.forEach((r) => { r.menu = r.menu || []; r.name = r.name || ''; r.fulfillment = fulfillment.fulfillmentOf(r); });
    return ev;
  } catch {
    return null;
  }
}

/**
 * The restaurant's CURRENT name (orders snapshot the name at order time, so a renamed
 * "Demo Grill" -> "Gilligans" kept showing the old name). Falls back to the snapshot
 * when the restaurant or event is gone. Event files are cached for 1 s so a list of
 * 300 orders doesn't read the file 300 times.
 */
const nameCache = new Map();
function parseUtcMs(ts) {
  if (!ts) return NaN;
  const s = String(ts).trim();
  return Date.parse(s.includes('T') ? s : s.replace(' ', 'T') + 'Z');
}

/** True when an order was created before the slot's most recent wipe. */
function isOrderBeforeWipe(r, order) {
  if (!r || !order) return false;
  const oid = Number(order.id !== undefined ? order.id : order.orderId);
  if (Number.isFinite(r.wiped_order_id) && r.wiped_order_id > 0 && Number.isFinite(oid)) {
    return oid <= r.wiped_order_id;
  }
  if (r.wiped_at) {
    const w = Date.parse(r.wiped_at);
    const c = parseUtcMs(order.created_at !== undefined ? order.created_at : order.createdAt);
    if (Number.isFinite(w) && Number.isFinite(c)) return c < w;
  }
  return false;
}

/** True when a batch/window was created before the slot's most recent wipe. */
function isBatchBeforeWipe(r, batch) {
  if (!r || !batch) return false;
  const bid = Number(batch.id !== undefined ? batch.id : batch.batchId);
  if (Number.isFinite(r.wiped_batch_id) && r.wiped_batch_id > 0 && Number.isFinite(bid)) {
    return bid <= r.wiped_batch_id;
  }
  if (r.wiped_at) {
    const w = Date.parse(r.wiped_at);
    const o = parseUtcMs(batch.opens_at !== undefined ? batch.opens_at : batch.opensAt);
    if (Number.isFinite(w) && Number.isFinite(o)) return o < w;
  }
  return false;
}

/** Which historical wipe era (index in r.wipe_history) an order belongs to, or -1 for current kitchen. */
function orderWipeEraIndex(r, order) {
  if (!r || !Array.isArray(r.wipe_history) || !r.wipe_history.length || !order) return -1;
  const oid = Number(order.id !== undefined ? order.id : order.orderId);
  for (let i = 0; i < r.wipe_history.length; i++) {
    const h = r.wipe_history[i];
    if (Number.isFinite(h.max_order_id) && Number.isFinite(oid)) {
      if (oid <= h.max_order_id) return i;
    } else if (h.wiped_at) {
      const w = Date.parse(h.wiped_at);
      const c = parseUtcMs(order.created_at !== undefined ? order.created_at : order.createdAt);
      if (Number.isFinite(w) && Number.isFinite(c) && c < w) return i;
    }
  }
  return -1;
}

function currentRestaurantName(eventId, restaurantId, fallback = '', opts = null) {
  if (!eventId || !restaurantId) return fallback || '';
  let hit = nameCache.get(eventId);
  if (!hit || Date.now() - hit.at > 1000) {
    hit = { at: Date.now(), ev: loadEvent(eventId) };
    nameCache.set(eventId, hit);
  }
  const r = hit.ev && hit.ev.restaurants.find((x) => x.id === String(restaurantId));
  const name = r && String(r.name || '').trim();
  // t188: a slot that is still there but has no name (name cleared, or kitchen wiped) shows
  // no name. Before, a blank name fell back to the name saved on the order, so drivers kept
  // seeing the old restaurant name. The saved name is only used if the slot itself is gone.
  if (r) {
    if (!name) return '';
    // t189: when a wiped slot is reused by a new kitchen, keep the historical kitchen name on
    // orders/batches created before the wipe so old records are never relabeled as the new kitchen.
    if (opts && isOrderBeforeWipe(r, opts)) {
      const idx = orderWipeEraIndex(r, opts);
      const eraName = idx >= 0 && r.wipe_history[idx] && String(r.wipe_history[idx].name || '').trim();
      return eraName || fallback || '';
    }
    if (opts && opts.batchId !== undefined && isBatchBeforeWipe(r, opts)) {
      return fallback || '';
    }
    return name;
  }
  return fallback || '';
}

/** Save (create or replace) an event file. Throws with .errors if invalid. */
function saveEvent(ev) {
  nameCache.clear();
  const clean = { ...ev };
  delete clean._readme;
  const errors = validateEvent(clean);
  if (errors.length) throw Object.assign(new Error('Invalid event'), { errors, status: 400 });
  fs.writeFileSync(path.join(EVENTS_DIR, `${clean.id}.json`), JSON.stringify(clean, null, 2));
  return clean;
}

/** Minutes past the hour this slot would close on if it has no saved setting.
 *  Odd-numbered ids (restaurant-1, 3, 5…) close on the hour; even ids at :30. */
function defaultWindowOffset(r) {
  const m = /(\d+)$/.exec((r && r.id) || '');
  if (m) return Number(m[1]) % 2 === 1 ? 0 : 30;
  return 0;
}

/** The close-time this restaurant actually uses (saved setting, else the slot default). */
function chosenWindowOffset(r) {
  const n = Number(r && r.window_offset);
  if (r && r.window_offset !== undefined && r.window_offset !== null && Number.isInteger(n) && n >= 0) return n;
  return defaultWindowOffset(r);
}

/**
 * Close times stay on the existing :00 / :30 waves (no :15 / :45).
 * A new restaurant gets whichever wave currently has fewer restaurants; a tie goes to :00.
 * So restaurant 3 joins the on-the-hour wave with restaurant 1, restaurant 4 joins :30, and so on.
 * The organizer can still move a restaurant to the other wave on Admin.
 */
function nextWindowOffset(restaurants) {
  let hour = 0, half = 0;
  for (const r of restaurants || []) {
    if ((chosenWindowOffset(r) % 60) === 30) half += 1;
    else hour += 1;
  }
  return hour <= half ? 0 : 30;
}

/** Add an EMPTY restaurant slot to an event. Returns the new slot (with its own window, portal token is created by the route). */
function addSlot(eventId) {
  const ev = loadEvent(eventId);
  if (!ev) throw Object.assign(new Error('Event not found.'), { status: 404 });
  let n = ev.restaurants.length + 1;
  while (ev.restaurants.some((r) => r.id === `restaurant-${n}`)) n++;
  const slot = { id: `restaurant-${n}`, name: '', logo_text: '', tagline: '', menu: [], window_offset: nextWindowOffset(ev.restaurants), fulfillment: 'partner' }; // Partner = has a kitchen screen (the admin can switch to I order in person)
  ev.restaurants.push(slot);
  saveEvent(ev);
  return slot;
}

/** Replace selected fields of one restaurant entry (used by the setup page). */
const slug = (x) => String(x).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'item';

/**
 * Clean a menu sent from the setup page or the restaurant dashboard.
 * Keeps existing item ids (so carts keep working), makes ids for new items,
 * price in dollars (2 decimals), category default "Menu", available = not sold out.
 */
/** Optional item photo: a small png/jpeg/webp data URL (the portal shrinks it first). Anything else is dropped. */
const ITEM_IMAGE = /^data:image\/(png|jpeg|jpg|webp);base64,[A-Za-z0-9+/]+={0,2}$/i;
const ITEM_IMAGE_MAX_CHARS = 220000; // ~160 KB JPEG (800 px), so a 20-item menu stays well under 4 MB
function cleanItemImage(v) {
  return typeof v === 'string' && v.length <= ITEM_IMAGE_MAX_CHARS && ITEM_IMAGE.test(v.trim()) ? v.trim() : '';
}

function cleanImageCredit(v) {
  if (!v || typeof v !== 'object') return null;
  const photographer = String(v.photographer || '').replace(/<[^>]+>/g, '').trim().slice(0, 80);
  const source = String(v.source || '').trim().slice(0, 40);
  const license = String(v.license || '').trim().slice(0, 60);
  const license_url = String(v.license_url || '').trim().slice(0, 200);
  const url = String(v.url || '').trim().slice(0, 300);
  const title = String(v.title || '').trim().slice(0, 80);
  const required = v.required !== false;
  const label = String(v.label || [photographer, source, license].filter(Boolean).join(' · ')).trim().slice(0, 160);
  if (!photographer && !source && !license) return null;
  return { photographer, source, license, license_url, url, title, required, label };
}

/**
 * A menu price typed by a person: 2, 2.5, "2.00", "$2", "$ 1.99", "1,50", " 3 ". NaN when it is not a price
 * (blank, text, negative sign is kept so validation can reject it).
 */
function parsePrice(v) {
  if (typeof v === 'number') return v;
  const t = String(v == null ? '' : v).replace(/[$\s]/g, '').replace(/^usd/i, '');
  if (!t) return NaN;
  const norm = /^\d+,\d{1,2}$/.test(t) ? t.replace(',', '.') : t.replace(/,/g, '');
  return /^-?\d*\.?\d+$|^-?\d+\.$/.test(norm) ? Number(norm) : NaN;
}

let stockIdSet = null;
const randSuffix = () => Math.random().toString(36).slice(2, 6).padEnd(4, '0');

/**
 * Items the owner types get their own unique id. An id is never a stock sample id ("lemonade", "fries"...),
 * so "Lemonade" typed by an owner can never be mistaken for the leftover sample. { stable: true } is for the seed data only.
 */
function normaliseMenu(menu, opts = {}) {
  if (!Array.isArray(menu)) throw Object.assign(new Error('menu must be a list.'), { status: 400 });
  const used = new Set();
  const stock = opts.stable ? new Set() : (stockIdSet || (stockIdSet = require('./demoSeed').stockIds()));
  return menu.map((i) => {
    let id = typeof i.id === 'string' && i.id.trim() ? i.id.trim().slice(0, 60) : slug(i.name);
    if (!(typeof i.id === 'string' && i.id.trim()) && !opts.stable) {
      // New item: a readable id plus a short random tail when the plain one is a stock id or already used.
      if (stock.has(id) || used.has(id)) id = `${id.slice(0, 34)}-${randSuffix()}`;
    }
    while (used.has(id)) id += '-2';
    used.add(id);
    return {
      id,
      name: String(i.name || '').trim().slice(0, 80),
      description: String(i.description || '').trim().slice(0, 200),
      price: Math.round(parsePrice(i.price) * 100) / 100,
      category: String(i.category || 'Menu').trim().slice(0, 40) || 'Menu',
      available: i.available !== false,
      ...(Array.isArray(i.option_groups) && i.option_groups.length ? { option_groups: require('./options').normaliseGroups(i.option_groups, parsePrice) } : {}),
      ...(cleanItemImage(i.image) ? { image: cleanItemImage(i.image) } : {}),
      ...(cleanItemImage(i.image) && cleanImageCredit(i.image_credit) ? { image_credit: cleanImageCredit(i.image_credit) } : {}),
    };
  });
}

function updateRestaurant(eventId, restaurantId, fields) {
  const ev = loadEvent(eventId);
  if (!ev) throw Object.assign(new Error('Event not found.'), { status: 404 });
  const r = ev.restaurants.find((x) => x.id === restaurantId);
  if (!r) throw Object.assign(new Error('Restaurant slot not found.'), { status: 404 });
  // t188/t189: giving a wiped slot a new name (admin or kitchen setup) starts a new kitchen there.
  // Keep wiped_at / wiped_order_id / wiped_batch_id / wipe_history as the cutoff for the new kitchen.
  if (r.wiped && fields.wiped === undefined && typeof fields.name === 'string' && fields.name.trim()) { r.wiped = false; }
  Object.assign(r, fields);
  saveEvent(ev);
  return r;
}

function getActiveEventId() {
  return getSetting('active_event_id') || null;
}

function setActiveEventId(id) {
  if (id !== null && !loadEvent(id)) throw new Error(`Event "${id}" not found or invalid.`);
  setSetting('active_event_id', id === null ? '' : id);
}

function getActiveEvent() {
  return loadEvent(getActiveEventId());
}

/** Restaurant (any event) by ids, or null. */
function getRestaurant(eventId, restaurantId) {
  const ev = loadEvent(eventId);
  const r = ev && ev.restaurants.find((x) => x.id === String(restaurantId));
  return r ? { eventId: ev.id, ...r } : null;
}

/** Restaurant from the ACTIVE event, or null. */
function getActiveRestaurant(restaurantId) {
  const id = getActiveEventId();
  return id ? getRestaurant(id, restaurantId) : null;
}

/**
 * First run only: if there are no events at all, create "this-weekend" with TWO
 * placeholder restaurants, "Restaurant 1" and "Restaurant 2" (empty menus), and
 * make it active, so the front page shows two restaurants to pick from right away.
 * The admin or each restaurant renames them and types in their own menu.
 * (Placeholder names only - no real restaurant names are hardcoded.)
 */
function ensureStarterEvent() {
  if (getActiveEvent() || listEvents().length) return null;
  const ev = saveEvent({
    id: 'this-weekend', name: '', dates: '',
    restaurants: [1, 2].map((n) => ({ id: `restaurant-${n}`, name: `Restaurant ${n}`, logo_text: '', tagline: '', menu: [], window_offset: n === 1 ? 0 : 30, fulfillment: 'in_person' })), // windows alternate: :00 / :30
  });
  setActiveEventId(ev.id);
  return ev;
}

/**
 * Restaurant map pin. Accepts { lat, lng } as numbers or numeric text; both blank/null clears the pin.
 * Returns { lat, lng } (clean numbers, 6 decimals) or { lat: null, lng: null }; throws a 400 on anything else.
 */
function parsePin(latIn, lngIn) {
  const blank = (v) => v === null || v === undefined || v === '';
  if (blank(latIn) && blank(lngIn)) return { lat: null, lng: null };
  const lat = Number(latIn), lng = Number(lngIn);
  if (blank(latIn) || blank(lngIn) || !Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) {
    throw Object.assign(new Error('Pick a spot on the map or use your current location.'), { status: 400 });
  }
  return { lat: Math.round(lat * 1e6) / 1e6, lng: Math.round(lng * 1e6) / 1e6 };
}

module.exports = {
  ensureStarterEvent,
  hoursState,
  minutesInZone,
  HHMM,
  parsePin,
  normaliseMenu,
  parsePrice,
  validateEvent,
  isListed,
  listEvents,
  loadEvent,
  saveEvent,
  currentRestaurantName,
  isOrderBeforeWipe,
  isBatchBeforeWipe,
  orderWipeEraIndex,
  addSlot,
  updateRestaurant,
  getActiveEventId,
  setActiveEventId,
  getActiveEvent,
  getRestaurant,
  getActiveRestaurant,
  defaultWindowOffset,
  chosenWindowOffset,
  nextWindowOffset,
  fulfillmentOf: fulfillment.fulfillmentOf,
  normalizeFulfillment: fulfillment.normalizeFulfillment,
  isInPerson: fulfillment.isInPerson,
};
