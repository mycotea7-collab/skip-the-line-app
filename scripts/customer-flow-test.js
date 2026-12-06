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
  } catch (e) { fail++; console.log('FAIL  flow error: ' + (e.stack || e)); }
  await br.close(); srv.kill(); fs.rmSync(tmp, { recursive: true, force: true });
  console.log(`----\n${pass} passed, ${fail} failed`); process.exit(fail ? 1 : 0);
})();
