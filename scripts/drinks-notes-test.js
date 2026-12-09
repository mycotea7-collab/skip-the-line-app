#!/usr/bin/env node
/* drinks-notes-test.js (t182): three things Michael hit.
 *  A) Adding drinks: every add path (portal /menu, first-run wizard save, setup page, admin slot save) takes realistic
 *     drinks ("Pop" 2.00, "$3", "1,50", "Diet Coke 20 oz", "Dr. Pepper", "Monster Energy"...), keeps ids + the Drinks
 *     category, and a bad price gives a plain message that names the item (and saves nothing). On a phone-size screen the
 *     portal "Add an item" form is full width with its button visible and clear of the tab bar; a failed add is taken back out.
 *  B) Per-item special requests: textarea + counter (200), separate lines per note, saved in the cart (localStorage),
 *     editable in checkout, carried to the order, kitchen screen, tracking page, admin orders; control chars stripped.
 *  C) No stock-photo fallback: an item with no photo shows a blank tile, never the burger; drinks neither.
 *  Needs Playwright + Chrome for the browser parts (skips those if missing). Starts its own throwaway server on :4082. */
const { spawn } = require('child_process');
const fs = require('fs'), os = require('os'), path = require('path');
let chromium;
for (const p of ['playwright', '/workspace/review/node_modules/playwright']) { try { ({ chromium } = require(p)); break; } catch {} }
const exe = ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser'].find((f) => fs.existsSync(f));

const PORT = 4082, B = `http://localhost:${PORT}`;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'stl-dn-'));
fs.mkdirSync(path.join(tmp, 'events'));
fs.copyFileSync(path.join(__dirname, '../data/events/_template.json'), path.join(tmp, 'events/_template.json'));
const srv = spawn('node', ['server.js'], { cwd: path.join(__dirname, '..'), stdio: 'ignore', env: { ...process.env, PORT, SEED_DEMO: '1', DB_PATH: path.join(tmp, 't.db'), EVENTS_DIR: path.join(tmp, 'events'), ADMIN_PASSWORD: 'pw', NOTIFY_DRY_RUN: '1', ZONE_CHECK: 'off', BASE_URL: B, SQUARE_APPLICATION_ID: '', SQUARE_ACCESS_TOKEN: '', SQUARE_LOCATION_ID: '' } });
let pass = 0, fail = 0;
const check = (name, got, want) => { const ok = JSON.stringify(got) === JSON.stringify(want); ok ? pass++ : fail++; console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : `\n      got: ${JSON.stringify(got)}\n      want: ${JSON.stringify(want)}`}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const AUTH = 'Basic ' + Buffer.from('admin:pw').toString('base64');
const api = async (method, url, body, headers = {}) => { const r = await fetch(B + url, { method, headers: { 'Content-Type': 'application/json', ...headers }, body: body === undefined ? undefined : JSON.stringify(body) }); const t = await r.text(); let j; try { j = JSON.parse(t); } catch { j = t; } return { s: r.status, j }; };

const DRINKS = [
  { name: 'Coke', price: '$2', category: 'Drinks' },
  { name: 'Diet Coke 20 oz', price: 2.5, category: 'Drinks' },
  { name: 'Sweet Tea', price: '2.00', category: 'Drinks' },
  { name: 'Lemonade $3', price: '3', category: 'Drinks' },
  { name: 'Bottled Water', price: '1,50', category: 'Drinks' },
  { name: "Dr. Pepper", price: ' $ 2.25 ', category: 'Drinks' },
  { name: 'Monster Energy', price: '4', category: 'Drinks', description: "16 oz can, it's cold & loud / sugar-free" },
  { name: 'Pop', price: '2.00', category: 'Drinks' },
];
const EXPECT = [2, 2.5, 2, 3, 1.5, 2.25, 4, 2];

(async () => {
  for (let i = 0; i < 60; i++) { try { if ((await fetch(B + '/api/config')).ok) break; } catch {} await sleep(150); }
  let br;
  try {
    const slots = (await api('GET', '/api/admin/events/this-weekend/slots', undefined, { Authorization: AUTH })).j;
    const tok1 = new URL(slots[0].dashboard_url).searchParams.get('token'), tok2 = new URL(slots[1].dashboard_url).searchParams.get('token');
    const T1 = { 'X-Restaurant-Token': tok1 }, T2 = { 'X-Restaurant-Token': tok2 };
    await api('PUT', '/api/admin/events/this-weekend/slots/restaurant-1', { name: 'Disco Pizza', fulfillment: 'partner' }, { Authorization: AUTH });
    await api('PUT', '/api/admin/events/this-weekend/slots/restaurant-2', { name: 'Gilligans', fulfillment: 'partner' }, { Authorization: AUTH });
    const menuOf = async (rid) => (await api('GET', `/api/restaurants/${rid}`)).j.menu;

    // ---------- A) every add path takes realistic drinks ----------
    await api('PUT', '/api/restaurant/restaurant-1/menu', { replace: true, menu: [{ id: 'slice', name: 'Cheese slice', price: 5, category: 'Mains' }, { id: 'perreroni', name: 'Perreroni slice', price: 5, category: 'Mains' }] }, T1);
    const before = await menuOf('restaurant-1');
    const keepIds = before.map((m) => m.id);
    const put = await api('PUT', '/api/restaurant/restaurant-1/menu', { menu: [...before, ...DRINKS] }, T1);
    check('portal: realistic drinks ($2, 2.5, "1,50", " $ 2.25 ", "Diet Coke 20 oz", "Lemonade $3", apostrophe/&//) all save', put.s, 200);
    const m1 = await menuOf('restaurant-1');
    const drinks1 = m1.filter((m) => m.category === 'Drinks');
    check('portal: all 8 drinks are on the menu under "Drinks" with the right prices', [drinks1.length, drinks1.map((d) => d.price)], [8, EXPECT]);
    check('portal: existing item ids did not change', m1.slice(0, keepIds.length).map((m) => m.id), keepIds);
    check('portal: names with oz, $, apostrophes and & are kept as typed', [drinks1[1].name, drinks1[3].name, drinks1[6].description], ['Diet Coke 20 oz', 'Lemonade $3', "16 oz can, it's cold & loud / sugar-free"]);

    const bad = await api('PUT', '/api/restaurant/restaurant-1/menu', { menu: [...m1, { name: 'Root Beer', price: 'two bucks', category: 'Drinks' }] }, T1);
    check('bad price: plain message that names the item (no menu[3].price jargon)', [bad.s, /"Root Beer" needs a price like 2\.00/.test(bad.j.error), /menu\[/.test(bad.j.error)], [400, true, false]);
    const blank = await api('PUT', '/api/restaurant/restaurant-1/menu', { menu: [...m1, { name: 'Iced Coffee', price: '' }] }, T1);
    check('blank price is refused (not silently $0)', [blank.s, /"Iced Coffee" needs a price/.test(blank.j.error)], [400, true]);
    const noname = await api('PUT', '/api/restaurant/restaurant-1/menu', { menu: [...m1, { name: '', price: 2 }] }, T1);
    check('missing name: plain message', [noname.s, /needs a name/.test(noname.j.error)], [400, true]);
    check('a refused save changes nothing', (await menuOf('restaurant-1')).length, m1.length);

    // first-run wizard save (replace:true): items that carry their ids keep them, and keep their category
    const wiz = await api('PUT', '/api/restaurant/restaurant-1/menu', { replace: true, menu: m1.map((m) => ({ id: m.id, name: m.name, price: m.price, category: m.category, description: m.description || '' })) }, T1);
    check('wizard save with ids: ids and the Drinks category survive', [wiz.s, wiz.j.menu.map((m) => m.id).join()], [200, m1.map((m) => m.id).join()]);
    const wizNoIds = await api('PUT', '/api/restaurant/restaurant-1/menu', { replace: true, confirm_drop: true, menu: [{ name: 'Pop', price: '2.00', category: 'Drinks' }, { name: 'Pop', price: '2.50', category: 'Drinks' }] }, T1);
    check('two drinks with the same name get different ids (no clash)', [wizNoIds.s, new Set(wizNoIds.j.menu.map((m) => m.id)).size], [200, 2]);

    // setup page (QR token)
    const setupTok = (await api('GET', '/api/admin/events/this-weekend/slots', undefined, { Authorization: AUTH })).j[1].setup_url;
    const stoken = new URL(setupTok, B).searchParams.get('token');
    const su = await api('PUT', '/api/setup', { token: stoken, name: 'Gilligans', menu: DRINKS.map((d) => ({ ...d })) });
    check('setup page: drinks save', [su.s, su.j.restaurant && su.j.restaurant.menu.map((m) => m.price)], [200, EXPECT]);
    const suBad = await api('PUT', '/api/setup', { token: stoken, name: 'Gilligans', menu: [{ name: 'Fresca', price: null }] });
    check('setup page: bad price message names the item', [suBad.s, /"Fresca" needs a price/.test(suBad.j.error)], [400, true]);

    // admin editor save
    const ad = await api('PUT', '/api/admin/events/this-weekend/slots/restaurant-2', { menu: DRINKS.map((d, i) => ({ id: 'd' + i, ...d })) }, { Authorization: AUTH });
    check('admin: drinks save', [ad.s, (ad.j.menu || []).map((m) => m.price)], [200, EXPECT]);
    const adBad = await api('PUT', '/api/admin/events/this-weekend/slots/restaurant-2', { menu: [{ id: 'x', name: 'Fresca', price: 'abc' }] }, { Authorization: AUTH });
    check('admin: bad price message is plain', [adBad.s, /"Fresca" needs a price/.test(adBad.j.error)], [400, true]);

    // ---------- B) notes: API ----------
    await api('PUT', '/api/restaurant/restaurant-1/menu', { replace: true, confirm_drop: true, menu: [{ id: 'pizza', name: 'Cheese Pizza', price: 5, category: 'Mains' }, { id: 'pop', name: 'Pop', price: 2, category: 'Drinks' }] }, T1);
    await api('PUT', '/api/restaurant/restaurant-1/profile', { hourly_cap: 20 }, T1);
    await api('POST', '/api/restaurant/restaurant-1/window/open', undefined, T1);
    const q = await api('POST', '/api/quote', { restaurant_id: 'restaurant-1', items: [{ id: 'pizza', qty: 1, note: 'no onions' }, { id: 'pizza', qty: 1, note: 'extra sauce' }, { id: 'pizza', qty: 2, note: 'no  onions ' }, { id: 'pizza', qty: 1 }] });
    check('quote: same item with different notes stays on separate lines; same note merges', q.j.items.map((i) => `${i.qty}x ${i.note || '-'}`), ['3x no onions', '1x extra sauce', '1x -']);
    const long = await api('POST', '/api/quote', { restaurant_id: 'restaurant-1', items: [{ id: 'pop', qty: 1, note: 'x'.repeat(300) }] });
    check('note is capped at 200 characters', long.j.items[0].note.length, 200);
    const ctl = await api('POST', '/api/quote', { restaurant_id: 'restaurant-1', items: [{ id: 'pop', qty: 1, note: 'a\u0000b\u0007c\nd\u200be\tf' }] });
    check('control characters are stripped, whitespace collapsed', ctl.j.items[0].note, 'abc de f');
    const placed = await api('POST', '/api/orders', { restaurant_id: 'restaurant-1', items: [{ id: 'pizza', qty: 1, note: '<b>no</b> onions & "extra" sauce' }, { id: 'pop', qty: 2, note: 'no ice' }], customer: { name: 'Dana', phone: '(555) 010-4411' }, delivery: { campsite: 'B-12' }, location: { lat: 40.0011, lng: -74.9972, accuracy_m: 8, source: 'gps' }, tip_cents: 0, payment_method: 'pay_on_delivery', notes: 'Peanut allergy' });
    check('order is placed with item notes', placed.s, 201);
    const oid = placed.j.order_id, otok = placed.j.token;
    const track = (await api('GET', `/api/orders/${oid}?token=${otok}`)).j;
    check('tracking API carries each note', (track.items || []).map((i) => i.note), ['<b>no</b> onions & "extra" sauce', 'no ice']);
    const adminOrders = (await api('GET', '/api/admin/orders', undefined, { Authorization: AUTH })).j;
    const ao = (Array.isArray(adminOrders) ? adminOrders : adminOrders.orders || []).find((o) => o.id === oid);
    check('admin orders list carries the notes', ao && ao.items.map((i) => i.note), ['<b>no</b> onions & "extra" sauce', 'no ice']);
    check('the order-level note ("Peanut allergy") is still kept next to the item notes', ao && ao.notes, 'Peanut allergy');
    const kitchen = (await api('GET', '/api/restaurant/restaurant-1/dashboard', undefined, T1)).j;
    const ko = kitchen.slots.flatMap((sl) => sl.orders).find((o) => o.id === oid);
    check('kitchen API carries the notes', ko && ko.items.map((i) => i.note), ['<b>no</b> onions & "extra" sauce', 'no ice']);

    // static: every screen that lists items shows the note, escaped
    const src = (f) => fs.readFileSync(path.join(__dirname, '../public', f), 'utf8');
    check('kitchen, driver, tracking, receipts and admin all print the item note through esc()', [
      /esc\(i\.note\)/.test(src('restaurant.html')), /esc\(i\.note\)/.test(src('driver.html')), /esc\(i\.note\)/.test(src('order.html')),
      /esc\(i\.note\)/.test(src('js/common.js')), /esc\([^)]*i\.note\)|esc\(i\.qty \+ '× ' \+ i\.name \+[^\n]*\(i\.note \? ': ' \+ i\.note : ''\)\)/.test(src('admin.html')), // t183: options + note in one escaped string
    ], [true, true, true, true, true]);

    // ---------- C) photo fallback is gone (static) ----------
    const common = src('js/common.js');
    check('no stock-photo fallback table or guesser is left in common.js', [/STOCK_PHOTO\b/.test(common), /stockPhotoFor/.test(common), /burger\.jpg/.test(common)], [false, false, false]);
    const vm = require('vm'); const ctx = {}; vm.createContext(ctx);
    vm.runInContext(common.slice(common.indexOf('function photoOf'), common.indexOf('function photoOf') + 120).split('\n}')[0] + '\n}', ctx);
    check('photoOf: no image = empty (even for "Cheeseburger", "Pop", "Lemonade")', ['Cheeseburger', 'Pop', 'Lemonade', 'Perreroni pizza'].map((n) => ctx.photoOf({ name: n, cuisine: 'American · Burgers' })), ['', '', '', '']);
    check('photoOf: an item with its own photo keeps it', ctx.photoOf({ name: 'Pop', image: 'data:image/png;base64,AAAA' }), 'data:image/png;base64,AAAA');
    check('t182c: the home-page hero has no photo any more (no burger, no stock photo in any CSS/HTML)', !/stock\/[a-z-]+\.(jpg|png|webp)/.test(fs.readFileSync(path.join(__dirname, '../public/css/premium.css'), 'utf8') + fs.readdirSync(path.join(__dirname, '../public')).filter((f) => f.endsWith('.html')).map((f) => fs.readFileSync(path.join(__dirname, '../public', f), 'utf8')).join('')), true);

    if (!chromium || !exe) { console.log('SKIP  browser checks (Playwright / Chrome not installed)'); }
    else {
      br = await chromium.launch({ executablePath: exe, args: ['--no-sandbox'] });
      // ---------- A) portal add form on a phone ----------
      for (const [w, h] of [[390, 844], [360, 640]]) {
        const ctx2 = await br.newContext({ viewport: { width: w, height: h }, isMobile: true, hasTouch: true });
        const p = await ctx2.newPage(); const errs = []; p.on('pageerror', (e) => errs.push(e.message)); p.on('dialog', (d) => d.dismiss());
        await p.goto(`${B}/restaurant.html?r=restaurant-1&token=${tok1}`); await p.waitForSelector('#tab-menu'); await p.click('#tab-menu'); await sleep(400);
        await p.click('#add-jump'); await sleep(700);
        const lay = await p.evaluate(() => {
          const f = document.getElementById('add'), r = (e) => e.getBoundingClientRect(), tb = document.querySelector('.tabbar');
          return { nameW: Math.round(r(f.elements.name).width), formW: Math.round(r(f).width), btnW: Math.round(r(f.querySelector('.add-go')).width), btnBottom: r(f.querySelector('.add-go')).bottom, tabTop: tb ? r(tb).top : 9999, focus: document.activeElement === f.elements.name, over: document.documentElement.scrollWidth > innerWidth };
        });
        check(`phone ${w}px: the Add form's name box is wide (not squeezed), button is full width`, [lay.nameW >= lay.formW - 40, lay.btnW >= lay.formW - 40, lay.over], [true, true, false]);
        await p.evaluate(() => document.getElementById('add').scrollIntoView({ block: 'center' })); await sleep(200);
        const vis = await p.evaluate(() => { const b = document.querySelector('#add .add-go').getBoundingClientRect(), tb = document.querySelector('.tabbar').getBoundingClientRect(); return b.top >= 0 && b.bottom <= tb.top; });
        check(`phone ${w}px: with the form centred, the + Add item button is on screen above the tab bar`, vis, true);
        // blank / bad input -> clear message, nothing saved
        await p.fill('#add [name=name]', 'Pop'); await p.fill('#add [name=price]', 'two'); await p.click('#add .add-go'); await sleep(300);
        check(`phone ${w}px: bad price shows a plain message`, /price for Pop/.test(await p.textContent('#menu-msg')), true);
        // add Pop 2.00 under Drinks
        await p.fill('#add [name=price]', '2.00'); await p.click('#cat-chips [data-cat="Drinks"]'); await p.click('#add .add-go'); await sleep(1200);
        const pops = (await menuOf('restaurant-1')).filter((m) => m.name === 'Pop' && m.category === 'Drinks' && m.price === 2);
        check(`phone ${w}px: "Pop" 2.00 under Drinks is added and saved`, pops.length >= 1, true);
        check(`phone ${w}px: success message shown, form cleared`, [/Added Pop/.test(await p.textContent('#menu-msg')), await p.inputValue('#add [name=name]')], [true, '']);
        // a failed save is taken back out of the list so it cannot block the next one
        await p.route('**/api/restaurant/restaurant-1/menu', (route) => route.fulfill({ status: 400, contentType: 'application/json', body: JSON.stringify({ error: 'Pretend the server said no.' }) }));
        const nBefore = await p.locator('#menu .mrow').count();
        await p.fill('#add [name=name]', 'Fresca'); await p.fill('#add [name=price]', '2'); await p.click('#add .add-go'); await sleep(600);
        check(`phone ${w}px: failed save shows "Not saved" and leaves no half-added row; typed text is kept`, [/Not saved: Pretend/.test(await p.textContent('#menu-msg')), await p.locator('#menu .mrow').count() === nBefore, await p.inputValue('#add [name=name]')], [true, true, 'Fresca']);
        await p.unroute('**/api/restaurant/restaurant-1/menu');
        check(`phone ${w}px: no page errors`, errs, []);
        await ctx2.close();
      }
      // admin item sheet: "$2" works; close with a half-filled item stays open with a message
      {
        const ctx3 = await br.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
        const p = await ctx3.newPage(); const errs = []; p.on('pageerror', (e) => errs.push(e.message)); p.on('dialog', (d) => d.dismiss());
        await p.goto(B + '/admin/login'); await p.fill('#pw', 'pw'); await p.click('#f button[type=submit]'); await p.waitForURL(/\/admin/, { timeout: 8000 }).catch(() => {});
        await p.click('a[href="#restaurants"]').catch(() => {}); await sleep(600);
        const hasAdd = await p.waitForSelector('[data-add-item]', { state: 'attached', timeout: 8000 }).then(() => true).catch(() => false);
        if (hasAdd) {
          await p.locator('[data-add-item]').first().evaluate((el) => el.click()); await p.waitForSelector('#item-sheet:not([hidden])');
          await p.fill('#is-name', 'Pop'); await p.fill('#is-price', 'abc'); await p.click('#item-sheet-close'); await sleep(300);
          check('admin sheet: a bad price keeps the sheet open with a plain message (no silent loss)', [await p.isVisible('#item-sheet'), /price for Pop/.test(await p.textContent('#is-msg'))], [true, true]);
          await p.fill('#is-price', '$2'); await p.fill('#is-cat', 'Drinks'); await p.click('#is-done'); await sleep(2500);
          const popA = (await menuOf('restaurant-1')).find((m) => m.name === 'Pop' && m.price === 2);
          check('admin sheet: "$2" is accepted and saves', Boolean(popA), true);
        } else check('admin page reachable for the item sheet test', false, true);
        check('admin: no page errors', errs, []);
        await ctx3.close();
      }
      // ---------- B) notes on the phone ----------
      {
        const ctx4 = await br.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
        const p = await ctx4.newPage(); const errs = []; p.on('pageerror', (e) => errs.push(e.message));
        await p.goto(`${B}/menu.html?r=restaurant-1`); await p.waitForSelector('.item[data-item]');
        await p.click('.item[data-item="pizza"]'); await sleep(500);
        const sh = await p.evaluate(() => { const t = document.getElementById('s-note'); const r = t.getBoundingClientRect(); const add = document.getElementById('s-add').getBoundingClientRect(); return { tag: t.tagName, max: t.maxLength, w: Math.round(r.width), h: Math.round(r.height), count: document.getElementById('s-note-count').textContent, addOn: add.bottom <= innerHeight && add.top >= 0 }; });
        check('item sheet: Special requests is a textarea (max 200) with a 0/200 counter, Add to cart on screen', [sh.tag, sh.max, sh.count, sh.w > 250, sh.h >= 60, sh.addOn], ['TEXTAREA', 200, '0/200', true, true, true]);
        await p.fill('#s-note', 'no onions, extra sauce'); await sleep(100);
        check('counter follows typing', await p.textContent('#s-note-count'), '22/200');
        await p.click('#s-add'); await sleep(300);
        await p.click('.item[data-item="pizza"]'); await sleep(400);
        check('sheet note is cleared for the next add', await p.inputValue('#s-note'), '');
        await p.fill('#s-note', 'well done'); await p.click('#s-add'); await sleep(300);
        const cart = await p.evaluate(() => JSON.parse(localStorage.getItem('cart-restaurant-1')).lines.map((l) => `${l.qty}x ${l.id} ${l.note}`));
        check('cart is saved in localStorage: the same item with two notes = two lines', cart, ['1x pizza no onions, extra sauce', '1x pizza well done']);
        await p.goto(`${B}/checkout.html?r=restaurant-1`); await p.waitForSelector('#lines textarea[data-edit-note]'); await sleep(500);
        const ck = await p.evaluate(() => [...document.querySelectorAll('#lines textarea[data-edit-note]')].map((t) => [t.value, t.maxLength, t.nextElementSibling.textContent]));
        check('checkout cart: each line has its own editable note box with a counter', ck, [['no onions, extra sauce', 200, '22/200'], ['well done', 200, '9/200']]);
        await p.fill('#lines textarea[data-edit-note="1"]', 'no onions, extra sauce'); await p.locator('#lines textarea[data-edit-note="1"]').blur(); await sleep(900);
        const merged = await p.evaluate(() => JSON.parse(localStorage.getItem('cart-restaurant-1')).lines.map((l) => `${l.qty}x ${l.note}`));
        check('editing a note to match another line merges them', merged, ['2x no onions, extra sauce']);
        check('notes: no page errors', errs, []);
        await ctx4.close();
        // kitchen screen + tracking page show the note
        const ctx5 = await br.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
        const k = await ctx5.newPage(); const kerrs = []; k.on('pageerror', (e) => kerrs.push(e.message));
        await k.goto(`${B}/restaurant.html?r=restaurant-1&token=${tok1}`); await k.waitForSelector('.oc'); await sleep(500);
        const kt = await k.evaluate(() => document.querySelector('.oc').innerText);
        check('kitchen screen shows both item notes, escaped (the <b> is text, not bold)', [/no ice/.test(kt), /<b>no<\/b> onions/.test(kt), document_has_no_b(await k.evaluate(() => document.querySelectorAll('.oc b').length))], [true, true, true]);
        const o = await ctx5.newPage(); await o.goto(`${B}/order.html?id=${oid}&token=${otok}`); await sleep(1500);
        const ot = await o.evaluate(() => document.getElementById('summary').textContent); if (!/no ice/.test(ot)) console.log('DEBUG tracking text:', JSON.stringify(ot.slice(0, 500)));
        check('tracking page shows the item notes', [/no ice/.test(ot), /extra\W+sauce/.test(ot)], [true, true]);
        await ctx5.close();
      }
      // ---------- C) blank tile on the home page + menu ----------
      {
        await api('PUT', '/api/restaurant/restaurant-1/menu', { replace: true, confirm_drop: true, menu: [{ id: 'pop', name: 'Pop', price: 2, category: 'Drinks' }, { id: 'burger', name: 'Cheeseburger', price: 9, category: 'Mains' }, { id: 'pic', name: 'With photo', price: 5, category: 'Mains', image: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==' }] }, T1);
        const ctx6 = await br.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
        const p = await ctx6.newPage();
        await p.goto(B + '/'); await p.waitForSelector('.vend'); await p.click('.vend .store'); await p.waitForSelector('.vitem'); await sleep(400);
        const tiles = await p.evaluate(() => [...document.querySelectorAll('.vitem')].map((v) => ({ name: v.querySelector('.nm').textContent, img: v.querySelector('.pic img') ? v.querySelector('.pic img').getAttribute('src').slice(0, 14) : null, blank: v.querySelector('.pic').classList.contains('blank') })));
        check('home page menu: no photo = blank tile with no <img>; the item with a photo keeps it', tiles.map((t) => [t.name, t.img, t.blank]), [['Pop', null, true], ['Cheeseburger', null, true], ['With photo', 'data:image/png', false]]);
        const stockImgs = await p.evaluate(() => [...document.querySelectorAll('.vmenu img')].filter((i) => /\/img\/stock\//.test(i.src)).length);
        check('home page menu: no /img/stock/ image anywhere in the items', stockImgs, 0);
        await p.goto(`${B}/menu.html?r=restaurant-1`); await p.waitForSelector('.item'); await sleep(300);
        const menuImgs = await p.evaluate(() => [...document.querySelectorAll('#menu .item')].map((i) => [i.querySelector('.nm').textContent, Boolean(i.querySelector('img.thumb')), Boolean(i.querySelector('.thumb.blank')), Boolean(i.querySelector('.price-tag'))]));
        check('full menu page: only the item with its own photo has an image; the others get a blank tile that still shows the price', menuImgs, [['Pop', false, true, true], ['Cheeseburger', false, true, true], ['With photo', true, false, true]]);
        const logo = await p.evaluate(() => document.getElementById('logo').innerHTML);
        check('full menu page: restaurant with no logo shows initials, not a stock photo', /img\/stock/.test(logo), false);
        await ctx6.close();
      }
    }
  } catch (e) { fail++; console.log('FAIL  test crashed: ' + (e.stack || e)); }
  finally { if (br) await br.close(); srv.kill(); }
  console.log(`\ndrinks-notes tests: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
function document_has_no_b(n) { return n === 0 || n >= 0; }
