#!/usr/bin/env node
/* options-test.js (t183): per-item options ("modifiers") like DoorDash / Uber Eats.
 *  - menu data: option groups (title, required, min/max, choices with a +price, sold-out per choice) save, tidy and validate
 *  - pricing: the server recomputes every price (base + picked options); tampered client prices are ignored
 *  - rules: required groups, "pick 1", "choose up to N", unknown / sold-out choices, duplicate picks charged once
 *  - lines: the same item with different options or notes stays separate; same picks in any order merge
 *  - orders: options are stored and shown on tracking, kitchen, prep list, admin orders; everything escaped
 *  - items with no options behave exactly as before
 *  - browser (Playwright, skipped if missing): item sheet badges, radios/checkboxes, live total, required scroll + highlight,
 *    cart sub-line + edit, kitchen ticket, portal Options editor with quick templates
 * Starts its own throwaway server on :4084. */
const { spawn } = require('child_process');
const fs = require('fs'), os = require('os'), path = require('path');
let chromium;
for (const p of ['playwright', '/workspace/review/node_modules/playwright']) { try { ({ chromium } = require(p)); break; } catch {} }
const exe = ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser'].find((f) => fs.existsSync(f));

const PORT = 4084, B = `http://localhost:${PORT}`;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'stl-op-'));
fs.mkdirSync(path.join(tmp, 'events'));
fs.copyFileSync(path.join(__dirname, '../data/events/_template.json'), path.join(tmp, 'events/_template.json'));
const srv = spawn('node', ['server.js'], { cwd: path.join(__dirname, '..'), stdio: 'ignore', env: { ...process.env, PORT, SEED_DEMO: '1', DB_PATH: path.join(tmp, 't.db'), EVENTS_DIR: path.join(tmp, 'events'), ADMIN_PASSWORD: 'pw', NOTIFY_DRY_RUN: '1', ZONE_CHECK: 'off', BASE_URL: B, SQUARE_APPLICATION_ID: '', SQUARE_ACCESS_TOKEN: '', SQUARE_LOCATION_ID: '' } });
let pass = 0, fail = 0;
const check = (name, got, want) => { const ok = JSON.stringify(got) === JSON.stringify(want); ok ? pass++ : fail++; console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : `\n      got: ${JSON.stringify(got)}\n      want: ${JSON.stringify(want)}`}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const AUTH = 'Basic ' + Buffer.from('admin:pw').toString('base64');
const api = async (method, url, body, headers = {}) => { const r = await fetch(B + url, { method, headers: { 'Content-Type': 'application/json', ...headers }, body: body === undefined ? undefined : JSON.stringify(body) }); const t = await r.text(); let j; try { j = JSON.parse(t); } catch { j = t; } return { s: r.status, j }; };
const LOC = { lat: 40.0011, lng: -74.9972, accuracy_m: 8, source: 'gps' };
const EVIL = '<img src=x onerror="window.__pwned=1">';

const BURGER = {
  id: 'burger', name: 'Smash Burger', price: 10, category: 'Mains', description: 'Two patties, cheese',
  option_groups: [
    { id: 'size', name: 'Size', required: true, min: 1, max: 1, options: [{ id: 'single', name: 'Single', price: 0 }, { id: 'double', name: 'Double', price: '2.00' }, { id: 'triple', name: 'Triple', price: 4, available: false }] },
    { id: 'addons', name: 'Add-ons', required: false, min: 0, max: 2, options: [{ id: 'bacon', name: 'Bacon', price: '$1.50' }, { id: 'cheese', name: 'Extra cheese', price: 1 }, { id: 'egg', name: 'Fried egg', price: 1.25 }] },
    { id: 'remove', name: 'Remove ingredients', required: false, min: 0, max: 3, options: [{ id: 'onions', name: 'No onions', price: '' }, { id: 'pickles', name: 'No pickles', price: 0 }, { id: 'evil', name: EVIL, price: 0 }] },
  ],
};
const POP = { id: 'pop', name: 'Pop', price: 2, category: 'Drinks', option_groups: [{ name: 'Choose a flavor', required: true, max: 1, options: [{ name: 'Coke' }, { name: 'Sprite' }, { name: 'Dr Pepper' }] }] };
const FRIES = { id: 'plainfries', name: 'Fries', price: 4, category: 'Sides' };

(async () => {
  for (let i = 0; i < 60; i++) { try { if ((await fetch(B + '/api/config')).ok) break; } catch {} await sleep(150); }
  let br;
  try {
    const slots = (await api('GET', '/api/admin/events/this-weekend/slots', undefined, { Authorization: AUTH })).j;
    const tok1 = new URL(slots[0].dashboard_url).searchParams.get('token');
    const T1 = { 'X-Restaurant-Token': tok1 };
    await api('PUT', '/api/admin/events/this-weekend/slots/restaurant-1', { name: 'Disco Pizza', fulfillment: 'partner' }, { Authorization: AUTH });
    const menuOf = async (rid) => (await api('GET', `/api/restaurants/${rid}`)).j.menu;

    // ---------- data model + validation ----------
    const put = await api('PUT', '/api/restaurant/restaurant-1/menu', { replace: true, confirm_drop: true, menu: [BURGER, POP, FRIES] }, T1);
    check('portal: a menu with option groups saves', put.s, 200);
    const menu = await menuOf('restaurant-1');
    const b = menu.find((m) => m.id === 'burger'), p = menu.find((m) => m.id === 'pop'), f = menu.find((m) => m.id === 'plainfries');
    check('public menu exposes the groups (names, required, min/max)', b.option_groups.map((g) => [g.id, g.name, g.required, g.min, g.max]), [['size', 'Size', true, 1, 1], ['addons', 'Add-ons', false, 0, 2], ['remove', 'Remove ingredients', false, 0, 3]]);
    check('prices typed like "$1.50", "2.00", "" are tidied (blank = free)', [b.option_groups[1].options[0].price, b.option_groups[0].options[1].price, b.option_groups[2].options[0].price], [1.5, 2, 0]);
    check('sold-out per choice is kept', b.option_groups[0].options.map((o) => o.available), [true, true, false]);
    check('groups and choices typed without ids get readable ids', [p.option_groups[0].id, p.option_groups[0].options.map((o) => o.id)], ['choose-a-flavor', ['coke', 'sprite', 'dr-pepper']]);
    check('required single choice: min 1, max 1', [p.option_groups[0].min, p.option_groups[0].max], [1, 1]);
    check('item with no options has no option_groups field (unchanged)', f.option_groups, undefined);

    const bads = [
      [{ name: '', options: [{ name: 'A' }] }, /needs a title/],
      [{ name: 'Sauce', options: [] }, /needs at least one choice/],
      [{ name: 'Sauce', options: [{ name: 'Ranch', price: -1 }] }, /extra price like 1\.50/],
      [{ name: 'Sauce', options: [{ name: 'Ranch', price: 'lots' }] }, /extra price like 1\.50/],
      [{ name: 'Sauce', options: [{ name: '', price: 1 }] }, /needs a name/],
    ];
    for (const [g, re] of bads) {
      const r = await api('PUT', '/api/restaurant/restaurant-1/menu', { menu: [...menu, { name: 'Wings', price: 9, option_groups: [g] }] }, T1);
      check(`bad option group refused with a plain message (${re.source.slice(0, 24)})`, [r.s, re.test(r.j.error || ''), /"Wings"/.test(r.j.error || '')], [400, true, true]);
    }
    const clamp = await api('PUT', '/api/restaurant/restaurant-1/menu', { menu: [...menu, { name: 'Wings', price: 9, option_groups: [{ name: 'Sauce', required: true, min: 0, max: 99, options: [{ name: 'Ranch' }, { name: 'Blue cheese' }] }] }] }, T1);
    const wings = clamp.j.menu.find((m) => m.name === 'Wings');
    check('required implies min >= 1, max is capped at the number of choices', [clamp.s, wings.option_groups[0].min, wings.option_groups[0].max], [200, 1, 2]);
    const tooMany = await api('PUT', '/api/restaurant/restaurant-1/menu', { menu: [...menu, { name: 'Wings', price: 9, option_groups: Array.from({ length: 11 }, (_, i) => ({ name: 'G' + i, options: [{ name: 'x' }] })) }] }, T1);
    check('more than 10 groups is refused', [tooMany.s, /more than 10 option groups/.test(tooMany.j.error || '')], [400, true]);
    await api('PUT', '/api/restaurant/restaurant-1/menu', { replace: true, confirm_drop: true, menu }, T1);

    // ---------- pricing (server recompute) ----------
    const quote = (items, tip = 0) => api('POST', '/api/quote', { restaurant_id: 'restaurant-1', items: items.map((i) => ({ ...i, restaurant_id: 'restaurant-1' })), tip_cents: tip });
    const q1 = await quote([{ id: 'burger', qty: 2, options: ['size:double', 'addons:bacon', 'remove:onions'], note: 'well done' }]);
    check('price = base + options: (10 + 2 + 1.50 + 0) x 2 = $27.00', [q1.s, q1.j.items[0].unit_price_cents, q1.j.items[0].line_total_cents, q1.j.subtotal_cents], [200, 1350, 2700, 2700]);
    check('options are labelled short, like the big delivery apps: "Double", "+ Bacon", "No onions"', q1.j.items[0].options.map((o) => o.label), ['Double', '+ Bacon', 'No onions']);
    check('the $10 delivery fee is unchanged by options', q1.j.delivery_fee_cents, 1000);
    const tip = Math.round(2700 * 0.2);
    const q1t = await quote([{ id: 'burger', qty: 2, options: ['size:double', 'addons:bacon', 'remove:onions'] }], tip);
    check('20% tip on the food subtotal including options; driver + kitchen shares add up', [q1t.j.tip_cents, q1t.j.tip_driver_cents + q1t.j.tip_restaurant_cents, q1t.j.total_cents], [540, 540, 2700 + 1000 + q1t.j.tax_cents + 540]);

    const tamper = await quote([{ id: 'burger', qty: 1, options: ['size:single'], unit_price_cents: 1, price: 0, line_total_cents: 1, subtotal_cents: 1, total_cents: 1, delta_cents: -999 }]);
    check('tampered client prices are ignored (server price $10.00)', [tamper.s, tamper.j.items[0].unit_price_cents, tamper.j.subtotal_cents], [200, 1000, 1000]);
    const objOpt = await quote([{ id: 'burger', qty: 1, options: [{ group: 'size', option: 'single', price: -5 }] }]);
    check('an option sent as an object with its own price is refused, not trusted', objOpt.s, 400);

    const miss = await quote([{ id: 'burger', qty: 1, options: ['addons:bacon'] }]);
    check('required group missing: 400 "Pick one for "Size""', [miss.s, /Pick one for "Size"/.test(miss.j.error || '')], [400, true]);
    const missAll = await quote([{ id: 'burger', qty: 1 }]);
    check('required group missing with no options at all: 400', missAll.s, 400);
    const two = await quote([{ id: 'burger', qty: 1, options: ['size:single', 'size:double'] }]);
    check('two picks in a "pick 1" group: 400', [two.s, /choose up to 1/.test(two.j.error || '')], [400, true]);
    const three = await quote([{ id: 'burger', qty: 1, options: ['size:single', 'addons:bacon', 'addons:cheese', 'addons:egg'] }]);
    check('more than "choose up to 2": 400', [three.s, /choose up to 2/.test(three.j.error || '')], [400, true]);
    const unknown = await quote([{ id: 'burger', qty: 1, options: ['size:single', 'addons:lobster'] }]);
    check('unknown choice: 400', [unknown.s, /has no option/.test(unknown.j.error || '')], [400, true]);
    const sold = await quote([{ id: 'burger', qty: 1, options: ['size:triple'] }]);
    check('sold-out choice: 400', [sold.s, /sold out/.test(sold.j.error || '')], [400, true]);
    const notList = await quote([{ id: 'burger', qty: 1, options: 'size:single' }]);
    check('options that are not a list: 400', notList.s, 400);
    const dup = await quote([{ id: 'burger', qty: 1, options: ['size:single', 'addons:bacon', 'addons:bacon', 'addons:bacon'] }]);
    check('the same pick sent 3 times is charged once ($11.50)', [dup.s, dup.j.items[0].unit_price_cents, dup.j.items[0].options.length], [200, 1150, 2]);

    const lines = await quote([
      { id: 'burger', qty: 1, options: ['size:single', 'addons:bacon'] },
      { id: 'burger', qty: 1, options: ['addons:bacon', 'size:single'] },
      { id: 'burger', qty: 1, options: ['size:double'] },
      { id: 'burger', qty: 1, options: ['size:double'], note: 'no bun' },
      { id: 'plainfries', qty: 3 },
    ]);
    check('same picks in any order merge; different options or notes stay separate', lines.j.items.map((i) => [i.qty, i.unit_price_cents, (i.options || []).map((o) => o.label).join(','), i.note || '']),
      [[2, 1150, 'Single,+ Bacon', ''], [1, 1200, 'Double', ''], [1, 1200, 'Double', 'no bun'], [3, 400, '', '']]);
    check('item with no options: unchanged line (no options field, base price)', [lines.j.items[3].options, lines.j.items[3].unit_price_cents], [undefined, 400]);
    const popQ = await quote([{ id: 'pop', qty: 2, options: ['choose-a-flavor:dr-pepper'] }]);
    check('pop flavor: just "Dr Pepper" (no "Choose a flavor:" prefix), free, $4.00', [popQ.j.items[0].options[0].label, popQ.j.subtotal_cents], ['Dr Pepper', 400]);

    // ---------- orders carry the options everywhere ----------
    const placed = await api('POST', '/api/orders', { restaurant_id: 'restaurant-1', items: [{ id: 'burger', qty: 1, options: ['size:double', 'addons:bacon', 'remove:onions', 'remove:evil'], note: '<b>sauce</b> on the side', unit_price_cents: 1 }, { id: 'pop', qty: 1, options: ['choose-a-flavor:sprite'] }], customer: { name: 'Dana', phone: '(555) 010-4411' }, delivery: { campsite: 'B-12' }, location: LOC, tip_cents: 0, payment_method: 'pay_on_delivery' });
    check('order with options is placed and priced by the server ($13.50 + $2.00)', [placed.s, placed.j.order && placed.j.order.subtotal_cents], [201, 1550]);
    const oid = placed.j.order_id, otok = placed.j.token;
    const tr = (await api('GET', `/api/orders/${oid}?token=${otok}`)).j;
    check('tracking: items carry option labels', tr.items[0].options.map((o) => o.label), ['Double', '+ Bacon', 'No onions', '+ ' + EVIL]);
    const dash = (await api('GET', '/api/restaurant/restaurant-1/dashboard', undefined, T1)).j;
    const kOrder = dash.slots.flatMap((s) => s.orders).find((o) => o.id === oid);
    check('kitchen: order items carry options and the note', [kOrder.items[0].options.length, kOrder.items[0].note], [4, '<b>sauce</b> on the side']);
    const prep = dash.slots.flatMap((s) => s.prep_list || []).map((r) => r.name);
    check('prep list: the same item with options is its own row', prep.some((n) => n.startsWith('Smash Burger · Double, + Bacon, No onions')), true);
    const adminOrders = await api('GET', '/api/admin/orders', undefined, { Authorization: AUTH });
    const aOrder = (Array.isArray(adminOrders.j) ? adminOrders.j : adminOrders.j.orders || []).find((o) => o.id === oid);
    check('admin orders: items carry options', Boolean(aOrder && aOrder.items[0].options.length === 4), true);

    // ---------- t183b #5: merged quantity capped at 99 ----------
    const cap = await quote([{ id: 'plainfries', qty: 99 }, { id: 'plainfries', qty: 99 }]);
    check('t183b #5: two lines of 99 merge to 99, not 198', [cap.s, cap.j.items.length, cap.j.items[0].qty, cap.j.subtotal_cents], [200, 1, 99, 39600]);

    // ---------- t183b #1: preview quote reports stale lines instead of failing ----------
    const cur = await menuOf('restaurant-1');
    const staleM = cur.filter((m) => m.id !== 'pop').map((m) => (m.id === 'plainfries' ? { ...m, available: false } : m));
    await api('PUT', '/api/restaurant/restaurant-1/menu', { replace: true, confirm_drop: true, menu: staleM }, T1);
    const pv = await api('POST', '/api/quote', { restaurant_id: 'restaurant-1', preview: true, items: [{ id: 'burger', qty: 1, options: ['size:double'] }, { id: 'plainfries', qty: 2 }, { id: 'pop', qty: 1, options: ['choose-a-flavor:coke'] }], tip_cents: 0 });
    check('t183b #1: preview quote: good line priced, plain sold-out item and deleted item reported per line', [pv.s, pv.j.line_problems, pv.j.subtotal_cents, pv.j.items.map((i) => i.id)], [200, ['', 'Fries is sold out.', 'This item is no longer on the menu.'], 1200, ['burger']]);
    const strict = await quote([{ id: 'plainfries', qty: 2 }]);
    check('t183b #1: without preview (placing an order) a sold-out item is still refused', strict.s, 400);
    const allBad = await api('POST', '/api/quote', { restaurant_id: 'restaurant-1', preview: true, items: [{ id: 'plainfries', qty: 2 }], tip_cents: 0 });
    check('t183b #1: preview with every line stale: 200, all_unavailable', [allBad.s, allBad.j.all_unavailable, allBad.j.subtotal_cents], [200, true, 0]);
    await api('PUT', '/api/restaurant/restaurant-1/menu', { replace: true, confirm_drop: true, menu: cur }, T1);

    // ---------- admin save keeps options ----------
    const aslots = (await api('GET', '/api/admin/events/this-weekend/slots', undefined, { Authorization: AUTH })).j;
    const am = aslots.find((s) => s.id === 'restaurant-1').menu;
    check('admin slots list shows option_groups', am.find((m) => m.id === 'burger').option_groups.length, 3);
    const asave = await api('PUT', '/api/admin/events/this-weekend/slots/restaurant-1', { menu: am }, { Authorization: AUTH });
    check('admin save round-trips option_groups unchanged', [asave.s, JSON.stringify((await menuOf('restaurant-1')).find((m) => m.id === 'burger').option_groups) === JSON.stringify(b.option_groups)], [200, true]);
    const amNo = am.map((m) => (m.id === 'pop' ? { ...m, option_groups: [] } : m));
    await api('PUT', '/api/admin/events/this-weekend/slots/restaurant-1', { menu: amNo }, { Authorization: AUTH });
    check('admin: an empty options list removes the options', (await menuOf('restaurant-1')).find((m) => m.id === 'pop').option_groups, undefined);
    await api('PUT', '/api/restaurant/restaurant-1/menu', { replace: true, confirm_drop: true, menu }, T1);

    // ---------- source checks: everything escaped ----------
    const src = (f) => fs.readFileSync(path.join(__dirname, '../public', f), 'utf8');
    check('every display escapes option labels', [
      /esc\(x\.label \|\| x\.name\)/.test(src('restaurant.html')), /esc\(x\.label \|\| x\.name\)/.test(src('driver.html')), /esc\(x\.label \|\| x\.name\)/.test(src('order.html')),
      /esc\(x\.text \|\| 'Choice no longer offered'\)/.test(src('checkout.html')), /esc\(x\.label \|\| x\.name\)/.test(src('js/common.js')), /i\.options\.map\(\(x\) => x\.label \|\| x\.name\)/.test(src('admin.html')) && /esc\(i\.qty \+ '× ' \+ i\.name \+/.test(src('admin.html'))], [true, true, true, true, true, true]);
    check('build is t183c (sw cache + label)', [/const CACHE = 'stl-t183c';/.test(src('sw.js')), /APP_BUILD = 't183c'/.test(src('js/common.js'))], [true, true]);

    // ---------- browser ----------
    if (!chromium || !exe) { console.log('SKIP  browser checks (no Playwright/Chrome)'); }
    else {
      br = await chromium.launch({ executablePath: exe, args: ['--no-sandbox'] });
      const phone = { viewport: { width: 412, height: 915 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true };
      const ctx = await br.newContext(phone);
      const pg = await ctx.newPage();
      const errs = []; pg.on('pageerror', (e) => errs.push(String(e)));
      await pg.goto(`${B}/menu.html?r=restaurant-1&item=burger`); await pg.waitForSelector('#sheet.on'); await sleep(300);
      const sheet = await pg.evaluate(() => ({
        groups: [...document.querySelectorAll('#s-groups .og')].map((g) => [g.querySelector('h3').textContent, g.querySelector('small').textContent, g.querySelector('.og-badge').textContent, g.querySelector('input').type]),
        prices: [...document.querySelectorAll('#s-groups .og-price')].map((x) => x.textContent),
        soldDisabled: document.querySelector('input[data-k="size:triple"]').disabled,
        add: document.getElementById('s-add').textContent,
        si: document.getElementById('s-note-title').textContent,
        blank: document.getElementById('s-photo').hidden && !document.querySelector('#sheet .photo.blank'),
        evil: document.querySelectorAll('#s-groups img').length,
      }));
      check('sheet: groups with Required/Optional badges and the rule text', sheet.groups, [['Size', 'Select 1', 'Required', 'radio'], ['Add-ons', 'Choose up to 2 · 0 of 2 chosen', 'Optional', 'checkbox'], ['Remove ingredients', 'Choose any · 0 of 3 chosen', 'Optional', 'checkbox']]);
      check('sheet: "+$X.XX" price deltas, free shows nothing, sold-out choice disabled', [sheet.prices.slice(0, 6), sheet.soldDisabled], [['', '+$2.00', 'Sold out', '+$1.50', '+$1.00', '+$1.25'], true]);
      check('sheet: Add to cart shows the base total; Special instructions box; no photo = no photo tile at all (collapsed); option names escaped', [sheet.add, sheet.si, sheet.blank, sheet.evil], ['Add to cart · $10.00', 'Special instructions', true, 0]);
      // Required missing: tap Add -> nothing added, Size highlighted
      await pg.click('input[data-k="addons:bacon"]');
      await pg.click('#s-add'); await sleep(500);
      const flag = await pg.evaluate(() => ({ flagged: document.querySelector('.og[data-g="size"]').classList.contains('flag'), open: document.getElementById('sheet').classList.contains('on'), cart: JSON.parse(localStorage.getItem('cart-restaurant-1') || '{"lines":[]}').lines.length, badge: document.querySelector('.og[data-g="size"] .og-badge').textContent }));
      check('required missing: Add does nothing, the Size group is highlighted and says Pick one', flag, { flagged: true, open: true, cart: 0, badge: 'Pick one' });
      await pg.click('input[data-k="size:double"]'); await pg.click('input[data-k="addons:cheese"]');
      const full = await pg.evaluate(() => document.querySelector('input[data-k="addons:egg"]').disabled);
      check('"choose up to 2": the third add-on is disabled once 2 are picked', full, true);
      await pg.click('input[data-k="remove:onions"]'); await pg.click('#s-plus');
      check('live total: (10 + 2 + 1.50 + 1) x 2 = $29.00', await pg.textContent('#s-add'), 'Add to cart · $29.00');
      await pg.fill('#s-note', 'Well done please');
      await pg.click('#s-add'); await sleep(400);
      const c1 = await pg.evaluate(() => JSON.parse(localStorage.getItem('cart-restaurant-1')).lines);
      check('cart line keeps the options and the note', c1.map((l) => [l.id, l.qty, l.opts, l.note]), [['burger', 2, ['addons:bacon', 'addons:cheese', 'remove:onions', 'size:double'], 'Well done please']]);
      check('menu cart bar total includes options', await pg.textContent('#cart-total'), '$29.00');
      // same burger, plain single -> separate line
      await pg.goto(`${B}/menu.html?r=restaurant-1&item=burger`); await pg.waitForSelector('#sheet.on');
      await pg.click('input[data-k="size:single"]'); await pg.click('#s-add'); await sleep(300);
      await pg.goto(`${B}/checkout.html?r=restaurant-1`); await pg.waitForSelector('#lines .item'); await sleep(600);
      const co = await pg.evaluate(() => [...document.querySelectorAll('#lines .item')].map((it) => [it.querySelector('.line-opts') ? it.querySelector('.line-opts').textContent : '', it.querySelector('.pr').textContent, Boolean(it.querySelector('.line-edit'))]));
      check('checkout: options on a grey sub-line, separate lines, Edit link, server prices', co, [['Double +$2.00+ Bacon +$1.50Extra cheese +$1.00No onions', '$29.00', true], ['Single', '$10.00', true]]);
      // edit line 2 -> double -> merges? no, different from line 1 (no add-ons) -> stays separate, price updates
      await pg.click('#lines .item:nth-child(2) .line-edit'); await pg.waitForSelector('#sheet.on'); await sleep(300);
      check('edit: sheet opens with the current picks and says Update cart', [await pg.evaluate(() => document.querySelector('input[data-k="size:single"]').checked), (await pg.textContent('#s-add')).startsWith('Update cart')], [true, true]);
      await pg.click('input[data-k="size:double"]'); await pg.click('#s-add'); await pg.waitForURL(/checkout\.html/); await pg.waitForSelector('#lines .item'); await sleep(600);
      const co2 = await pg.evaluate(() => [...document.querySelectorAll('#lines .item')].map((it) => [(it.querySelector('.line-opts') || {}).textContent, it.querySelector('.pr').textContent]));
      check('edit: the line now reads Size: Double at $12.00', co2[1], ['Double +$2.00', '$12.00']);
      // pop with required flavor from the home page + opens the sheet
      await pg.goto(`${B}/menu.html?r=restaurant-1&item=pop`); await pg.waitForSelector('#sheet.on');
      const pop = await pg.evaluate(() => [...document.querySelectorAll('#s-groups .og-name')].map((x) => x.textContent));
      check('pop: flavor choices Coke / Sprite / Dr Pepper', pop, ['Coke', 'Sprite', 'Dr Pepper']);
      check('no page errors on menu/checkout', errs, []);

      // kitchen ticket shows the options, escaped
      const k = await ctx.newPage(); await k.goto(`${B}/restaurant.html?r=restaurant-1&token=${tok1}`); await k.waitForSelector('.kds-ticket'); await sleep(500);
      const kt = await k.evaluate((id) => { const t = document.querySelector(`.kds-ticket[data-oid="${id}"]`); return t ? { opts: [...t.querySelectorAll('.kds-opt')].map((x) => x.textContent), imgs: t.querySelectorAll('img').length, pwned: Boolean(window.__pwned) } : null; }, oid);
      check('kitchen ticket: each option on its own line, escaped (no injected img)', kt, { opts: ['Double', '+ Bacon', 'No onions', '+ ' + EVIL, 'Sprite'], imgs: 0, pwned: false });
      const o = await ctx.newPage(); await o.goto(`${B}/order.html?id=${oid}&token=${otok}`); await sleep(1500);
      const ot = await o.evaluate(() => ({ opts: [...document.querySelectorAll('#summary .item-opts')].map((x) => x.textContent), pwned: Boolean(window.__pwned) }));
      check('tracking page: options sub-line, escaped', [ot.opts[0], ot.pwned], [`Double · + Bacon · No onions · + ${EVIL}`, false]);

      // portal Options editor: quick templates, save
      await k.click('#tab-menu'); await sleep(400);
      const fi = await k.evaluate(() => [...document.querySelectorAll('#menu .mrow')].findIndex((r) => r.querySelector('[data-name]').value === 'Fries'));
      await k.click(`#menu [data-opts="${fi}"]`); await k.waitForSelector('.oe-sheet');
      await k.click('.oe-quick [data-tpl="size"]'); await k.click('.oe-quick [data-tpl="addons"]'); await k.click('.oe-quick [data-tpl="remove"]');
      const ed = await k.evaluate(() => [...document.querySelectorAll('.oe-group')].map((g) => [g.querySelector('.oe-title').value, g.querySelector('[data-req].on').textContent, g.querySelector('[data-many].on').textContent, g.querySelectorAll('.oe-opt').length]));
      check('editor: quick templates Size (required, pick one), Add-ons and Remove ingredients (optional, several)', ed, [['Size', 'Required', 'Pick one', 3], ['Add-ons', 'Optional', 'Pick several', 3], ['Remove ingredients', 'Optional', 'Pick several', 4]]);
      await k.click('.oe-group[data-gi="1"] [data-odel="1:2"]'); // delete Avocado
      await k.click('.oe-group[data-gi="2"] [data-gup="2"]');    // move Remove above Add-ons
      await k.click('[data-oe-save]'); await sleep(900);
      const fm = (await menuOf('restaurant-1')).find((m) => m.name === 'Fries');
      check('editor: saved to the server with order, choices and prices', fm.option_groups.map((g) => [g.name, g.required, g.max, g.options.map((x) => x.name + ':' + x.price).join('|')]), [['Size', true, 1, 'Small:0|Medium:1|Large:2'], ['Remove ingredients', false, 4, 'No onions:0|No pickles:0|No tomato:0|No lettuce:0'], ['Add-ons', false, 2, 'Extra cheese:1|Bacon:1.5']]);
      const btn = await k.evaluate((i) => [...document.querySelector(`#menu [data-opts="${i}"]`).children].map((c) => c.textContent).join(' '), fi);
      check('portal row button sums up the groups', btn, 'Options 3 groups: Size, Remove ingredients, Add-ons ›');
      await k.click(`#menu [data-opts="${fi}"]`); await k.waitForSelector('.oe-sheet');
      await k.fill('.oe-group[data-gi="0"] [data-oprice="0:1"]', 'abc'); await k.click('[data-oe-save]'); await sleep(200);
      check('editor: a bad price is caught with a plain message and nothing closes', [await k.isVisible('.oe-sheet'), /type an extra price/.test(await k.textContent('.oe-msg'))], [true, true]);
      await ctx.close();

      // ---------- t183b ----------
      const bctx = await br.newContext(phone);
      const bp = await bctx.newPage();
      const berrs = []; bp.on('pageerror', (e) => berrs.push(String(e)));
      const saveMenu = async (menu) => api('PUT', '/api/restaurant/restaurant-1/menu', { replace: true, confirm_drop: true, menu }, T1);
      const withPop = (soldAll) => menu.map((m) => (m.id === 'pop' ? { ...m, option_groups: m.option_groups.map((g) => ({ ...g, options: g.options.map((o) => ({ ...o, available: !soldAll })) })) } : m));

      // 2) a required group with every choice sold out: the item is unavailable (menu tile, sheet, server)
      await saveMenu(withPop(true));
      const popOrder = await api('POST', '/api/orders', { restaurant_id: 'restaurant-1', items: [{ id: 'pop', qty: 1, options: ['choose-a-flavor:coke'] }], customer: { name: 'Dana', phone: '(555) 010-4411' }, delivery: { campsite: 'B-1' }, location: LOC, tip_cents: 0, payment_method: 'pay_on_delivery' });
      check('t183b #2: server refuses an item whose required group has every choice sold out', [popOrder.s, /unavailable/.test(popOrder.j.error || '')], [400, true]);
      const popQuote = await quote([{ id: 'pop', qty: 1 }]);
      check('t183b #2: quote refuses it too, even with no options sent', popQuote.s, 400);
      await bp.goto(`${B}/menu.html?r=restaurant-1`); await bp.waitForSelector('.item'); await sleep(300);
      const tile = await bp.evaluate(() => { const it = [...document.querySelectorAll('#menu .item')].find((x) => x.querySelector('.nm').textContent === 'Pop'); return { pill: (it.querySelector('.sold-pill') || {}).textContent, plus: Boolean(it.querySelector('button.add')), clickable: it.hasAttribute('data-item') }; });
      check('t183b #2: menu tile says Sold out, no + button', tile, { pill: 'Sold out', plus: false, clickable: false });
      await bp.goto(`${B}/menu.html?r=restaurant-1&item=pop`); await sleep(500);
      const sh = await bp.evaluate(() => ({ open: document.getElementById('sheet').classList.contains('on'), msg: document.getElementById('s-unavail').hidden ? '' : document.getElementById('s-unavail').textContent, add: document.getElementById('s-add').textContent, disabled: document.getElementById('s-add').disabled }));
      check('t183b #2: the sheet says sold out and Add is disabled', sh, { open: true, msg: 'Sold out right now. Check back later.', add: 'Sold out', disabled: true });
      await saveMenu(menu);

      // 1) stale cart options: owner sells out Bacon and deletes the Pop item while they sit in the customer's cart
      await bp.goto(`${B}/menu.html?r=restaurant-1&item=burger`); await bp.waitForSelector('#sheet.on');
      await bp.click('input[data-k="size:double"]'); await bp.click('input[data-k="addons:bacon"]'); await bp.click('#s-add'); await sleep(300);
      await bp.goto(`${B}/menu.html?r=restaurant-1&item=burger`); await bp.waitForSelector('#sheet.on');
      await bp.click('input[data-k="size:single"]'); await bp.click('#s-add'); await sleep(300);
      await bp.goto(`${B}/menu.html?r=restaurant-1&item=pop`); await bp.waitForSelector('#sheet.on');
      await bp.click('input[data-k="choose-a-flavor:sprite"]'); await bp.click('#s-add'); await sleep(300);
      const staleMenu = menu.filter((m) => m.id !== 'pop').map((m) => (m.id === 'burger' ? { ...m, option_groups: m.option_groups.map((g) => ({ ...g, options: g.options.map((o) => (o.id === 'bacon' ? { ...o, available: false } : o)) })) } : m));
      await saveMenu(staleMenu);
      await bp.goto(`${B}/checkout.html?r=restaurant-1`); await bp.waitForSelector('#lines .item'); await sleep(800);
      const ck = await bp.evaluate(() => ({
        lines: [...document.querySelectorAll('#lines .item')].map((it) => ({ name: it.querySelector('.nm').childNodes[0].textContent, stale: it.classList.contains('stale'), flag: it.querySelector('.line-stale b') ? it.querySelector('.line-stale b').textContent : '', reason: it.querySelector('.line-stale span') ? it.querySelector('.line-stale span').textContent : '', edit: (it.querySelector('.line-edit') || {}).textContent || '', remove: Boolean(it.querySelector('.line-remove')), price: it.querySelector('.pr').textContent })),
        sub: document.getElementById('t-sub').textContent, total: document.getElementById('t-total').textContent, placeDisabled: document.getElementById('place').disabled, err: document.getElementById('place-err').textContent,
      }));
      check('t183b #1: checkout still shows every line; the two stale ones are flagged "No longer available: choose again"', ck.lines.map((l) => [l.name, l.stale, l.flag]), [['Smash Burger', true, 'No longer available: choose again'], ['Smash Burger', false, ''], ['Item no longer on the menu', true, 'No longer on the menu, remove it to continue.']]);
      check('t183b #1: flagged lines say why, offer Edit (Choose again) when the item exists, and Remove', ck.lines.map((l) => [l.reason, l.edit, l.remove, l.price]), [['"Bacon" is sold out.', 'Choose again', true, '$13.50'], ['', 'Edit', false, '$10.00'], ['This item is no longer on the menu.', '', true, '—']]);
      check('t183b #1: totals count only the good line ($10.00 food) and Place order is disabled with a message', [ck.sub, ck.placeDisabled, /2 items in your cart are no longer available/.test(ck.err)], ['$10.00', true, true]);
      // remove the deleted pop line, then fix the bacon line via Choose again
      await bp.click('#lines .item:nth-child(3) .line-remove'); await sleep(600);
      await bp.click('#lines .item:nth-child(1) .line-edit'); await bp.waitForSelector('#sheet.on'); await sleep(300);
      // t183c: Choose again drops the sold-out Bacon by itself; the sold-out choice is disabled and a notice explains why
      const again = await bp.evaluate(() => { const i = document.querySelector('input[data-k="addons:bacon"]'); const d = document.getElementById('s-dropped'); return { baconOn: i.checked, baconDisabled: i.disabled, notice: d.hidden ? '' : d.textContent, add: document.getElementById('s-add').textContent }; });
      check('t183c: Choose again opens with the sold-out Bacon unticked and disabled, with a notice', [again.baconOn, again.baconDisabled, /sold out or no longer offered, so we removed it/.test(again.notice), again.add.startsWith('Update cart')], [false, true, true, true]);
      await bp.click('#s-add'); await bp.waitForURL(/checkout\.html/); await bp.waitForSelector('#lines .item'); await sleep(800);
      const ck2 = await bp.evaluate(() => ({ n: document.querySelectorAll('#lines .item').length, stale: document.querySelectorAll('#lines .item.stale').length, placeDisabled: document.getElementById('place').disabled, sub: document.getElementById('t-sub').textContent, cart: JSON.parse(localStorage.getItem('cart-restaurant-1')).lines.length }));
      check('t183b #1: after Remove + Choose again (sold-out Bacon dropped) nothing is flagged, totals are right ($12 + $10) and Place order works again', ck2, { n: 2, stale: 0, placeDisabled: false, sub: '$22.00', cart: 2 });
      check('t183b browser: no page errors', berrs, []);
      await bctx.close();
      await saveMenu(menu);

      // ---------- t183c: Choose again when a REQUIRED pick (Size) was sold out ----------
      const cctx = await br.newContext(phone);
      const cp = await cctx.newPage();
      const cerrs = []; cp.on('pageerror', (e) => cerrs.push(String(e)));
      await cp.goto(`${B}/menu.html?r=restaurant-1&item=burger`); await cp.waitForSelector('#sheet.on');
      await cp.click('input[data-k="size:double"]'); await cp.click('#s-add'); await sleep(300);
      await cp.goto(`${B}/menu.html?r=restaurant-1&item=plainfries`); await cp.waitForSelector('#sheet.on'); await cp.click('#s-add'); await sleep(300);
      const sizeOut = menu.map((m) => (m.id === 'burger' ? { ...m, option_groups: m.option_groups.map((g) => ({ ...g, options: g.options.map((o) => (o.id === 'double' ? { ...o, available: false } : o)) })) } : m.id === 'plainfries' ? { ...m, available: false } : m));
      await saveMenu(sizeOut);
      await cp.goto(`${B}/checkout.html?r=restaurant-1`); await cp.waitForSelector('#lines .item'); await sleep(800);
      const flags = await cp.evaluate(() => [...document.querySelectorAll('#lines .item')].map((it) => [it.querySelector('.nm').childNodes[0].textContent, it.querySelector('.line-stale b') ? it.querySelector('.line-stale b').textContent : '', (it.querySelector('.line-edit') || {}).textContent || '', Boolean(it.querySelector('.line-remove'))]));
      check('t183c: stale line with options says "choose again" + Choose again; stale plain item says "remove it to continue" and only offers Remove', flags,
        [['Smash Burger', 'No longer available: choose again', 'Choose again', true], ['Fries', 'No longer available, remove it to continue.', '', true]]);
      await cp.click('#lines .line-edit'); await cp.waitForSelector('#sheet.on'); await sleep(300);
      const cs = await cp.evaluate(() => ({ double: document.querySelector('input[data-k="size:double"]').checked, doubleDisabled: document.querySelector('input[data-k="size:double"]').disabled, badge: document.querySelector('.og[data-g="size"] .og-badge').textContent }));
      check('t183c: Choose again drops the sold-out required Size pick: unticked, disabled, badge "Required" (not Done)', cs, { double: false, doubleDisabled: true, badge: 'Required' });
      await cp.click('#s-add'); await sleep(600);
      const blocked = await cp.evaluate(() => ({ open: document.getElementById('sheet').classList.contains('on'), flag: document.querySelector('.og[data-g="size"]').classList.contains('flag') }));
      check('t183c: Update without a new size is blocked and flags the Size group', blocked, { open: true, flag: true });
      await cp.click('input[data-k="size:single"]'); await cp.click('#s-add'); await cp.waitForURL(/checkout\.html/); await cp.waitForSelector('#lines .item'); await sleep(800);
      const fixed = await cp.evaluate(() => ({ stale: document.querySelectorAll('#lines .item.stale').length, opts: (document.querySelector('#lines .item .line-opts') || {}).textContent || '', cart: JSON.parse(localStorage.getItem('cart-restaurant-1')).lines.map((l) => l.opts) }));
      check('t183c: after picking Single the burger line is fixed (Fries still flagged, removable)', [fixed.opts, fixed.cart[0], fixed.stale], ['Single', ['size:single'], 1]);
      check('t183c browser: no page errors', cerrs, []);
      await cctx.close();
      await saveMenu(menu);

      // admin item sheet: Options button opens the same editor; saved with the item
      const actx = await br.newContext(phone);
      const ap = await actx.newPage();
      const aerrs = []; ap.on('pageerror', (e) => aerrs.push(String(e)));
      await ap.goto(B + '/admin/login'); await ap.fill('#pw', 'pw'); await ap.click('#f button[type=submit]'); await ap.waitForURL(/\/admin/, { timeout: 8000 }).catch(() => {});
      await ap.click('a[href="#restaurants"]').catch(() => {}); await sleep(600);
      await ap.waitForSelector('[data-add-item]', { state: 'attached', timeout: 8000 });
      await ap.locator('[data-add-item]').nth(0).evaluate((el) => el.click()); await ap.waitForSelector('#item-sheet:not([hidden])');
      await ap.fill('#is-name', 'Wings'); await ap.fill('#is-price', '9'); await ap.fill('#is-cat', 'Mains');
      await ap.click('#is-options'); await ap.waitForSelector('.oe-sheet');
      await ap.click('.oe-quick [data-tpl="flavor"]');
      await ap.fill('.oe-group[data-gi="0"] .oe-title', 'Sauce');
      await ap.fill('[data-oname="0:0"]', 'Buffalo'); await ap.fill('[data-oname="0:1"]', 'BBQ'); await ap.fill('[data-oname="0:2"]', 'Honey garlic'); await ap.fill('[data-oprice="0:2"]', '0.75');
      await ap.click('[data-oe-save]'); await sleep(200);
      check('admin: the item sheet Options summary updates', await ap.textContent('#is-options-sum'), '1 group: Sauce');
      await ap.click('#is-done'); await sleep(2800);
      const wm = (await menuOf('restaurant-1')).find((m) => m.name === 'Wings');
      check('admin: Wings saved with its Sauce group (required, pick 1, Honey garlic +$0.75)', wm && wm.option_groups.map((g) => [g.name, g.required, g.max, g.options.map((o) => o.name + ':' + o.price).join('|')]), [['Sauce', true, 1, 'Buffalo:0|BBQ:0|Honey garlic:0.75']]);
      check('admin: no page errors', aerrs, []);
      await actx.close();
    }
  } catch (e) { fail++; console.log('FAIL  test crashed: ' + (e.stack || e)); }
  finally { if (br) await br.close(); srv.kill(); }
  console.log(`\noptions tests: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
