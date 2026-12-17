/**
 * demoSeed.js - DEMO DATA so the whole flow can be tried right away
 * (the free Render plan wipes saved data on every sleep/redeploy).
 *
 * On startup, for the two starter slots ONLY (restaurant-1 / restaurant-2):
 *   - if the slot still has its default name ("Restaurant 1"/"Restaurant 2") AND no menu
 *     items, it becomes "Demo Grill" / "Demo Tacos" with a few sample items and prices,
 *     no opening-hours limit (open all day - doesn't depend on TZ), and an order window
 *     is opened so test orders can be placed immediately (windows then roll hourly).
 *   - a slot that has any menu item or a custom name is NEVER touched.
 * Turn it off with SEED_DEMO=0 (on by default).
 */
const config = require('./config');
const events = require('./events');

const DEMO = {
  'restaurant-1': {
    defaultName: 'Restaurant 1', window_offset: 0, name: 'Demo Grill', logo_text: 'DG', tagline: 'Sample menu - rename me at /r', cuisine: 'American · Burgers',
    menu: [
      { name: 'Smash Burger', price: 12, category: 'Mains' },
      { name: 'Chicken Sandwich', price: 11, category: 'Mains' },
      { name: 'Fries', price: 5, category: 'Sides' },
      { name: 'Lemonade', price: 4, category: 'Drinks' },
    ],
  },
  'restaurant-2': {
    defaultName: 'Restaurant 2', window_offset: 30, name: 'Demo Tacos', logo_text: 'DT', tagline: 'Sample menu - rename me at /r', cuisine: 'Mexican · Tacos',
    menu: [
      { name: 'Taco Trio', price: 11, category: 'Mains' },
      { name: 'Burrito', price: 12, category: 'Mains' },
      { name: 'Chips & Salsa', price: 4, category: 'Sides' },
      { name: 'Horchata', price: 4, category: 'Drinks' },
    ],
  },
};

const enabled = () => !/^(0|false|off|no)$/i.test(String(process.env.SEED_DEMO ?? '1').trim());

/** Returns the ids of restaurants that were seeded (empty when nothing changed). */
function run() {
  if (!enabled()) return [];
  const ev = events.getActiveEvent();
  if (!ev) return [];
  const seeded = [];
  for (const r of ev.restaurants) {
    const d = DEMO[r.id];
    if (!d) continue;
    const name = (r.name || '').trim();
    if ((r.menu || []).length || (name && name !== d.defaultName)) continue; // real data: never overwrite
    if (r.wiped) continue; // t188: a kitchen wiped by the admin stays empty after a restart
    events.updateRestaurant(ev.id, r.id, {
      name: d.name, logo_text: d.logo_text, tagline: d.tagline, cuisine: d.cuisine || '', hours: null, paused: false, demo_seeded: true,
      window_offset: r.window_offset ?? d.window_offset, // Demo Grill closes on the hour, Demo Tacos at half past
      menu: events.normaliseMenu(d.menu, { stable: true }),
    });
    seeded.push(r.id);
  }
  if (seeded.length) {
    const batches = require('./batches');
    for (const id of seeded) {
      try { batches.openWindow(ev.id, id); } catch (e) { console.error('[demo seed] window', e.message); }
    }
    console.log(`[demo seed] Added sample menus to ${seeded.join(', ')} (set SEED_DEMO=0 to turn off).`);
  }
  return seeded;
}


function logoFromName(name) {
  const words = String(name || '').trim().split(/\s+/).filter(Boolean);
  if (!words.length) return '';
  if (words.length === 1) return words[0].slice(0, 2).toUpperCase();
  return words.map((w) => w[0]).join('').slice(0, 2).toUpperCase();
}

function isSampleName(name) {
  const n = (name || '').trim();
  return !n || /^Restaurant \d+$/.test(n) || Object.values(DEMO).some((d) => d.name === n);
}

function isSampleTagline(tagline) {
  return (tagline || '').trim() === 'Sample menu - rename me at /r';
}

function isSampleCuisine(cuisine) {
  const c = (cuisine || '').trim();
  return Boolean(c) && Object.values(DEMO).some((d) => d.cuisine === c);
}

function looksLikeDemo(r) {
  return isSampleName(r && r.name);
}

/** Sample item ids and original names for a starter slot (empty for non-demo restaurants). */
function sampleItems(restaurantId) {
  const d = DEMO[restaurantId];
  return d ? events.normaliseMenu(d.menu, { stable: true }) : [];
}

/**
 * Ids of items that are still the untouched stock samples (same id, name, price and description as the seed).
 * Nothing is ever removed automatically; the owner or admin removes them with an explicit button.
 */
function untouchedSampleIds(restaurant, menu) {
  const samples = sampleItems(restaurant && restaurant.id);
  if (!samples.length || !Array.isArray(menu)) return [];
  const orig = new Map(samples.map((m) => [m.id, m]));
  return menu
    .filter((m) => orig.has(m.id)
      && String(m.name || '').trim() === orig.get(m.id).name
      && Number(m.price) === orig.get(m.id).price
      && String(m.description || '').trim() === orig.get(m.id).description)
    .map((m) => m.id);
}

/** The menu without its untouched sample items (used only by the explicit "Remove sample items" action). */
function menuWithoutSamples(restaurant, menu) {
  const gone = new Set(untouchedSampleIds(restaurant, menu));
  return { menu: (menu || []).filter((m) => !gone.has(m.id)), removed: gone.size };
}

/** Every stock sample id, so an owner-typed item never gets one of them as its id. */
function stockIds() {
  return new Set(Object.values(DEMO).flatMap((d) => events.normaliseMenu(d.menu, { stable: true }).map((m) => m.id)));
}

/**
 * Side effects when the owner (or admin) saves a real name: replace the demo logo
 * letters, drop the stock "rename me" tagline, and clear the demo flag.
 */
function applyNameSideEffects(current, fields) {
  if (fields.name === undefined || fields.name === current.name) return fields;
  const demoLogo = (DEMO[current.id] || {}).logo_text;
  if (!current.logo_text || current.logo_text === demoLogo) fields.logo_text = logoFromName(fields.name);
  // The portal form used to send the stock tagline back along with the new name: never keep it for a real name.
  const realName = !isSampleName(fields.name);
  if ((fields.tagline === undefined && isSampleTagline(current.tagline)) || (realName && isSampleTagline(fields.tagline))) fields.tagline = '';
  if (realName && fields.cuisine === undefined && isSampleCuisine(current.cuisine)) fields.cuisine = '';
  // Keep the seeded flag while unedited sample items remain, so adding a real
  // item later can drop those leftovers. Clear it once none are left.
  const leftovers = leftoverSampleCount(current, current.menu);
  fields.demo_seeded = leftovers > 0;
  return fields;
}

function leftoverSampleCount(restaurant, menu) {
  const samples = sampleItems(restaurant && restaurant.id);
  if (!samples.length || !Array.isArray(menu)) return 0;
  const orig = new Map(samples.map((m) => [m.id, m.name]));
  return menu.filter((m) => orig.has(m.id) && String(m.name || '').trim() === orig.get(m.id)).length;
}

module.exports = { run, enabled, DEMO, logoFromName, isSampleName, isSampleTagline, isSampleCuisine, looksLikeDemo, sampleItems, untouchedSampleIds, menuWithoutSamples, stockIds, applyNameSideEffects };

