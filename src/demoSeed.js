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
    defaultName: 'Restaurant 1', window_offset: 0, name: 'Demo Grill', logo_text: 'DG', tagline: 'Sample menu - rename me at /r',
    menu: [
      { name: 'Smash Burger', price: 12, category: 'Mains' },
      { name: 'Chicken Sandwich', price: 11, category: 'Mains' },
      { name: 'Fries', price: 5, category: 'Sides' },
      { name: 'Lemonade', price: 4, category: 'Drinks' },
    ],
  },
  'restaurant-2': {
    defaultName: 'Restaurant 2', window_offset: 30, name: 'Demo Tacos', logo_text: 'DT', tagline: 'Sample menu - rename me at /r',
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
    events.updateRestaurant(ev.id, r.id, {
      name: d.name, logo_text: d.logo_text, tagline: d.tagline, hours: null, paused: false,
      window_offset: r.window_offset ?? d.window_offset, // Demo Grill closes on the hour, Demo Tacos at half past
      menu: events.normaliseMenu(d.menu),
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

module.exports = { run, enabled, DEMO };
