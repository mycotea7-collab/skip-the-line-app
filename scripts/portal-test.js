#!/usr/bin/env node
/* portal-test.js - phone-width browser test of the RESTAURANT PORTAL (t175 restyle):
 *   sign-in look, order cards in every state, big Ready/Undo, Start cooking all, new-order highlight,
 *   order cap bar, menu editing, hours + order limit, logo link, "Set location" (GPS and map tap) reaching the
 *   customer tracking map, and the driver/admin pages staying on their own look.
 *   Needs Playwright + Chrome; skips (exit 0) if they are not installed.
 *   Run: node scripts/portal-test.js   (starts its own throwaway server + database in /tmp) */
const { spawn } = require('child_process');
const fs = require('fs'), os = require('os'), path = require('path');
let chromium;
for (const p of ['playwright', '/workspace/review/node_modules/playwright']) { try { ({ chromium } = require(p)); break; } catch {} }
const exe = ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser'].find((f) => fs.existsSync(f));
if (!chromium || !exe) { console.log('SKIP  portal-test (Playwright / Chrome not installed)'); process.exit(0); }

const PORT = 4073, B = `http://localhost:${PORT}`;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'stl-portal-'));
fs.mkdirSync(path.join(tmp, 'events'));
fs.copyFileSync(path.join(__dirname, '../data/events/_template.json'), path.join(tmp, 'events/_template.json'));
const srv = spawn('node', ['server.js'], { cwd: path.join(__dirname, '..'), stdio: 'ignore', env: { ...process.env, PORT, SEED_DEMO: '1', DB_PATH: path.join(tmp, 't.db'), EVENTS_DIR: path.join(tmp, 'events'), ADMIN_PASSWORD: 'pw', NOTIFY_DRY_RUN: '1', ZONE_CHECK: 'off', BASE_URL: B, SQUARE_APPLICATION_ID: '', SQUARE_ACCESS_TOKEN: '', SQUARE_LOCATION_ID: '' } });
let pass = 0, fail = 0;
const check = (name, got, want) => { const ok = JSON.stringify(got) === JSON.stringify(want); ok ? pass++ : fail++; console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : `\n      got: ${JSON.stringify(got)}\n      want: ${JSON.stringify(want)}`}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const AUTH = 'Basic ' + Buffer.from('admin:pw').toString('base64');
const api = async (method, url, body, headers = {}) => { const r = await fetch(B + url, { method, headers: { 'Content-Type': 'application/json', ...headers }, body: body === undefined ? undefined : JSON.stringify(body) }); let j = null; try { j = await r.json(); } catch {} return { status: r.status, j }; };

(async () => {
  for (let i = 0; i < 60; i++) { try { if ((await fetch(B + '/api/config')).ok) break; } catch {} await sleep(150); }
  const br = await chromium.launch({ executablePath: exe, args: ['--no-sandbox'] });
  try {
    // ---- set up: a real-named restaurant (so no first-run wizard), a window, four cash orders
    const slots = (await api('GET', '/api/admin/events/this-weekend/slots', undefined, { Authorization: AUTH })).j;
    const tok = new URL(slots[0].dashboard_url).searchParams.get('token');
    const T = { 'X-Restaurant-Token': tok };
    await api('PUT', '/api/admin/events/this-weekend/slots/restaurant-1', { name: 'Smash Shack', fulfillment: 'partner' }, { Authorization: AUTH });
    await api('PUT', '/api/restaurant/restaurant-1/profile', { hourly_cap: 4 }, T);
    await api('POST', '/api/restaurant/restaurant-1/window/open', undefined, T);
    const ev = JSON.parse(fs.readFileSync(path.join(tmp, 'events/this-weekend.json'), 'utf8'));
    ev.location = { lat: 40.0011, lng: -74.9972, radius_km: 3 };
    fs.writeFileSync(path.join(tmp, 'events/this-weekend.json'), JSON.stringify(ev, null, 1));
    const mk = async (name, items, notes) => (await api('POST', '/api/orders', { restaurant_id: 'restaurant-1', items, customer: { name, phone: '(555) 010-' + String(2000 + Math.floor(Math.random() * 7000)) }, delivery: { campsite: 'B-12', location_note: 'tent' }, location: { lat: 40.0011, lng: -74.9972, accuracy_m: 8, source: 'gps' }, tip_cents: 0, payment_method: 'pay_on_delivery', notes: notes || '' })).j;
    const o1 = await mk('Dana R.', [{ id: 'smash-burger', qty: 2 }, { id: 'fries', qty: 1 }]);
    const o2 = await mk('Marcus T.', [{ id: 'chicken-sandwich', qty: 1, note: 'no onions' }], 'Peanut allergy');
    const o3 = await mk('Priya N.', [{ id: 'fries', qty: 2 }]);
    const o4 = await mk('Eli W.', [{ id: 'lemonade', qty: 1 }]);
    const Database = require('better-sqlite3');
    const db = new Database(path.join(tmp, 't.db'));
    const utc = (m) => new Date(Date.now() - m * 60000).toISOString().replace('T', ' ').slice(0, 19);
    db.prepare('UPDATE orders SET created_at = ? WHERE id IN (?, ?)').run(utc(12), o3.order_id, o4.order_id); // these two are "in queue", not "new"

    const ctx = await br.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, geolocation: { latitude: 40.0030, longitude: -74.9990 }, permissions: ['geolocation'] });
    const p = await ctx.newPage();
    const errs = []; p.on('pageerror', (e) => errs.push(e.message));

    // ---- sign-in page
    await p.goto(B + '/r'); await p.waitForSelector('#chips .chip');
    const login = await p.evaluate(() => ({ bg: getComputedStyle(document.body).backgroundColor, portal: document.body.classList.contains('portal'), word: getComputedStyle(document.querySelector('.pbrand')).fontFamily.includes('Kaushan'), btn: getComputedStyle(document.querySelector('form button.block')).backgroundColor, chips: document.querySelectorAll('#chips .chip').length, over: document.documentElement.scrollWidth > innerWidth }));
    check('sign-in: charcoal page, script wordmark, red Sign in button, a chip per restaurant, no sideways scroll', [login.bg, login.portal, login.word, login.btn, login.chips, login.over], ['rgb(18, 18, 18)', true, true, 'rgb(227, 38, 47)', 2, false]);

    // ---- orders queue
    await p.goto(`${B}/restaurant.html?r=restaurant-1&token=${tok}`); await p.waitForSelector('.oc'); await sleep(400);
    const q = await p.evaluate(() => {
      const tab = document.querySelector('.tabbar'); const tr = tab.getBoundingClientRect();
      const first = document.querySelector('.oc'); const bump = document.querySelector('.oc [data-bump]');
      return {
        bg: getComputedStyle(document.body).backgroundColor, font: getComputedStyle(document.body).fontFamily.split(',')[0],
        tabs: [...tab.querySelectorAll('button:not([hidden])')].map((b) => b.id.replace('tab-', '')), tabFixed: getComputedStyle(tab).position === 'fixed', tabAtBottom: Math.round(tr.bottom) === innerHeight,
        cards: document.querySelectorAll('.oc').length, news: document.querySelectorAll('.oc.st-new').length, queued: document.querySelectorAll('.oc.st-queue').length,
        newBar: !document.getElementById('new-bar').hidden && document.getElementById('new-bar').textContent,
        firstIsNew: first.classList.contains('st-new'), newBorder: getComputedStyle(first).borderTopColor,
        bumpH: Math.round(bump.getBoundingClientRect().height), bumpBg: getComputedStyle(bump).backgroundColor,
        parts: ['.oc-num', '.oc-who', '.oc-items', '.oc-times', '.oc-state', '.kds-timer'].map((s) => Boolean(first.querySelector(s))),
        times: first.querySelector('.oc-times').innerText.replace(/\s+/g, ' ').trim(), cap: document.querySelector('.cap-top').innerText.replace(/\s+/g, ' '),
        over: document.documentElement.scrollWidth > innerWidth, hasPaper: document.querySelectorAll('.paper').length,
      };
    });
    check('portal page: charcoal, Inter, no sideways scroll', [q.bg, q.font, q.over], ['rgb(18, 18, 18)', 'Inter', false]);
    check('bottom tab bar: Orders, Prep, Pickup, Menu, Settings, fixed at the bottom', [q.tabs, q.tabFixed, q.tabAtBottom], [['orders', 'prep', 'pickup', 'menu', 'settings'], true, true]);
    check('queue: 4 order cards, 2 New (red, first, with the New bar) and 2 In queue', [q.cards, q.news, q.queued, q.newBar, q.firstIsNew, q.newBorder], [4, 2, 2, '2 new orders', true, 'rgb(227, 38, 47)']);
    check('order card shows number, name, items, state, timer, window + time left, pickup', [q.parts, /WINDOW|Window/i.test(q.times), /closes in \d+ min/.test(q.times), /PICKUP|Pickup/i.test(q.times), /min left/.test(q.times)], [[true, true, true, true, true, true], true, true, true, true]);
    check('big red Mark ready button (at least 56px tall) on each card', [q.bumpH >= 56, q.bumpBg], [true, 'rgb(227, 38, 47)']);
    check('order cap bar: 4 of 4 shown as full', q.cap, '4 of 4 orders Window full');
    const noteCard = await p.evaluate(() => [...document.querySelectorAll('.oc')].find((c) => /Marcus/.test(c.innerText)).querySelectorAll('.kds-mod').length);
    check('special requests are highlighted on the card', noteCard, 2);

    // tap Mark ready -> Ready, Undo -> back
    await p.click(`.oc[data-oid="${o3.order_id}"] [data-bump]`); await p.waitForSelector(`.oc[data-oid="${o3.order_id}"].st-ready`);
    const flag = db.prepare('SELECT ready_for_pickup AS r FROM orders WHERE id = ?').get(o3.order_id).r;
    check('Mark ready: card turns Ready (green), order saved as ready for pickup, button becomes Undo', [flag, await p.locator(`.oc[data-oid="${o3.order_id}"] [data-recall]`).count()], [1, 1]);
    await p.click(`.oc[data-oid="${o3.order_id}"] [data-recall]`); await p.waitForSelector(`.oc[data-oid="${o3.order_id}"].st-queue`);
    check('Undo ready puts it back in the queue', db.prepare('SELECT ready_for_pickup AS r FROM orders WHERE id = ?').get(o3.order_id).r, 0);
    // tapping a New card clears its highlight
    await p.click(`.oc[data-oid="${o1.order_id}"] .oc-who`); await sleep(200);
    check('tapping a New card clears the New highlight', await p.locator('.oc.st-new').count(), 1);
    // Start cooking all
    p.once('dialog', (d) => d.accept());
    await p.click('[data-close]'); await sleep(1200); await p.waitForSelector('.oc.st-cooking');
    check('Start cooking all: every card is Cooking, batch button becomes "Batch ready for pickup"', [await p.locator('.oc.st-cooking').count(), await p.locator('[data-ready]').count()], [4, 1]);
    await p.click(`.oc[data-oid="${o2.order_id}"] [data-bump]`); await p.waitForSelector(`.oc[data-oid="${o2.order_id}"].st-ready`);
    await p.click('[data-ready]'); await sleep(1200);
    check('Batch ready for pickup: all cards Ready', await p.locator('.oc.st-ready').count(), 4);
    db.prepare("UPDATE orders SET status = 'out_for_delivery', picked_up_at = datetime('now') WHERE id = ?").run(o4.order_id);
    await p.reload(); await p.waitForSelector('.oc'); await sleep(400);
    check('a driver pickup shows Picked up (dimmed, no button)', await p.evaluate((id) => { const c = document.querySelector(`.oc[data-oid="${id}"]`); return [c.classList.contains('st-done'), Boolean(c.querySelector('[data-bump],[data-recall]'))]; }, o4.order_id), [true, false]);

    // ---- prep / pickup / totals still work
    await p.click('#tab-prep'); await sleep(200);
    check('Prep list shows the totals per item and the pause switch', await p.evaluate(() => [document.querySelectorAll('#k-prep .prep-row').length >= 3, Boolean(document.querySelector('#k-prep [data-pause]'))]), [true, true]);
    await p.click('#tab-pickup'); await sleep(200);
    check('Pickup tab lists the orders', await p.evaluate(() => /#\d+/.test(document.getElementById('k-pickup').innerText)), true);
    await p.click('#tab-orders'); await p.click('[data-view="totals"]'); await sleep(200);
    check('Totals view lists item counts', await p.locator('.big-totals div').count() >= 3, true);

    // ---- menu editing
    await p.click('#tab-menu'); await sleep(300);
    const m0 = await p.evaluate(() => document.querySelectorAll('#menu .mrow').length);
    await p.fill('#add input[name="name"]', 'Onion Rings'); await p.fill('#add input[name="price"]', '6.50'); await p.click('#add button[type="submit"]'); await sleep(800);
    const m1 = await p.evaluate(() => document.querySelectorAll('#menu .mrow').length);
    // (adding the first real item replaces the demo sample items, as it always has)
    check('menu: add an item', [m1 >= 1 && m1 <= m0 + 1, (await api('GET', '/api/restaurant/restaurant-1/dashboard', undefined, T)).j.restaurant.menu.some((i) => i.name === 'Onion Rings' && i.price === 6.5)], [true, true]);
    await p.click('#menu .mrow:last-child .stockbtn'); await sleep(700);
    check('menu: Sold out toggle saves', (await api('GET', '/api/restaurant/restaurant-1/dashboard', undefined, T)).j.restaurant.menu.find((i) => i.name === 'Onion Rings').available, false);
    const layout = await p.evaluate(() => { const r = document.querySelector('#menu .mrow').getBoundingClientRect(); return { w: Math.round(r.width), over: document.documentElement.scrollWidth > innerWidth }; });
    check('menu rows fit the phone width', [layout.w > 300, layout.over], [true, false]);

    // ---- settings: name, hours, order limit, logo link
    await p.click('#tab-settings'); await sleep(600);
    await p.fill('#p-tagline', 'Smash burgers, fast'); await p.locator('#p-tagline').blur(); await sleep(600);
    await p.selectOption('#h-open', '09:00'); await p.selectOption('#h-close', '23:00'); await sleep(700);
    await p.click('#cap-plus'); await sleep(1000);
    await p.fill('#logo-url', 'https://example.com/logo.png'); await p.click('#logo-url-save'); await sleep(700);
    const prof = (await api('GET', '/api/restaurant/restaurant-1/dashboard', undefined, T)).j.restaurant;
    check('settings: tagline, hours, order limit and logo link all save', [prof.tagline, JSON.stringify(prof.hours), prof.hourly_cap, prof.image], ['Smash burgers, fast', '{"opens":"09:00","closes":"23:00"}', 5, 'https://example.com/logo.png']);
    await p.click('#logo-remove', { timeout: 2000 }).catch(() => {});

    // ---- Set location: GPS button, then a tap on the map, then remove
    await p.locator('#loc-card').scrollIntoViewIfNeeded(); await p.waitForSelector('#loc-map .leaflet-tile', { timeout: 20000 }).catch(() => {}); await sleep(500);
    check('location card starts as Not set, Save disabled', await p.evaluate(() => [document.getElementById('loc-status').textContent.startsWith('Not set'), document.getElementById('loc-save').disabled]), [true, true]);
    await p.click('#loc-gps'); await sleep(1500);
    let pr = (await api('GET', '/api/restaurant/restaurant-1/dashboard', undefined, T)).j.restaurant;
    check('Use my current location saves lat/lng', [pr.lat, pr.lng], [40.003, -74.999]);
    const track = (await api('GET', `/api/track/${o1.token}`)).j;
    check('the pin shows on the customer tracking map data (restaurant_pin)', track.restaurant_pin, { lat: 40.003, lng: -74.999 });
    const mb = await p.locator('#loc-map').boundingBox();
    await p.touchscreen.tap(mb.x + mb.width * 0.7, mb.y + mb.height * 0.3); await sleep(500);
    check('tapping the map moves the pin to a draft and enables Save location', await p.evaluate(() => [document.getElementById('loc-status').className, document.getElementById('loc-save').disabled]), ['loc-status draft', false]);
    await p.click('#loc-save'); await sleep(1200);
    pr = (await api('GET', '/api/restaurant/restaurant-1/dashboard', undefined, T)).j.restaurant;
    check('Save location stores the tapped spot (moved from the GPS one)', [pr.lat !== 40.003 && Number.isFinite(pr.lat), pr.lng !== -74.999 && Number.isFinite(pr.lng)], [true, true]);
    const slot = (await api('GET', '/api/admin/events/this-weekend/slots', undefined, { Authorization: AUTH })).j.find((s) => s.id === 'restaurant-1');
    check('Admin sees the same pin (lat, lng, has_pin)', [slot.lat === pr.lat, slot.lng === pr.lng, slot.has_pin], [true, true, true]);
    p.once('dialog', (d) => d.accept());
    await p.click('#loc-clear'); await sleep(1000);
    check('Remove pin clears it from the tracking map', [(await api('GET', `/api/track/${o1.token}`)).j.restaurant_pin, await p.evaluate(() => document.getElementById('loc-status').textContent.startsWith('Not set'))], [null, true]);

    // ---- sign out + the other pages keep their own look
    check('no script errors on the portal pages', errs, []);
    const other = {};
    for (const [name, u] of [['driver', '/d'], ['admin', '/admin/login']]) {
      const pg = await ctx.newPage(); await pg.goto(B + u); await sleep(400);
      other[name] = await pg.evaluate(() => [document.body.classList.contains('portal'), [...document.styleSheets].some((s) => /portal\.css/.test(s.href || ''))]);
      await pg.close();
    }
    check('driver and admin sign-in pages do not load or use the portal look', other, { driver: [false, false], admin: [false, false] });
    db.close();
  } catch (e) { fail++; console.log('FAIL  portal test error: ' + (e.stack || e)); }
  await br.close(); srv.kill(); fs.rmSync(tmp, { recursive: true, force: true });
  console.log(`----\n${pass} passed, ${fail} failed`); process.exit(fail ? 1 : 0);
})();
