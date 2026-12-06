#!/usr/bin/env node
/* customer-flow-test.js - phone-width browser test of the customer flow (t170):
 *   one restaurant at a time on the home page, confirm-to-clear when switching, closed-card behaviour,
 *   and the default 20% tip at checkout. Needs Playwright + Chrome; skips (exit 0) if they are not installed.
 *   Run: node scripts/customer-flow-test.js   (starts its own throwaway server + database in /tmp) */
const { spawn } = require('child_process');
const fs = require('fs'), os = require('os'), path = require('path');
let chromium;
for (const p of ['playwright', '/workspace/review/node_modules/playwright']) { try { ({ chromium } = require(p)); break; } catch {} }
const exe = ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser'].find((f) => fs.existsSync(f));
if (!chromium || !exe) { console.log('SKIP  customer-flow-test (Playwright / Chrome not installed)'); process.exit(0); }

const PORT = 4072, B = `http://localhost:${PORT}`;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'stl-flow-'));
fs.mkdirSync(path.join(tmp, 'events'));
fs.copyFileSync(path.join(__dirname, '../data/events/_template.json'), path.join(tmp, 'events/_template.json'));
const srv = spawn('node', ['server.js'], { cwd: path.join(__dirname, '..'), stdio: 'ignore', env: { ...process.env, PORT, SEED_DEMO: '1', DB_PATH: path.join(tmp, 't.db'), EVENTS_DIR: path.join(tmp, 'events'), ADMIN_PASSWORD: 'pw', NOTIFY_DRY_RUN: '1', ZONE_CHECK: 'off', BASE_URL: B, SQUARE_APPLICATION_ID: '', SQUARE_ACCESS_TOKEN: '', SQUARE_LOCATION_ID: '' } });
let pass = 0, fail = 0;
const check = (name, got, want) => { const ok = JSON.stringify(got) === JSON.stringify(want); ok ? pass++ : fail++; console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : `\n      got: ${JSON.stringify(got)}\n      want: ${JSON.stringify(want)}`}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  for (let i = 0; i < 60; i++) { try { if ((await fetch(B + '/api/config')).ok) break; } catch {} await sleep(150); }
  const br = await chromium.launch({ executablePath: exe, args: ['--no-sandbox'] });
  try {
    const ctx = await br.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
    const p = await ctx.newPage();
    const st = () => p.evaluate(() => ({ vends: document.querySelectorAll('.vend').length, open: document.querySelectorAll('.vend.open').length,
      back: !document.getElementById('allback').hidden, hero: !document.getElementById('hero').hidden, bar: !document.getElementById('cart-bar').hidden }));
    await p.goto(B + '/'); await p.waitForSelector('.vend');
    let s = await st();
    check('home lists both restaurants, no All-restaurants button, dark by default', [s.vends, s.back, await p.evaluate(() => getComputedStyle(document.body).backgroundColor)], [2, false, 'rgb(18, 18, 18)']);
    const fold = await p.evaluate(() => {
      const tiles = [...document.querySelectorAll('.vend')];
      const bar = document.querySelector('.tabbar');
      const top = bar ? bar.getBoundingClientRect().top : innerHeight;
      return {
        n: tiles.length,
        names: tiles.map((t) => t.querySelector('.name') && t.querySelector('.name').textContent),
        vis: tiles.map((t) => { const r = t.getBoundingClientRect(); return { top: Math.round(r.top), bottom: Math.round(r.bottom), on: r.top >= 0 && r.bottom <= top + 1 }; }),
        barTop: Math.round(top),
      };
    });
    check('home first screen (390x844) shows both restaurants without scrolling', [fold.n, fold.vis.every((v) => v.on), fold.names], [2, true, ['Demo Grill', 'Demo Tacos']]);

    await p.click('.vend[data-r="restaurant-1"] .store'); await p.waitForSelector('.vitem');
    s = await st();
    check('opening one restaurant removes the others (1 row, back button, hero hidden)', [s.vends, s.open, s.back, s.hero], [1, 1, true, false]);
    await p.locator('.vitem button.add').first().click();
    s = await st();
    check('adding an item shows the cart bar', s.bar, true);
    await p.click('#allback-btn');
    s = await st();
    check('All restaurants brings the full list back; cart bar stays because the cart has items', [s.vends, s.open, s.back, s.hero, s.bar], [2, 0, false, true, true]);
    await p.click('.vend[data-r="restaurant-2"] .store'); await p.waitForSelector('.stl-modal');
    check('trying a second restaurant with a full cart asks to clear it', await p.locator('.stl-modal h2').innerText(), 'Switch to Demo Tacos?');
    await p.click('.stl-no'); await sleep(200);
    s = await st();
    check('"Keep my cart" changes nothing', [s.vends, s.open, s.bar, await p.evaluate(() => localStorage.getItem('cart-restaurant-1') !== null)], [2, 0, true, true]);
    await p.click('.vend[data-r="restaurant-2"] .store'); await p.waitForSelector('.stl-modal'); await p.click('.stl-yes');
    await p.waitForSelector('.vend.open[data-r="restaurant-2"] .vitem'); s = await st();
    check('"Clear cart and switch" opens only the new restaurant and empties the old cart', [s.vends, s.open, s.bar, await p.evaluate(() => { const c = JSON.parse(localStorage.getItem('cart-restaurant-1') || '{"lines":[]}'); return (c.lines || []).length; })], [1, 1, false, 0]);
    await p.click('#allback-btn');
    s = await st();
    check('closing a restaurant with an empty cart: full list, no cart bar', [s.vends, s.open, s.bar], [2, 0, false]);

    // closed restaurant that still holds items: the bar stays, says so, has no checkout link
    await p.click('.vend[data-r="restaurant-1"] .store'); await p.waitForSelector('.vitem'); await p.locator('.vitem button.add').first().click();
    await p.route('**/api/restaurants', async (route) => { const r = await route.fetch(); const j = await r.json(); j.restaurants.find((x) => x.id === 'restaurant-1').open = false; await route.fulfill({ response: r, json: j }); });
    await p.click('#allback-btn'); await p.evaluate(() => document.dispatchEvent(new Event('visibilitychange'))); await sleep(800);
    const closed = await p.evaluate(() => ({ off: document.getElementById('cart-bar').classList.contains('off'), txt: document.getElementById('cart-name').textContent, href: document.getElementById('checkout').getAttribute('href') }));
    check('closed restaurant + items in cart: bar stays, labelled "cart saved", no checkout link', [closed.off, /is closed\. Your cart is saved/.test(closed.txt), closed.href], [true, true, null]);
    await p.unroute('**/api/restaurants');
    await p.evaluate(() => document.getElementById('cart-clear').click()); await p.locator('.stl-yes').waitFor({ state: 'visible' }); await p.locator('.stl-yes').click(); await sleep(200);
    s = await st();
    check('Clear on the cart bar empties it and hides the bar', s.bar, false);

    // another tab / back button changes the cart: the bar follows
    await p.click('.vend[data-r="restaurant-1"] .store'); await p.waitForSelector('.vitem'); await p.locator('.vitem button.add').first().click();
    await p.evaluate(() => { localStorage.removeItem('cart-restaurant-1'); window.dispatchEvent(new Event('storage')); }); await sleep(200);
    s = await st();
    check('cart emptied elsewhere (storage event): the bar disappears', s.bar, false);

    // menu page: adding from a second restaurant while another cart has items asks first
    await p.evaluate(() => localStorage.setItem('cart-restaurant-1', JSON.stringify({ eventId: 'this-weekend', lines: [{ id: 'smash-burger', qty: 1, note: '' }] })));
    await p.goto(B + '/menu.html?r=restaurant-2'); await p.waitForSelector('.item[data-item]');
    await p.click('.item[data-item]'); await p.waitForTimeout(300); await p.click('#s-add');
    await p.waitForSelector('.stl-modal');
    check('menu page: adding from another restaurant asks to clear the first cart', await p.locator('.stl-modal p').innerText(), /One order can come from one restaurant\. Your cart from Demo Grill \(1 item\) will be cleared\./.test(await p.locator('.stl-modal p').innerText()) ? await p.locator('.stl-modal p').innerText() : 'no');
    await p.click('.stl-yes'); await sleep(300);
    check('menu page: after confirming, only the new restaurant has a cart', await p.evaluate(() => [localStorage.getItem('cart-restaurant-1') && JSON.parse(localStorage.getItem('cart-restaurant-1')).lines.length, JSON.parse(localStorage.getItem('cart-restaurant-2')).lines.length]), [null, 1]);

    // checkout: tip starts on the middle chip (20%), total includes it; No tip / Custom still there
    await p.goto(B + '/checkout.html?r=restaurant-2'); await p.waitForSelector('.tip-btn.on'); await sleep(600);
    const tip = await p.evaluate(() => ({ on: [...document.querySelectorAll('.tip-btn.on')].map((b) => b.querySelector('b').textContent), all: [...document.querySelectorAll('.tip-btn')].map((b) => b.querySelector('b').textContent), tipRow: document.getElementById('t-tip').textContent, sub: document.getElementById('t-sub').textContent }));
    const subC = Math.round(parseFloat(tip.sub.replace('$', '')) * 100);
    check('checkout default tip is the 20% chip (not No tip), No tip + Custom still offered', [tip.on, tip.all], [['20%'], ['No tip', '10%', '20%', '30%', 'Custom']]);
    check('default tip is applied to the quote (20% of food)', tip.tipRow, '$' + (Math.round(subC * 0.2) / 100).toFixed(2));
    await p.click('.tip-btn[data-tip="0"]'); await sleep(500);
    check('No tip still works', await p.evaluate(() => document.getElementById('t-tip').textContent), 'No tip');

    // =====================================================================
    // t172: logo tiles, readability, location explainer + fallback, order confirmation, tracking map
    // =====================================================================
    const evFile = path.join(tmp, 'events/this-weekend.json');
    const ev = JSON.parse(fs.readFileSync(evFile, 'utf8'));
    const PNG1 = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
    ev.location = { lat: 40.0011, lng: -74.9972, radius_km: 3 };
    ev.restaurants[0].image = PNG1; ev.restaurants[0].lat = 40.003; ev.restaurants[0].lng = -74.999;
    fs.writeFileSync(evFile, JSON.stringify(ev, null, 1));
    const lum = (r, g, b) => { const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); }; return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b); };
    const ratio = (a, b) => (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);

    const denied = await br.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
    const d = await denied.newPage();
    await d.goto(B + '/'); await d.waitForSelector('.vend .badge');
    const tiles = await d.evaluate(() => [...document.querySelectorAll('.vend')].map((v) => ({
      id: v.dataset.r, badge: v.querySelector('.badge').className, hasImg: !!v.querySelector('.badge img'), mono: v.querySelector('.badge.mono') ? v.querySelector('.badge').textContent : '',
      stockPhoto: [...v.querySelectorAll('.store img')].some((i) => /\/img\/stock\//.test(i.src)),
      meta: (() => { const m = v.querySelector('.meta .st'); const c = getComputedStyle(m); return { ellipsis: c.textOverflow === 'ellipsis' || getComputedStyle(v.querySelector('.meta')).textOverflow === 'ellipsis', cut: m.scrollWidth > m.clientWidth + 1, text: m.textContent }; })() })));
    check('tile 1 shows the restaurant logo (image badge)', [tiles[0].badge.includes('img'), tiles[0].hasImg], [true, true]);
    check('tile 2 (no logo) shows an initials badge, not a stock food photo', [tiles[1].mono, tiles[0].stockPhoto || tiles[1].stockPhoto], ['DT', false]);
    check('tile ready time is whole: "ready ~" present, no ellipsis, not clipped', tiles.map((t) => [/ready ~/.test(t.meta.text), t.meta.ellipsis, t.meta.cut]), [[true, false, false], [true, false, false]]);

    // a logo link that can't load falls back to initials (no broken image)
    ev.restaurants[1].image = 'https://localhost:1/nope.png'; fs.writeFileSync(evFile, JSON.stringify(ev, null, 1));
    await d.reload(); await d.waitForSelector('.vend .badge'); await sleep(800);
    check('a dead logo link falls back to the initials badge', await d.evaluate(() => { const b = document.querySelector('.vend[data-r="restaurant-2"] .badge'); return [b.classList.contains('mono'), b.textContent, !!b.querySelector('img')]; }), [true, 'DT', false]);
    delete ev.restaurants[1].image; fs.writeFileSync(evFile, JSON.stringify(ev, null, 1));

    // readability: text vs. its background (AA 4.5:1), hero text vs. the photo + scrim
    await d.reload(); await d.waitForSelector('.vend .badge');
    const contrast = await d.evaluate(() => {
      const parse = (c) => c.match(/[\d.]+/g).map(Number);
      const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); };
      const L = ([r, g, b]) => 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
      const bgOf = (el) => { for (let e = el; e; e = e.parentElement) { const c = parse(getComputedStyle(e).backgroundColor); if (c.length < 4 || c[3] >= 0.99) return c.slice(0, 3); } return [18, 18, 18]; };
      const sel = ['.where h2', '.where-lead', '.where-why', '.info-strip b', '#eta-text', 'h2.sec', '.store .name', '.store .meta .cu', '.store .meta .st', '.vend .badge.mono'];
      return sel.map((q) => { const el = document.querySelector(q); if (!el) return [q, 0]; const fg = parse(getComputedStyle(el).color), bg = bgOf(el); const a = L(fg), b = L(bg); return [q, +((Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05)).toFixed(2)]; });
    });
    check('home text meets WCAG AA (4.5:1) on its own background', contrast.filter(([, r]) => r < 4.5), []);
    await d.evaluate(() => { document.querySelector('.hero-mark').style.visibility = 'hidden'; });
    const hb = await d.evaluate(() => { const r = document.querySelector('.hero-mark').getBoundingClientRect(); return { x: Math.round(r.x), y: Math.round(r.y + scrollY), width: Math.round(r.width), height: Math.round(r.height) }; });
    const shot = (await d.screenshot({ clip: hb, fullPage: true })).toString('base64');
    const heroMax = await d.evaluate(async (b64) => { const img = await createImageBitmap(await (await fetch('data:image/png;base64,' + b64)).blob()); const c = document.createElement('canvas'); c.width = img.width; c.height = img.height; const x = c.getContext('2d'); x.drawImage(img, 0, 0); const px = x.getImageData(0, 0, c.width, c.height).data; let m = 0; for (let i = 0; i < px.length; i += 4) { const v = [px[i], px[i + 1], px[i + 2]].map((q) => { q /= 255; return q <= 0.03928 ? q / 12.92 : Math.pow((q + 0.055) / 1.055, 2.4); }); m = Math.max(m, 0.2126 * v[0] + 0.7152 * v[1] + 0.0722 * v[2]); } return m; }, shot);
    check('hero: white text on the darkest-scrimmed photo, even against its brightest pixel, is at least 4.5:1', ratio(1, heroMax) >= 4.5, true);

    // location explainer on the home page (denied: say why + how to order anyway)
    const where = await d.evaluate(() => document.getElementById('where').innerText);
    check('home explains: we deliver to wherever you are + why + only while active', [/wherever you are/i.test(where), /Share my location/.test(where), /driver can find you/i.test(where), /stops updating once your order is delivered/i.test(where)], [true, true, true, true]);
    await d.click('#loc-btn'); await sleep(700);
    const wd = await d.evaluate(() => document.getElementById('where').innerText);
    check('home: location denied shows why and the fallback (drop a pin + landmark), button becomes Try again', [/turned off/i.test(wd), /You can still order/.test(wd), /landmark/i.test(wd), /Try again/.test(wd)], [true, true, true, true]);

    // checkout location step, denied: explainer, fallback box, and a friendly stop if no pin
    await d.evaluate(() => localStorage.setItem('cart-restaurant-1', JSON.stringify({ eventId: 'this-weekend', lines: [{ id: 'smash-burger', qty: 1, note: '' }] })));
    await d.goto(B + '/checkout.html?r=restaurant-1'); await d.waitForSelector('#gps'); await sleep(900);
    const co = await d.evaluate(() => document.getElementById('loc-sec').innerText);
    check('checkout location step explains it in plain words', [/wherever you are/i.test(co), /driver can find you/i.test(co), /stops updating once your order is delivered/i.test(co)], [true, true, true]);
    const order = await d.evaluate(() => {
      const name = document.getElementById('name').getBoundingClientRect();
      const phone = document.getElementById('phone').getBoundingClientRect();
      const map = document.getElementById('map').getBoundingClientRect();
      return { nameBeforeMap: name.top < map.top, phoneBeforeMap: phone.top < map.top, nameBeforePhone: name.top <= phone.top };
    });
    check('checkout puts name and phone above the map', order, { nameBeforeMap: true, phoneBeforeMap: true, nameBeforePhone: true });
    await d.click('#gps'); await sleep(700);
    check('checkout: denied location shows the fallback (tap the map + landmark)', await d.evaluate(() => [!document.getElementById('loc-fallback').hidden, /turned off/i.test(document.getElementById('gps-status').innerText), /landmark/i.test(document.getElementById('loc-fallback').innerText)]), [true, true, true]);
    await d.fill('#name', 'Sam Camper'); await d.fill('#phone', '5551234567'); await d.click('#place'); await sleep(400);
    check('checkout: placing with no pin asks to tap the map (not a crash)', await d.evaluate(() => /tap the map/i.test(document.getElementById('loc-err').textContent)), true);
    await denied.close();

    // granted: home saves the location with a friendly line; checkout order -> confirmation with Track button -> tracking page
    const ok = await br.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, geolocation: { latitude: 40.0011, longitude: -74.9972 }, permissions: ['geolocation'] });
    const g = await ok.newPage();
    await g.goto(B + '/'); await g.waitForSelector('#loc-btn'); await g.click('#loc-btn'); await g.waitForSelector('.where-status.ok');
    check('home: sharing shows a saved confirmation and keeps the location for checkout', await g.evaluate(() => [/Location saved/.test(document.getElementById('where').innerText), !!sessionStorage.getItem('stl-delivery-loc')]), [true, true]);
    await g.evaluate(() => localStorage.setItem('cart-restaurant-1', JSON.stringify({ eventId: 'this-weekend', lines: [{ id: 'smash-burger', qty: 1, note: '' }] })));
    await g.goto(B + '/checkout.html?r=restaurant-1'); await g.waitForSelector('#gps-status .ok-text'); await sleep(500);
    await g.fill('#name', 'Sam Camper'); await g.fill('#phone', '5551234567'); await g.fill('#campsite', 'B-42'); await g.fill('#location_note', 'Blue tent');
    await g.click('#place'); await g.waitForSelector('#done:not([hidden])');
    const done = await g.evaluate(() => ({ href: document.getElementById('track-btn').getAttribute('href'), text: document.getElementById('track-btn').innerText.trim(), link: document.getElementById('track-link').value, code: document.getElementById('done-code-n').textContent, formHidden: [...document.querySelectorAll('main > section.blk')].every((e) => e.offsetParent === null) }));
    check('after placing: a clear "Track your order" button linking to /t/<32-hex token>', [done.text, /^\/t\/[a-f0-9]{32}$/.test(done.href)], ['Track your order', true]);
    check('confirmation shows the full copyable link, the delivery code, and hides the checkout form', [done.link === B + done.href, /^\d{4}$/.test(done.code), done.formHidden], [true, true, true]);
    await g.click('#track-btn'); await g.waitForSelector('.track-step'); await sleep(2500);
    const tr = await g.evaluate(() => ({ url: location.pathname, steps: [...document.querySelectorAll('.track-step')].map((e) => e.textContent.trim()), now: document.querySelector('.track-step.now') && document.querySelector('.track-step.now').textContent.trim(), map: !document.getElementById('map-wrap').hidden, pins: document.querySelectorAll('.leaflet-marker-icon').length, legend: [...document.querySelectorAll('#legend li')].map((e) => e.textContent), notes: document.getElementById('map-notes').innerText, title: document.getElementById('restaurant').textContent }));
    check('tracking page lives at /t/<token> and shows the 4 steps with Ordered current', [/^\/t\/[a-f0-9]{32}$/.test(tr.url), tr.steps, tr.now], [true, ['Ordered', 'Being made', 'Picked up and on the way', 'Delivered'], 'Ordered']);
    check('tracking map is visible before pickup with your pin + the restaurant pin, and says the driver dot comes later', [tr.map, tr.pins, tr.legend, /live dot appears once they pick up/.test(tr.notes)], [true, 2, ['You', 'Restaurant'], true]);
    await g.reload(); await g.waitForSelector('.track-step');
    check('reopening the link needs no login (reload works)', await g.evaluate(() => /Order #\d+/.test(document.getElementById('title').textContent)), true);
    // move it out for delivery with a driver who is sharing GPS; the page picks it up on its own (auto-refresh)
    const Database = require('better-sqlite3');
    const db = new Database(path.join(tmp, 't.db'));
    const tok = tr.url.split('/t/')[1];
    const oid = db.prepare('SELECT id FROM orders WHERE public_token = ?').get(tok).id;
    const now = new Date().toISOString();
    const drv = db.prepare("INSERT INTO drivers (name, phone, is_available, lat, lng, location_at, token, code) VALUES ('Jordan','5550001111',1,40.002,-74.998,?,'tok-flow','FLOW01')").run(now).lastInsertRowid;
    db.prepare("UPDATE orders SET status='out_for_delivery', driver_id=?, picked_up_at=?, on_the_way_at=? WHERE id=?").run(drv, now, now, oid);
    // Make sure the server can see the write (same SQLite file, WAL) before watching the page refresh itself.
    for (let i = 0; i < 25; i++) {
      const seen = await fetch(B + '/api/track/' + tok).then((r) => r.json());
      if (seen.stage === 'on_the_way') break;
      if (i === 24) throw new Error('server did not see out_for_delivery (stage=' + seen.stage + ')');
      await sleep(200);
    }
    await g.waitForFunction(() => document.querySelector('.track-step.now') && /Picked up and on the way/.test(document.querySelector('.track-step.now').textContent), null, { timeout: 20000 });
    await sleep(800);
    const live = await g.evaluate(() => ({ done: document.querySelectorAll('.track-step.done').length, pins: document.querySelectorAll('.leaflet-marker-icon').length, legend: [...document.querySelectorAll('#legend li')].map((e) => e.textContent), now: ((document.querySelector('.track-step.now')||{}).childNodes[0]||{}).textContent && document.querySelector('.track-step.now').childNodes[0].textContent.trim() }));
    check('auto-refresh: status moves to Picked up and on the way and the driver dot appears on the map', [live.done, live.pins, live.legend, live.now], [2, 3, ['You', 'Restaurant', 'Driver'], 'Picked up and on the way']);
    // the driver's phone stops reporting: dot goes away and the page says so
    db.prepare("UPDATE drivers SET location_at = ? WHERE id = ?").run(new Date(Date.now() - 20 * 60000).toISOString(), drv);
    await sleep(5000);
    check('stale driver location: dot removed and the page explains', await g.evaluate(() => [document.querySelectorAll('.leaflet-marker-icon').length, /paused/.test(document.getElementById('map-notes').innerText)]), [2, true]);
    db.close();

    // last menu row is not hidden under the raised cart button
    await g.evaluate(() => localStorage.setItem('cart-restaurant-1', JSON.stringify({ eventId: 'this-weekend', lines: [{ id: 'smash-burger', qty: 1, note: '' }] })));
    await g.goto(B + '/menu.html?r=restaurant-1'); await g.waitForSelector('.item[data-item]'); await sleep(500);
    await g.evaluate(() => window.scrollTo(0, document.body.scrollHeight)); await sleep(300);
    const clear = await g.evaluate(() => { const items = [...document.querySelectorAll('.item')]; const last = items[items.length - 1].getBoundingClientRect(); const bar = document.querySelector('.cart-bar:not([hidden])') || document.getElementById('cart-fab-idle'); const barTop = bar.getBoundingClientRect().top; return { lastBottom: Math.round(last.bottom), barTop: Math.round(barTop), ok: last.bottom <= barTop }; });
    check('menu: scrolled to the end, the last item sits above the cart button', clear.ok, true);
    await ok.close();
  } catch (e) { fail++; console.log('FAIL  flow error: ' + (e.stack || e)); }
  await br.close(); srv.kill(); fs.rmSync(tmp, { recursive: true, force: true });
  console.log(`----\n${pass} passed, ${fail} failed`); process.exit(fail ? 1 : 0);
})();
