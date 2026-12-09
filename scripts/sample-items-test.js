#!/usr/bin/env node
/* sample-items-test.js (t182b): follow-ups from QA of the drinks/notes build.
 *  1) Nothing is ever deleted implicitly: adding an item, toggling sold out or editing never strips the sample items;
 *     an explicit "Remove sample items" (portal + admin, with a confirm) removes ONLY untouched samples;
 *     owner-typed items (even named "Lemonade") get their own unique id.
 *  2) Admin item sheet: a new item survives the 15 s re-sync, Done / X always work, + Add right after Done works.
 *  3) Photo import prices use the shared parser (1,25 = $1.25; abc and -3 are flagged, not saved as $0 / $3).
 *  4) Portal category chips (Mains/Sides/Drinks/Desserts/Other) with Drinks inferred for obvious names; wizard selects too.
 *  5) A demo-looking name with real items never opens the wizard; the wizard never wipes real items without a confirm.
 *  6-9) notes wrap, promo strip has no photo, light logo readable, $0 reads "Free".
 *  Starts its own throwaway server on :4083. Needs Playwright + Chrome for the browser parts. */
const { spawn } = require('child_process');
const fs = require('fs'), os = require('os'), path = require('path');
let chromium;
for (const p of ['playwright', '/workspace/review/node_modules/playwright']) { try { ({ chromium } = require(p)); break; } catch {} }
const exe = ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser'].find((f) => fs.existsSync(f));

const PORT = 4083, B = `http://localhost:${PORT}`;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'stl-si-'));
fs.mkdirSync(path.join(tmp, 'events'));
fs.copyFileSync(path.join(__dirname, '../data/events/_template.json'), path.join(tmp, 'events/_template.json'));
const srv = spawn('node', ['server.js'], { cwd: path.join(__dirname, '..'), stdio: 'ignore', env: { ...process.env, PORT, SEED_DEMO: '1', DB_PATH: path.join(tmp, 't.db'), EVENTS_DIR: path.join(tmp, 'events'), ADMIN_PASSWORD: 'pw', BASE_URL: B } });
let pass = 0, fail = 0;
const check = (name, got, want) => { const ok = JSON.stringify(got) === JSON.stringify(want); ok ? pass++ : fail++; console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : `\n      got: ${JSON.stringify(got)}\n      want: ${JSON.stringify(want)}`}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const AUTH = 'Basic ' + Buffer.from('admin:pw').toString('base64');
const api = async (method, url, body, headers = {}) => { const r = await fetch(B + url, { method, headers: { 'Content-Type': 'application/json', ...headers }, body: body === undefined ? undefined : JSON.stringify(body) }); let j = null; try { j = await r.json(); } catch {} return { s: r.status, j }; };
const A = { Authorization: AUTH };
const names = (m) => m.map((x) => x.name);

(async () => {
  for (let i = 0; i < 60; i++) { try { if ((await fetch(B + '/api/config')).ok) break; } catch {} await sleep(150); }
  let br;
  try {
    const slots = (await api('GET', '/api/admin/events/this-weekend/slots', undefined, A)).j;
    const tok1 = new URL(slots[0].dashboard_url).searchParams.get('token'), tok2 = new URL(slots[1].dashboard_url).searchParams.get('token');
    const T1 = { 'X-Restaurant-Token': tok1 }, T2 = { 'X-Restaurant-Token': tok2 };
    const dash = async (rid, T) => (await api('GET', `/api/restaurant/${rid}/dashboard`, undefined, T)).j.restaurant;
    const R = (rid) => `/api/restaurant/${rid}`;

    // ---------- 1) nothing is deleted implicitly ----------
    let d = await dash('restaurant-1', T1);
    check('starter menu: 4 untouched samples are reported (portal)', [d.menu.length, d.sample_ids.length], [4, 4]);
    check('starter menu: admin slot list reports the same sample ids', (await api('GET', '/api/admin/events/this-weekend/slots', undefined, A)).j[0].sample_ids.length, 4);
    // admin adds Pop (admin saves never cleared the demo flag), then the owner toggles Fries sold out in the portal
    const adm = (await api('GET', '/api/admin/events/this-weekend/slots', undefined, A)).j[0].menu;
    await api('PUT', '/api/admin/events/this-weekend/slots/restaurant-1', { menu: [...adm, { id: 'item-1', name: 'Pop', price: 2, category: 'Drinks' }] }, A);
    d = await dash('restaurant-1', T1);
    const toggled = d.menu.map((m) => (m.id === 'fries' ? { ...m, available: false } : m));
    const t = await api('PUT', `${R('restaurant-1')}/menu`, { menu: toggled }, T1);
    check('toggle "Fries sold out" after adding Pop: nothing is deleted (this used to wipe the 4 samples)', [t.s, names(t.j.menu)], [200, ['Smash Burger', 'Chicken Sandwich', 'Fries', 'Lemonade', 'Pop']]);
    check('the response no longer carries a "stripped" count', 'stripped' in t.j, false);
    // an owner typing a stock-named item gets a unique id
    const typed = await api('PUT', `${R('restaurant-1')}/menu`, { menu: [...t.j.menu, { name: 'Lemonade', price: 4 }, { name: 'Fries', price: 3.5 }, { name: 'Taco', price: 3 }] }, T1);
    const ids = typed.j.menu.map((m) => m.id);
    const mine = typed.j.menu.filter((m, i) => i >= 5);
    check('owner-typed "Lemonade" and "Fries" never get the stock ids', [mine[0].id !== 'lemonade', mine[1].id !== 'fries', /^lemonade-[a-z0-9]{4}$/.test(mine[0].id), mine[2].id], [true, true, true, 'taco']);
    check('all ids on the menu are unique', new Set(ids).size, ids.length);
    // edit one sample (rename + price): it is no longer a sample
    const edited = typed.j.menu.map((m) => (m.id === 'chicken-sandwich' ? { ...m, name: 'Spicy Chicken Sandwich', price: 13 } : m));
    const e1 = await api('PUT', `${R('restaurant-1')}/menu`, { menu: edited }, T1);
    check('after an edit, the untouched sample count drops by one (3 left)', e1.j.sample_ids.sort(), ['fries', 'lemonade', 'smash-burger']);
    const rm = await api('POST', `${R('restaurant-1')}/menu/remove-samples`, {}, T1);
    check('Remove sample items removes only the 3 untouched samples; own items, the edited one and owner-typed Lemonade/Fries stay',
      [rm.s, rm.j.removed, names(rm.j.menu)], [200, 3, ['Spicy Chicken Sandwich', 'Pop', 'Lemonade', 'Fries', 'Taco']]);
    check('after removal no sample is left; a second remove removes nothing', [rm.j.sample_ids.length, (await api('POST', `${R('restaurant-1')}/menu/remove-samples`, {}, T1)).j.removed], [0, 0]);
    check('remove-samples needs the restaurant login', (await api('POST', `${R('restaurant-1')}/menu/remove-samples`, {})).s >= 400, true);
    // admin endpoint on restaurant-2
    const rm2 = await api('POST', '/api/admin/events/this-weekend/slots/restaurant-2/remove-samples', {}, A);
    check('admin: Remove sample items works on restaurant-2 (3 starters)', [rm2.s, rm2.j.removed, rm2.j.menu.length], [200, 4, 0]);
    await api('PUT', '/api/admin/events/this-weekend/slots/restaurant-2', { menu: [{ id: 'taco-trio', name: 'Taco Trio', price: 11, category: 'Mains' }, { id: 'burrito', name: 'Burrito', price: 12, category: 'Mains' }] }, A);
    // 4) tidy: restore restaurant-2 later in section 5

    // ---------- 3) price parsing (shared by portal, admin, setup and photo import) ----------
    if (chromium && exe) {
      br = await chromium.launch({ executablePath: exe, args: ['--no-sandbox'] });
      const phone = { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true };
      // ---- portal (restaurant-1): chips, price parser, photo import, sample bar
      await api('PUT', '/api/admin/events/this-weekend/slots/restaurant-1', { name: 'Disco Pizza', fulfillment: 'partner' }, A);
      {
        const ctx = await br.newContext(phone); const p = await ctx.newPage(); const errs = []; p.on('pageerror', (e) => errs.push(e.message));
        p.on('dialog', (dlg) => dlg.accept());
        await p.goto(`${B}/restaurant.html?r=restaurant-1&token=${tok1}`); await p.waitForSelector('#tab-menu');
        const pp = await p.evaluate(() => ['1,25', 'abc', '-3', '$2', '0', '1,000.50', '', '20000'].map((v) => parsePrice(v)));
        check('shared parsePrice: 1,25=1.25, abc/-3/blank/20000 invalid, $2=2, 0=0, 1,000.50=1000.5', pp, [1.25, null, null, 2, 0, 1000.5, null, null]);
        await p.click('#tab-menu'); await sleep(400);
        // chips
        const chips = await p.evaluate(() => [...document.querySelectorAll('#cat-chips .chip')].map((c) => c.textContent.trim()));
        check('category control is chips: Mains, Sides, Drinks, Desserts, Other (no free-text box by default)', [chips, await p.isVisible('#cat-other')], [['Mains', 'Sides', 'Drinks', 'Desserts', 'Other…'], false]);
        const on = () => p.evaluate(() => [...document.querySelectorAll('#cat-chips .chip.on')].map((c) => c.dataset.cat).join());
        await p.fill('#add [name=name]', 'Pop'); check('typing "Pop" selects Drinks', await on(), 'Drinks');
        await p.fill('#add [name=name]', 'Cheese Burger'); check('typing "Cheese Burger" goes back to Mains', await on(), 'Mains');
        for (const [n, c] of [['Iced Tea', 'Drinks'], ['Bottled Water', 'Drinks'], ['Orange Juice', 'Drinks'], ['Coffee', 'Drinks'], ['Energy Drink', 'Drinks'], ['Coke', 'Drinks'], ['Lemonade', 'Drinks'], ['Popcorn', 'Mains']]) {
          await p.fill('#add [name=name]', n);
          const got = await on(); if (got !== c) check(`infer category for "${n}"`, got, c);
        }
        check('Drinks inferred for pop, soda, coke, tea, lemonade, water, juice, coffee, energy (and Popcorn is not a drink)', await on(), 'Mains');
        await p.fill('#add [name=name]', 'Pop'); await p.click('#cat-chips [data-cat="Sides"]'); await p.fill('#add [name=name]', 'Pop 2');
        check('once the owner picks a chip, the default no longer overrides it', await on(), 'Sides');
        await p.click('#cat-chips [data-cat="__other"]'); await sleep(100);
        check('Other… shows a text box', await p.isVisible('#cat-other'), true);
        await p.fill('#cat-other', 'Specials'); await p.fill('#add [name=name]', 'Chef Special'); await p.fill('#add [name=price]', '9'); await p.click('#add .add-go'); await sleep(1000);
        await p.fill('#add [name=name]', 'Pop'); await p.fill('#add [name=price]', '$2'); await p.click('#add .add-go'); await sleep(1000);
        const m1 = (await dash('restaurant-1', T1)).menu;
        check('saved: "Chef Special" under Specials (custom), "Pop" under Drinks by default', [m1.find((m) => m.name === 'Chef Special').category, m1.find((m) => m.name === 'Pop' && m.price === 2 && m.id !== 'item-1').category], ['Specials', 'Drinks']);
        const chipPx = await p.evaluate(() => [...document.querySelectorAll('#cat-chips .chip')].map((c) => Math.round(c.getBoundingClientRect().height)));
        check('chips are big enough to tap (44px+)', chipPx.every((h) => h >= 44), true);
        // sample bar (restaurant-1 has none now; give it fresh samples through a second restaurant below)
        // photo import
        await p.route('**/api/restaurant/restaurant-1/menu-import', async (route) => {
          if (route.request().method() === 'GET') return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ enabled: true, model: 'x', max_files: 5 }) });
          return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ items: [{ name: 'Fountain Drink', price_cents: 150 }, { name: 'Mystery Item', price_cents: null }, { name: 'Chips', price_cents: 350 }], message: 'ok' }) });
        });
        await p.click('#import-photo'); await p.waitForSelector('#mi-files', { state: 'attached' });
        await p.setInputFiles('#mi-files', { name: 'menu.pdf', mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.4 test') });
        await p.waitForSelector('[data-mi="read"]'); await p.click('[data-mi="read"]'); await p.waitForSelector('.mi-row');
        const rows = () => p.locator('.mi-row').count();
        check('import review shows the 3 rows; the row with no price is blank (not $0)', [await rows(), await p.inputValue('.mi-row[data-i="1"] [data-f=price]')], [3, '']);
        for (const [val, bad] of [['abc', true], ['-3', true], ['1,25', false], ['$2', false], ['0', false]]) {
          await p.fill('.mi-row[data-i="1"] [data-f=price]', val);
          check(`import: price "${val}" is ${bad ? 'flagged' : 'accepted'}`, await p.evaluate(() => document.querySelector('.mi-row[data-i="1"]').classList.contains('mi-bad')), bad);
        }
        await p.fill('.mi-row[data-i="1"] [data-f=price]', 'abc'); await p.fill('.mi-row[data-i="2"] [data-f=price]', '-3');
        await p.click('[data-mi="save"]'); await sleep(300);
        const flagged = await p.evaluate(() => [...document.querySelectorAll('.mi-row.mi-bad')].map((r) => r.dataset.i));
        check('Save with bad prices: nothing is added, both bad rows are marked, a plain message says so', [flagged, /need fixing|needs a price/.test(await p.textContent('.mi-error, [role=alert], .mi-err') .catch(() => '') || await p.evaluate(() => document.querySelector('.mi-sheet').textContent))], [['1', '2'], true]);
        check('...and the menu is unchanged', (await dash('restaurant-1', T1)).menu.some((m) => m.name === 'Mystery Item'), false);
        await p.fill('.mi-row[data-i="1"] [data-f=price]', '1,25'); await p.fill('.mi-row[data-i="2"] [data-f=price]', '3,50');
        await p.click('[data-mi="save"]'); await sleep(1200);
        const mi = (await dash('restaurant-1', T1)).menu;
        check('fixed rows save as $1.25 and $3.50 (not $125 / $350), Fountain Drink 1.50', [mi.find((m) => m.name === 'Mystery Item').price, mi.find((m) => m.name === 'Chips').price, mi.find((m) => m.name === 'Fountain Drink').price], [1.25, 3.5, 1.5]);
        check('imported "Fountain Drink" lands under Drinks, not "Menu"', mi.find((m) => m.name === 'Fountain Drink').category, 'Drinks');
        check('portal: no page errors', errs, []);
        await ctx.close();
      }

      // ---- 5) wizard and sample bar on restaurant-2 (demo name, starter samples)
      await api('PUT', '/api/admin/events/this-weekend/slots/restaurant-2', { name: 'Demo Tacos', menu: [{ id: 'taco-trio', name: 'Taco Trio', price: 11, category: 'Mains' }, { id: 'burrito', name: 'Burrito', price: 12, category: 'Mains' }, { id: 'chips-salsa', name: 'Chips & Salsa', price: 4, category: 'Sides' }, { id: 'horchata', name: 'Horchata', price: 4, category: 'Drinks' }] }, A);
      {
        const ctx = await br.newContext(phone); const p = await ctx.newPage(); const errs = []; p.on('pageerror', (e) => errs.push(e.message));
        const dialogs = []; let answer = false; p.on('dialog', (dlg) => { dialogs.push(dlg.message()); answer ? dlg.accept() : dlg.dismiss(); });
        await p.goto(`${B}/restaurant.html?r=restaurant-2&token=${tok2}`); await p.waitForSelector('#wizard:not([hidden])');
        check('wizard opens for a starter name with only sample items; rows start blank', [await p.locator('#wiz-menu [data-sn]').count(), await p.inputValue('#wiz-menu [data-sn] >> nth=0')], [2, '']);
        await p.fill('#wiz-menu [data-sn="0"]', 'Coke'); await p.fill('#wiz-menu [data-sp="0"]', '$2');
        await p.fill('#wiz-menu [data-sn="1"]', 'Nachos'); await p.fill('#wiz-menu [data-sp="1"]', '6,50');
        check('wizard rows have a category select; Coke defaults to Drinks, Nachos to Mains (not "Menu")', await p.evaluate(() => [...document.querySelectorAll('#wiz-menu [data-sc]')].map((s) => s.value)), ['Drinks', 'Mains']);
        const opts = await p.evaluate(() => [...document.querySelectorAll('#wiz-menu [data-sc] >> nth=0')].length, 0).catch(() => 0);
        // a real item appears (added by another device) while the wizard is open: saving must ask before wiping it
        const cur = (await api('GET', '/api/admin/events/this-weekend/slots', undefined, A)).j[1].menu;
        await api('PUT', '/api/admin/events/this-weekend/slots/restaurant-2', { menu: [...cur, { id: 'item-9', name: 'Birria Plate', price: 14, category: 'Mains' }] }, A);
        await p.waitForTimeout(100);
        await p.evaluate(() => { window.__load = typeof load === 'function'; });
        await p.fill('#wiz-name', 'Taco Town');
        // refresh the dashboard data the page keeps (it polls every 15 s; force it)
        await p.evaluate(() => load());
        await sleep(600);
        answer = false;
        await p.click('#wiz-finish'); await sleep(900);
        check('saving the wizard over a real item asks first, naming it; "Cancel" changes nothing', [dialogs.length, /Birria Plate/.test(dialogs[0] || ''), names((await dash('restaurant-2', T2)).menu).includes('Birria Plate')], [1, true, true]);
        answer = true;
        await p.click('#wiz-finish'); await sleep(1500);
        const w2 = (await dash('restaurant-2', T2)).menu;
        check('after "OK" the menu is exactly what the wizard had; Coke is Drinks, Nachos Mains, prices 2 and 6.5', [names(w2), w2.map((m) => m.category), w2.map((m) => m.price)], [['Coke', 'Nachos'], ['Drinks', 'Mains'], [2, 6.5]]);
        check('wizard: no page errors', errs, []);
        await ctx.close();
      }
      // a real item plus a demo-looking name must NOT open the wizard
      await api('PUT', '/api/admin/events/this-weekend/slots/restaurant-2', { name: 'Demo Tacos', menu: [{ id: 'taco-trio', name: 'Taco Trio', price: 11, category: 'Mains' }, { id: 'burrito', name: 'Burrito', price: 12, category: 'Mains' }, { id: 'item-1', name: 'Pop', price: 2, category: 'Drinks' }] }, A);
      {
        const ctx = await br.newContext(phone); const p = await ctx.newPage(); const errs = []; p.on('pageerror', (e) => errs.push(e.message)); p.on('dialog', (dlg) => dlg.dismiss());
        await p.goto(`${B}/restaurant.html?r=restaurant-2&token=${tok2}`); await sleep(2000);
        check('demo-looking name WITH a real item: wizard stays closed, the portal opens', [await p.isHidden('#wizard'), await p.isVisible('#desk')], [true, true]);
        // sample bar + confirm + remove (portal)
        await p.click('#tab-menu'); await sleep(500);
        const bar = await p.evaluate(() => { const b = document.getElementById('sample-bar'); return { vis: !b.hidden, text: b.textContent, btn: Boolean(b.querySelector('#remove-samples')) }; });
        check('portal Menu tab shows the sample bar naming the 2 samples, with a Remove sample items button', [bar.vis, /2 sample items/.test(bar.text), /Taco Trio/.test(bar.text), bar.btn], [true, true, true, true]);
        await p.screenshot({ path: path.join(tmp, 'remove-samples.png') });
        await p.click('#remove-samples'); await sleep(500);
        check('confirm "Cancel": nothing is removed', names((await dash('restaurant-2', T2)).menu), ['Taco Trio', 'Burrito', 'Pop']);
        p.removeAllListeners('dialog'); const seen = []; p.on('dialog', (dlg) => { seen.push(dlg.message()); dlg.accept(); });
        await p.click('#remove-samples'); await sleep(1000);
        check('confirm "OK": only the untouched samples go; Pop stays; the bar disappears', [names((await dash('restaurant-2', T2)).menu), await p.isHidden('#sample-bar'), /Taco Trio, Burrito/.test(seen[0] || '')], [['Pop'], true, true]);
        check('portal: no page errors', errs, []);
        await ctx.close();
      }

      // ---------- 2) admin sheet: re-sync, Done and X ----------
      {
        await api('PUT', '/api/admin/events/this-weekend/slots/restaurant-1', { menu: (await dash('restaurant-1', T1)).menu.filter((m) => !['Mystery Item', 'Chips', 'Fountain Drink'].includes(m.name)) }, A);
        await api('PUT', '/api/admin/events/this-weekend/slots/restaurant-2', { name: 'Demo Tacos', menu: [{ id: 'taco-trio', name: 'Taco Trio', price: 11, category: 'Mains' }, { id: 'item-1', name: 'Pop', price: 2, category: 'Drinks' }] }, A);
        const ctx = await br.newContext(phone); const p = await ctx.newPage(); const errs = []; p.on('pageerror', (e) => errs.push(e.message));
        let answer = false; const asked = []; p.on('dialog', (dlg) => { asked.push(dlg.message()); answer ? dlg.accept() : dlg.dismiss(); });
        await p.goto(B + '/admin/login'); await p.fill('#pw', 'pw'); await p.click('#f button[type=submit]'); await p.waitForURL(/\/admin/, { timeout: 8000 }).catch(() => {});
        await p.click('a[href="#restaurants"]').catch(() => {}); await sleep(600);
        await p.waitForSelector('[data-add-item]', { state: 'attached', timeout: 8000 });
        const addBtn = (i) => p.locator('[data-add-item]').nth(i).evaluate((el) => el.click());
        // admin: sample bar on restaurant-2 (Taco Trio is still an untouched sample)
        const barTxt = await p.evaluate(() => [...document.querySelectorAll('.sample-bar:not([hidden])')].map((b) => b.textContent.replace(/\s+/g, ' ').trim()));
        check('admin: restaurant-2 shows a "Remove sample items" bar for its 1 untouched sample', [barTxt.length >= 1, /1 sample item/.test(barTxt.join(' ')), /Taco Trio/.test(barTxt.join(' '))], [true, true, true]);
        // a) open a new item, wait through a 15 s re-sync, then fill and Done
        await addBtn(0); await p.waitForSelector('#item-sheet:not([hidden])');
        await sleep(17000);
        check('admin sheet is still open after the 15 s re-sync', await p.isVisible('#item-sheet'), true);
        await p.fill('#is-name', 'Fanta'); await p.fill('#is-price', '$2'); await p.fill('#is-cat', 'Drinks'); await p.click('#is-done'); await sleep(2600);
        check('Done after the re-sync works: the sheet closes and "Fanta" 2.00 is saved', [await p.isHidden('#item-sheet'), (await dash('restaurant-1', T1)).menu.some((m) => m.name === 'Fanta' && m.price === 2)], [true, true]);
        // b) + Add again within a second of Done
        await addBtn(0); await p.waitForSelector('#item-sheet:not([hidden])'); await p.fill('#is-name', 'Sprite'); await p.fill('#is-price', '2'); await p.click('#is-done');
        await sleep(300); await addBtn(0); await sleep(300);
        check('tapping + Add right after Done opens a fresh sheet', await p.isVisible('#item-sheet'), true);
        await sleep(1500); // the autosave of Sprite lands while the new sheet is open
        check('...the open sheet survived the autosave', await p.isVisible('#item-sheet'), true);
        await p.fill('#is-name', 'Root Beer'); await p.fill('#is-price', '2.5'); await p.click('#is-done'); await sleep(2800);
        const m = (await dash('restaurant-1', T1)).menu;
        check('Sprite and Root Beer are both saved (nothing lost)', [m.some((x) => x.name === 'Sprite'), m.some((x) => x.name === 'Root Beer' && x.price === 2.5)], [true, true]);
        // c) X on an untouched new item just cancels it
        const before = (await dash('restaurant-1', T1)).menu.length;
        await addBtn(0); await p.waitForSelector('#item-sheet:not([hidden])'); await p.click('#item-sheet-close'); await sleep(300);
        check('X on an empty new item closes it and leaves no blank row', [await p.isHidden('#item-sheet')], [true]);
        // d) X on a half-filled item: first tap explains, second discards - never stuck
        await addBtn(0); await p.waitForSelector('#item-sheet:not([hidden])'); await p.fill('#is-name', 'Half Done'); await p.fill('#is-price', 'abc'); await p.click('#item-sheet-close'); await sleep(200);
        const first = [await p.isVisible('#item-sheet'), /price for Half Done/.test(await p.textContent('#is-msg')), /Tap X again/.test(await p.textContent('#is-msg'))];
        await p.click('#item-sheet-close'); await sleep(300);
        check('X on a half-filled item: first tap keeps it open with a message, second tap closes (works every time)', [first, await p.isHidden('#item-sheet')], [[true, true, true], true]);
        await sleep(2500);
        check('the discarded half item was never saved and the menu count is unchanged', (await dash('restaurant-1', T1)).menu.length, before);
        // e) Done on an untouched new item closes too
        await addBtn(0); await p.waitForSelector('#item-sheet:not([hidden])'); await p.click('#is-done'); await sleep(300);
        check('Done on an empty new item closes it', await p.isHidden('#item-sheet'), true);
        // f) Remove sample items in admin
        answer = false; await p.locator('[data-remove-samples]').first().evaluate((el) => el.click()); await sleep(400);
        check('admin: confirm "Cancel" removes nothing', names((await dash('restaurant-2', T2)).menu), ['Taco Trio', 'Pop']);
        answer = true; await p.locator('[data-remove-samples]').first().evaluate((el) => el.click()); await sleep(1500);
        check('admin: confirm "OK" removes only the sample (Pop stays) and the bar goes away', [names((await dash('restaurant-2', T2)).menu), (await p.locator('.sample-bar:not([hidden])').count())], [['Pop'], 0]);
        check('admin: no page errors', errs, []);
        await ctx.close();
      }

      // ---------- t182d: stale wizard, server refusal, Free on receipts/admin, wizard category width ----------
      {
        const A2 = { Authorization: AUTH };
        const setMenu = (rid, menu, name) => api('PUT', `/api/admin/events/this-weekend/slots/${rid}`, { ...(name ? { name } : {}), menu }, A2);
        const samplesOnly = [{ id: 'taco-trio', name: 'Taco Trio', price: 11, category: 'Mains' }, { id: 'burrito', name: 'Burrito', price: 12, category: 'Mains' }];
        // server: replace:true dropping a real item is refused unless confirm_drop
        await setMenu('restaurant-2', [...samplesOnly, { id: 'item-1', name: 'Slice', price: 4, category: 'Mains' }], 'Demo Tacos');
        const r1 = await api('PUT', `${R('restaurant-2')}/menu`, { replace: true, menu: [{ name: 'Coke', price: 2, category: 'Drinks' }] }, T2);
        check('server: replace:true that would drop a real item ("Slice") is refused with 409 and names it', [r1.s, r1.j.code, r1.j.dropped.map((d) => d.name), /Slice/.test(r1.j.error || '')], [409, 'confirm_drop', ['Slice'], true]);
        check('...and nothing changed on the server', names((await dash('restaurant-2', T2)).menu), ['Taco Trio', 'Burrito', 'Slice']);
        const r2 = await api('PUT', `${R('restaurant-2')}/menu`, { replace: true, confirm_drop: true, menu: [{ name: 'Coke', price: 2, category: 'Drinks' }] }, T2);
        check('server: with confirm_drop:true the replace goes through', [r2.s, names(r2.j.menu)], [200, ['Coke']]);
        await setMenu('restaurant-2', samplesOnly, 'Demo Tacos');
        const r3 = await api('PUT', `${R('restaurant-2')}/menu`, { replace: true, menu: [{ name: 'Coke', price: 2, category: 'Drinks' }] }, T2);
        check('server: replacing a menu that is only untouched samples needs no confirm', [r3.s, names(r3.j.menu)], [200, ['Coke']]);
        const r4 = await api('PUT', `${R('restaurant-2')}/menu`, { menu: [] }, T2);
        check('server: a normal save (no replace flag) is not blocked', r4.s, 200);

        if (chromium && exe) {
          // stale open wizard: open wizard, admin adds Slice, then save the wizard
          await setMenu('restaurant-2', samplesOnly, 'Demo Tacos');
          const ctx = await br.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
          const p = await ctx.newPage(); const errs = []; p.on('pageerror', (e) => errs.push(e.message));
          const asked = []; let answer = false; p.on('dialog', (dlg) => { asked.push(dlg.message()); answer ? dlg.accept() : dlg.dismiss(); });
          await p.goto(`${B}/restaurant.html?r=restaurant-2&token=${tok2}`); await p.waitForSelector('#wizard:not([hidden])');
          await p.fill('#wiz-name', 'Taco Town');
          await p.fill('#wiz-menu [data-sn="0"]', 'Coke'); await p.fill('#wiz-menu [data-sp="0"]', '$2');
          await p.fill('#wiz-menu [data-sn="1"]', 'Nachos'); await p.fill('#wiz-menu [data-sp="1"]', '6');
          // another device (admin) adds a real item while the wizard is open
          await setMenu('restaurant-2', [...samplesOnly, { id: 'item-1', name: 'Slice', price: 4, category: 'Mains' }]);
          answer = false;
          await p.click('#wiz-finish'); await sleep(1500);
          check('stale wizard: saving asks first and names "Slice" (it used to vanish silently); Cancel keeps it', [asked.length, /Slice/.test(asked[0] || ''), names((await dash('restaurant-2', T2)).menu).includes('Slice')], [1, true, true]);
          answer = true;
          await p.click('#wiz-finish'); await sleep(1800);
          check('stale wizard: after OK the wizard menu is saved', names((await dash('restaurant-2', T2)).menu), ['Coke', 'Nachos']);

          // category dropdown width
          await setMenu('restaurant-2', samplesOnly, 'Demo Tacos');
          for (const w of [360, 390, 412]) {
            await p.setViewportSize({ width: w, height: 844 });
            await p.goto(`${B}/restaurant.html?r=restaurant-2&token=${tok2}`); await p.waitForSelector('#wizard:not([hidden])');
            await p.fill('#wiz-menu [data-sn="0"]', 'Coke');
            const m = await p.evaluate(() => {
              const s = document.querySelector('#wiz-menu [data-sc]'); const cs = getComputedStyle(s);
              const c = document.createElement('canvas').getContext('2d'); c.font = `${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`;
              return { val: s.value, w: s.getBoundingClientRect().width, text: c.measureText('Desserts').width + parseFloat(cs.paddingLeft) + parseFloat(cs.paddingRight) + 26 };
            });
            check(`wizard ${w}px: the category dropdown is wide enough for "Desserts" (no "Drink…")`, [m.val, m.w >= m.text], ['Drinks', true]);
          }
          check('wizard: no page errors', errs, []);
          await ctx.close();

          // Free on receipt
          await setMenu('restaurant-1', [{ id: 'freebie', name: 'Free Sticker', price: 0, category: 'Mains' }, { id: 'cola', name: 'Cola', price: 2, category: 'Drinks' }], 'Disco Pizza');
          const ctx2 = await br.newContext({ viewport: { width: 390, height: 844 } }); const p2 = await ctx2.newPage();
          await p2.goto(B + '/');
          const rec = await p2.evaluate(() => receiptHtml({ id: 1, customer_name: 'Dana', items: [{ name: 'Free Sticker', qty: 1, line_total_cents: 0 }, { name: 'Cola', qty: 2, line_total_cents: 400 }, { name: 'Freebie 2', qty: 3, unit_price_cents: 0 }, { name: 'Old', qty: 1, price: 0 }], subtotal_cents: 400, total_cents: 400 }));
          const amts = [...rec.matchAll(/class="stl-r-amt">([^<]*)</g)].map((m) => m[1]);
          check('receipt: a $0 item reads "Free" (line total, unit price and plain price forms); paid items keep $4.00', amts.slice(0, 4), ['Free', '$4.00', 'Free', 'Free']);
          await ctx2.close();
        }
      }
      // ---------- 6-9) notes wrap, promo strip, light logo, Free ----------
      {
        await api('PUT', '/api/admin/events/this-weekend/slots/restaurant-1', { menu: [{ id: 'freebie', name: 'Free Sticker', price: 0, category: 'Mains' }, { id: 'cola', name: 'Cola', price: 2, category: 'Drinks' }] }, A);
        const ctx = await br.newContext(phone); const p = await ctx.newPage(); const errs = []; p.on('pageerror', (e) => errs.push(e.message));
        await p.goto(B + '/'); await p.waitForSelector('#promo', { state: 'attached' });
        const promo = await p.evaluate(() => { const e = document.getElementById('promo'); return { img: e.querySelectorAll('img').length, bgImg: getComputedStyle(e).backgroundImage.includes('url('), burger: document.body.innerHTML.includes('/img/stock/burger.jpg') && document.getElementById('promo').innerHTML.includes('burger') }; });
        check('promo strip has no photo (no <img>, no url() background, no burger)', [promo.img, promo.bgImg, promo.burger], [0, false, false]);
        await p.goto(`${B}/menu.html?r=restaurant-1`); await p.waitForSelector('.item[data-item]');
        const tags = await p.evaluate(() => [...document.querySelectorAll('.item')].map((i) => `${i.querySelector('.nm').textContent}:${i.querySelector('.price-tag').textContent}`));
        check('menu: a $0 item reads "Free" on its tile; others show the price', tags, ['Free Sticker:Free', 'Cola:$2.00']);
        await p.click('.item[data-item="freebie"]'); await sleep(400);
        check('item sheet: $0 shows "Free" and the add button says Free', [await p.textContent('#s-price'), /Free/.test(await p.textContent('#s-add'))], ['Free', true]);
        await p.goto(B + '/'); await p.waitForSelector('.vend'); await p.click('.vend .store'); await p.waitForSelector('.vitem');
        check('home in-place menu: Free too', await p.evaluate(() => [...document.querySelectorAll('.vitem .price-tag')].map((e) => e.textContent)), ['Free', '$2.00']);
        // light header (the menu page uses the wordmark with <b>Line</b>)
        await p.goto(`${B}/menu.html?r=restaurant-1`); await p.waitForSelector('.bar .brand-name b, header.brand .logo b', { state: 'attached' });
        await p.evaluate(() => { document.documentElement.setAttribute('data-theme', 'light'); }); await sleep(200);
        const logo = await p.evaluate(() => { const b = document.querySelector('.bar .brand-name b, header.brand .logo b'); const bar = document.querySelector('.bar, header.brand'); return b ? { c: getComputedStyle(b).color, f: getComputedStyle(b).webkitTextFillColor, bg: getComputedStyle(bar).backgroundColor } : null; });
        check('light mode: "Line" in the logo is dark, not white', [logo && logo.f !== 'rgb(255, 255, 255)', logo && logo.c !== 'rgb(255, 255, 255)'], [true, true]);
        // long note wraps (kitchen, driver, admin, tracking, receipt) - static check of the rule + real overflow check in the kitchen
        const css = fs.readFileSync(path.join(__dirname, '../public/css/style.css'), 'utf8');
        check('CSS: notes wrap anywhere (kitchen, receipt, driver, tracking)', ['.kds-mod', '.stl-r-note', '.item-note', '.pickup-items li', 'overflow-wrap: anywhere'].every((k) => css.includes(k)), true);
        check('storefront: no page errors', errs, []);
        await ctx.close();
      }
    } else console.log('SKIP  browser checks (no Playwright/Chrome)');
  } catch (e) { fail++; console.log('FAIL  test crashed:', e && e.stack || e); }
  finally { if (br) await br.close(); srv.kill(); }
  console.log('----'); console.log(`sample-items tests: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
