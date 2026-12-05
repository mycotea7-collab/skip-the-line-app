// window-align-test.js - fixed-clock check of staggered order windows (run by smoke-test.sh).
// Restaurant 1 windows close on the hour, restaurant 2 at half past; manual/seed windows snap
// to the next boundary; missed windows roll into that restaurant's next slot.
// Usage: node scripts/window-align-test.js <tmpdir>   (prints one line of results)
const dir = process.argv[2];
Object.assign(process.env, { DB_PATH: `${dir}/w.db`, EVENTS_DIR: `${dir}/events`, SEED_DEMO: '1', NOTIFY_DRY_RUN: '1' });
require('fs').mkdirSync(`${dir}/events`, { recursive: true });

// Fake clock: Date.now() and new Date() both read FAKE.
const RealDate = Date;
let FAKE = new RealDate(2026, 11, 5, 18, 50).getTime(); // Dec 5, 6:50 PM server time
global.Date = class extends RealDate {
  constructor(...a) { if (a.length) super(...a); else super(FAKE); }
  static now() { return FAKE; }
};
const at = (h, m) => new RealDate(2026, 11, 5, h, m).getTime();
const hm = (iso) => { const d = new RealDate(iso); return `${d.getHours()}:${String(d.getMinutes()).padStart(2, '0')}`; };
const win = (w) => w ? `${hm(w.opens_at)}-${hm(w.closes_at)}/${hm(w.pickup_at)}` : 'none';

const events = require('../src/events');
events.ensureStarterEvent();
const seeded = require('../src/demoSeed').run(); // opens both windows at 6:50
const batches = require('../src/batches');
const ev = events.getActiveEvent().id;
const out = [];
out.push('seed:' + seeded.length);
out.push('offsets:' + ['restaurant-1', 'restaurant-2'].map((id) => batches.windowOffset(events.getRestaurant(ev, id))).join('/'));
const s3 = events.addSlot(ev), s4 = events.addSlot(ev);
out.push('new slots share waves R3:' + batches.windowOffset(s3) + ' R4:' + batches.windowOffset(s4));
out.push('open@6:50 R1 ' + win(batches.getOpenBatch(ev, 'restaurant-1')) + ' R2 ' + win(batches.getOpenBatch(ev, 'restaurant-2')));
// 7:05: R1's window closed at 7:00 (cooking, pickup 7:30); a new order rolls into R1's next slot.
FAKE = at(19, 5);
out.push('7:05 R1 next ' + win(batches.targetWindow(ev, 'restaurant-1')) + ' R2 still ' + win(batches.targetWindow(ev, 'restaurant-2')));
out.push('R1 first batch ' + batches.getBatch(1).status);
// 9:10, nobody ordered for two hours: each joins its slot running now, still on its own boundary.
FAKE = at(21, 10);
out.push('9:10 R1 ' + win(batches.targetWindow(ev, 'restaurant-1')) + ' R2 ' + win(batches.targetWindow(ev, 'restaurant-2')));
// Created slots chain hourly on the boundary (missed-window rollover, cap overflow).
const made = batches.targetWindow(ev, 'restaurant-2', { create: true });
out.push('R2 created ' + win(made));
// Early "Close now" at 9:12: ordering stops, but cooking start + pickup stay on the schedule.
FAKE = at(21, 12);
const r1open = batches.openWindow(ev, 'restaurant-1'); // R1 opened by hand at 9:12 -> runs to 10:00
out.push('R1 opened 9:12 ' + win(r1open));
const c1 = batches.closeWindow(r1open.id), c2 = batches.closeWindow(made.id);
out.push(`early close R1 ${c1.status} ${win(c1)} R2 ${c2.status} ${win(c2)}`);
out.push('after early close R1 next ' + win(batches.targetWindow(ev, 'restaurant-1')) + ' ' + batches.targetWindow(ev, 'restaurant-1').status
  + ' R2 next ' + win(batches.targetWindow(ev, 'restaurant-2')) + ' ' + batches.targetWindow(ev, 'restaurant-2').status);
FAKE = at(22, 1); batches.tick(); // the pre-order slot opens right on the boundary
out.push('10:01 R1 ' + win(batches.targetWindow(ev, 'restaurant-1')) + ' ' + batches.targetWindow(ev, 'restaurant-1').status);
// Opening a window minutes before a boundary: it closes at that very boundary.
const r1 = events.getRestaurant(ev, 'restaurant-1'), r2 = events.getRestaurant(ev, 'restaurant-2');
out.push('tap 6:57 R1 ' + hm(new RealDate(batches.alignedClose(r1, at(18, 57)))) + ' R2 ' + hm(new RealDate(batches.alignedClose(r2, at(18, 57)))));
out.push('tap 7:00 R1 ' + hm(new RealDate(batches.alignedClose(r1, at(19, 0)))));
out.push('tap 7:28 R2 ' + hm(new RealDate(batches.alignedClose(r2, at(19, 28)))));
// Changing the setting: R1 switched to half past.
events.updateRestaurant(ev, 'restaurant-1', { window_offset: 30 });
out.push('R1 now :30 -> tap 6:50 closes ' + hm(new RealDate(batches.alignedClose(events.getRestaurant(ev, 'restaurant-1'), at(18, 50)))));
console.log(out.join(' | '));
process.exit(0);
