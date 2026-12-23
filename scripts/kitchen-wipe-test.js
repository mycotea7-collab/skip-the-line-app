#!/usr/bin/env node
/**
 * t188: wipe a kitchen + stale restaurant name on the driver screen.
 *  A) Server: clearing a kitchen's name no longer leaves the old name on driver data;
 *     "Wipe kitchen" needs WIPE typed, resets the slot, replaces the kitchen login,
 *     takes drivers off the team, cancels undelivered orders, keeps delivered orders
 *     and totals, closes windows, and stays empty after a restart (demo seed).
 *  B) Browser: admin Wipe kitchen button + type-WIPE confirmation (phone size),
 *     customer home, kitchen login, driver screen, and the driver's offline saved stops.
 */
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');

const ROOT = path.join(__dirname, '..');
const PASS = 'wipe-test';
let pass = 0, fail = 0;
function check(name, got, want) {
  const g = JSON.stringify(got), w = JSON.stringify(want);
  if (g === w) { pass++; console.log('PASS ', name); } else { fail++; console.log('FAIL ', name, '\n      got: ', g, '\n      want:', w); }
}
const freePort = () => new Promise((res) => { const s = net.createServer(); s.listen(0, () => { const p = s.address().port; s.close(() => res(p)); }); });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function startServer(dir, seed = '1') {
  const port = await freePort();
  const child = spawn(process.execPath, ['server.js'], {
    cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, SEED_DEMO: seed, PORT: String(port), DB_PATH: path.join(dir, 't.db'), EVENTS_DIR: path.join(dir, 'events'), ADMIN_PASSWORD: PASS, BASE_URL: `http://localhost:${port}`, NOTIFY_DRY_RUN: '1' },
  });
  const base = `http://localhost:${port}`;
  for (let i = 0; i < 100; i++) { try { if ((await fetch(`${base}/api/config`)).ok) break; } catch { /* wait */ } await sleep(100); }
  const auth = 'Basic ' + Buffer.from(`admin:${PASS}`).toString('base64');
  const call = async (method, url, body, headers = {}) => {
    const r = await fetch(base + url, { method, headers: { 'Content-Type': 'application/json', ...headers }, body: body ? JSON.stringify(body) : undefined });
    const text = await r.text(); let json = null; try { json = JSON.parse(text); } catch { /* */ }
    return { status: r.status, json, text };
  };
  return {
    base, child, port, dir,
    get: (u, h) => call('GET', u, null, h),
    post: (u, b, h) => call('POST', u, b || {}, h),
    put: (u, b, h) => call('PUT', u, b || {}, h),
    aget: (u) => call('GET', u, null, { Authorization: auth }),
    apost: (u, b) => call('POST', u, b || {}, { Authorization: auth }),
    aput: (u, b) => call('PUT', u, b || {}, { Authorization: auth }),
    stop: () => new Promise((res) => { child.once('exit', res); child.kill(); }),
  };
}
const eventFile = (dir) => JSON.parse(fs.readFileSync(path.join(dir, 'events', 'this-weekend.json'), 'utf8'));
const slotOf = (dir, id) => eventFile(dir).restaurants.find((r) => r.id === id);

(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kitchen-wipe-'));
  fs.mkdirSync(path.join(dir, 'events'));
  let s = await startServer(dir, '1');
  let browser = null;
  try {
    const slots = async () => (await s.aget('/api/admin/events/this-weekend/slots')).json;
    const slotApi = async (id) => (await slots()).find((x) => x.id === id);
    const mkDriver = async (name, rid) => {
      const d = (await s.apost('/api/admin/drivers', { name, phone: '5550001111', restaurant_id: rid })).json;
      const tok = new URL(d.login_url, s.base).searchParams.get('token');
      await s.post(`/api/drivers/${d.id}/availability`, { available: true }, { 'X-Driver-Token': tok });
      return { ...d, tok, h: { 'X-Driver-Token': tok } };
    };
    const order = async (rid, name, item) => (await s.post('/api/orders', {
      restaurant_id: rid, items: [{ id: item, qty: 1 }], tip_cents: 200,
      customer: { name, phone: '(555) 300-1000' }, delivery: { campsite: 'C-1' },
      location: { lat: 39.63, lng: -79.95, accuracy_m: 8, source: 'gps' }, payment_method: 'pay_on_delivery',
    })).json;
    const adminOrders = async () => (await s.aget('/api/admin/orders')).json;
    const statusOf = async (id) => (await adminOrders()).find((o) => o.id === id).status;
    const driverData = async (d) => (await s.get(`/api/drivers/${d.id}/deliveries`, d.h)).json;
    const driverNames = async (d) => {
      const x = await driverData(d);
      return {
        deliveries: [...new Set((x.deliveries || []).map((o) => o.restaurant_name))],
        runs: [...new Set((x.runs || []).map((r) => r.restaurant_name))],
        next: x.next_pickup ? x.next_pickup.restaurant_name : null,
        team: x.driver.run_restaurant_id,
      };
    };
    const setupToken = (rid) => {
      const Database = require(path.join(ROOT, 'node_modules', 'better-sqlite3'));
      const db = new Database(path.join(dir, 't.db'), { readonly: true });
      const row = db.prepare('SELECT token FROM restaurant_tokens WHERE restaurant_id = ?').get(rid);
      db.close();
      return row && row.token;
    };

    console.log('== A: server');
    let sl = await slots();
    check('demo kitchens seeded (restaurant-1 Demo Grill)', sl.find((x) => x.id === 'restaurant-1').name, 'Demo Grill');
    await s.aput('/api/admin/events/this-weekend/slots/restaurant-1', { fulfillment: 'partner' });
    const d1 = await mkDriver('Ann', 'restaurant-1');
    let win = (await s.apost('/api/admin/restaurants/restaurant-1/window/open')).json;
    const o1 = await order('restaurant-1', 'Cat', 'smash-burger');
    const o2 = await order('restaurant-1', 'Dot', 'fries');
    await s.apost(`/api/admin/batches/${win.id}/close`);
    let n = await driverNames(d1);
    check('driver sees the kitchen name before any change', n.deliveries, ['Demo Grill']);

    // Rename works as before (current name shown).
    await s.aput('/api/admin/events/this-weekend/slots/restaurant-1', { name: 'Gilligans' });
    n = await driverNames(d1);
    check('rename in admin: driver sees the new name', [n.deliveries, n.runs], [['Gilligans'], ['Gilligans']]);

    // Clear the name + logo through the kitchen setup link (admin refuses a blank name).
    const adminBlank = await s.aput('/api/admin/events/this-weekend/slots/restaurant-1', { name: '' });
    const tok1 = setupToken('restaurant-1');
    const cleared = await s.put('/api/setup', { token: tok1, name: '', logo_text: '', image: '' });
    check('name cleared (setup link accepts a blank name)', [adminBlank.status, cleared.status, slotOf(dir, 'restaurant-1').name], [400, 200, '']);
    n = await driverNames(d1);
    check('BUG: after the name is cleared, driver data no longer carries the old name', [n.deliveries, n.runs, n.next === 'Gilligans' || n.next === 'Demo Grill'], [[''], [''], false]);
    const cust = (await s.get(`/api/orders/${o1.order_id}?token=${o1.token}`)).json;
    check('customer tracking does not show the old name after clearing', ['Gilligans', 'Demo Grill'].includes(cust && cust.restaurant_name), false);

    // Put a name back for the wipe checks.
    await s.aput('/api/admin/events/this-weekend/slots/restaurant-1', { name: 'Gilligans', image: '' });

    // Deliver one order so we can check history is kept.
    const all = await adminOrders();
    const batch = all.find((o) => o.id === o1.order_id).batch_id;
    await s.post(`/api/drivers/${d1.id}/batches/${batch}/pickup`, {}, d1.h);
    const code1 = (await adminOrders()).find((o) => o.id === o1.order_id).delivery_code;
    const del = await s.post(`/api/drivers/${d1.id}/orders/${o1.order_id}/status`, { status: 'delivered', code: code1 }, d1.h);
    check('one order delivered before the wipe', [del.status, await statusOf(o1.order_id)], [200, 'delivered']);
    const totalsBefore = (await s.aget('/api/admin/payouts')).json;

    const codeBefore = (await slotApi('restaurant-1')).code;
    const noConfirm = await s.apost('/api/admin/events/this-weekend/slots/restaurant-1/wipe', {});
    const badConfirm = await s.apost('/api/admin/events/this-weekend/slots/restaurant-1/wipe', { confirm: 'yes' });
    const noAuth = await s.post('/api/admin/events/this-weekend/slots/restaurant-1/wipe', { confirm: 'WIPE' });
    check('wipe refused without WIPE typed, and without admin sign-in', [noConfirm.status, badConfirm.status, noAuth.status === 401, (await slotApi('restaurant-1')).name], [400, 400, true, 'Gilligans']);

    const w = await s.apost('/api/admin/events/this-weekend/slots/restaurant-1/wipe', { confirm: 'WIPE' });
    check('wipe succeeds and reports what it did', [w.status, w.json.wiped, w.json.old_name, w.json.canceled_orders, w.json.drivers_removed_from_team], [200, true, 'Gilligans', [o2.order_id], 1]);
    const f = slotOf(dir, 'restaurant-1');
    check('slot reset: no name, logo, tagline, menu, pin; marked wiped; id kept', [f.id, f.name, f.logo_text || '', f.tagline || '', (f.menu || []).length, f.image || '', f.lat ?? null, Boolean(f.wiped)], ['restaurant-1', '', '', '', 0, '', null, true]);
    const s1 = await slotApi('restaurant-1');
    check('admin list shows the slot empty and wiped', [s1.name, s1.listed, s1.items, s1.wiped, s1.window_open], ['', false, 0, true, false]);
    check('kitchen login code replaced', s1.code !== codeBefore && Boolean(s1.code), true);
    const oldLogin = await s.post('/api/login', { code: codeBefore });
    check('old kitchen login code no longer works', oldLogin.status >= 400, true);
    const oldSetup = await s.get(`/api/setup?token=${encodeURIComponent(tok1)}`);
    check('old kitchen setup link no longer works', oldSetup.status >= 400, true);
    check('undelivered order canceled, delivered order kept', [await statusOf(o2.order_id), await statusOf(o1.order_id)], ['cancelled', 'delivered']);
    const dd = await driverData(d1);
    check('driver taken off the team', dd.driver.run_restaurant_id, null);
    check('driver has no active stops for the wiped kitchen', (dd.deliveries || []).filter((o) => !['delivered', 'cancelled'].includes(o.status)).length, 0);
    check('driver data never shows the wiped name', JSON.stringify(dd).includes('Gilligans'), false);
    const home = (await s.get('/api/restaurants')).json;
    check('customer home no longer lists the wiped kitchen', (home.restaurants || []).some((r) => r.id === 'restaurant-1'), false);
    const totalsAfter = (await s.aget('/api/admin/payouts')).json;
    const deliveredKept = (await adminOrders()).filter((o) => o.status === 'delivered').length;
    check('delivered orders stay for the records', deliveredKept, 1);
    check('payouts endpoint still answers after the wipe', Boolean(totalsAfter) && typeof totalsAfter === 'object' && Boolean(totalsBefore), true);
    const Database = require(path.join(ROOT, 'node_modules', 'better-sqlite3'));
    const db = new Database(path.join(dir, 't.db'), { readonly: true });
    const fk = db.pragma('foreign_key_check');
    const orphanBatch = db.prepare('SELECT COUNT(*) AS n FROM orders o LEFT JOIN batches b ON b.id = o.batch_id WHERE o.batch_id IS NOT NULL AND b.id IS NULL').get().n;
    const openB = db.prepare("SELECT COUNT(*) AS n FROM batches WHERE restaurant_id = 'restaurant-1' AND status IN ('upcoming','open','cooking','ready','out')").get().n;
    db.close();
    check('no orphaned rows; no open windows left for the wiped kitchen', [fk.length, orphanBatch, openB], [0, 0, 0]);

    // Restart with demo seed on: wiped slot stays empty.
    await s.stop();
    s = await startServer(dir, '1');
    const f2 = slotOf(dir, 'restaurant-1');
    check('after a restart the wiped kitchen stays empty (demo seed does not refill it)', [f2.name, (f2.menu || []).length], ['', 0]);

    // New kitchen takes the slot (t189: reuse in same event must stay isolated from wiped kitchen).
    await s.aput('/api/admin/events/this-weekend/slots/restaurant-1', {
      name: 'River City Ribs',
      menu: [{ id: 'rib-plate', name: 'Rib Plate', price: 22.00, category: 'BBQ', available: true }],
    });
    const reusedSlot = slotOf(dir, 'restaurant-1');
    check('typing a new name reuses the slot for the next kitchen', [reusedSlot.name, Boolean(reusedSlot.wiped), (await slotApi('restaurant-1')).wiped], ['River City Ribs', false, false]);
    check('reused slot keeps wiped_at cutoff and wipe_history', [Boolean(reusedSlot.wiped_at), Array.isArray(reusedSlot.wipe_history) && reusedSlot.wipe_history.length >= 1], [true, true]);

    // New kitchen portal dashboard/sales/tips must start completely empty (0 old orders, 0 old batch pills).
    const newTok = new URL((await slotApi('restaurant-1')).setup_url).searchParams.get('token');
    const newDash = (await s.get(`/api/restaurant/restaurant-1/dashboard?token=${encodeURIComponent(newTok)}`)).json;
    const newSales = (await s.get(`/api/restaurant/restaurant-1/sales?token=${encodeURIComponent(newTok)}`)).json;
    check('reused kitchen dashboard has 0 old batches and 0 old tips', [(newDash.slots || []).length, newDash.tips ? newDash.tips.earned_cents : -1], [0, 0]);
    check('reused kitchen sales starts at 0 orders / $0', [newSales.total.orders, newSales.total.food_cents], [0, 0]);
    const oldBatchAttempt = await s.post(`/api/restaurant/restaurant-1/batches/${batch}/ready?token=${encodeURIComponent(newTok)}`);
    const oldOrderAttempt = await s.post(`/api/restaurant/restaurant-1/orders/${o1.order_id}/cancel?token=${encodeURIComponent(newTok)}`);
    check('reused kitchen cannot touch pre-wipe batch or order (404)', [oldBatchAttempt.status, oldOrderAttempt.status], [404, 404]);

    // Place and deliver a new order at River City Ribs.
    const winNew = (await s.apost('/api/admin/restaurants/restaurant-1/window/open')).json;
    const oNew = await order('restaurant-1', 'Dana', 'rib-plate');
    await s.apost(`/api/admin/batches/${winNew.id}/close`);
    await s.post(`/api/drivers/${d1.id}/batches/${winNew.id}/pickup`, {}, d1.h);
    const codeNew = (await adminOrders()).find((o) => o.id === oNew.order_id).delivery_code;
    await s.post(`/api/drivers/${d1.id}/orders/${oNew.order_id}/status`, { status: 'delivered', code: codeNew }, d1.h);

    // Reused kitchen dashboard shows ONLY the new batch & new order.
    const newDashAfter = (await s.get(`/api/restaurant/restaurant-1/dashboard?token=${encodeURIComponent(newTok)}`)).json;
    check('reused kitchen dashboard shows only post-wipe batch and order', [newDashAfter.slots.length, newDashAfter.slots[0].orders.map((o) => o.id)], [1, [oNew.order_id]]);

    // Admin order history keeps historical name on pre-wipe delivered order and new name on post-wipe order.
    const ordersAfterReuse = await adminOrders();
    const preWipeOrd = ordersAfterReuse.find((o) => o.id === o1.order_id);
    const postWipeOrd = ordersAfterReuse.find((o) => o.id === oNew.order_id);
    check('admin orders keep old kitchen name on pre-wipe order and new name on post-wipe order', [preWipeOrd && preWipeOrd.restaurant_name, postWipeOrd && postWipeOrd.restaurant_name], ['Gilligans', 'River City Ribs']);

    // Payouts keep old wiped kitchen and new kitchen in separate rows (not merged!).
    const payoutsAfterReuse = (await s.aget('/api/admin/payouts')).json;
    const gillRow = payoutsAfterReuse.restaurants.find((r) => r.name === 'Gilligans');
    const ribRow = payoutsAfterReuse.restaurants.find((r) => r.name === 'River City Ribs');
    check('payouts keep old wiped kitchen separate from new kitchen in reused slot', [
      Boolean(gillRow), Boolean(ribRow),
      gillRow ? gillRow.orders : -1, ribRow ? ribRow.orders : -1,
      gillRow ? gillRow.food_sales_cents : -1, ribRow ? ribRow.food_sales_cents : -1,
    ], [true, true, 1, 1, preWipeOrd.subtotal_cents, postWipeOrd.subtotal_cents]);
    // Can mark old wiped kitchen paid independently without marking the new kitchen paid.
    const payOld = await s.apost('/api/admin/payouts/mark-paid', { event_id: 'this-weekend', restaurant_id: gillRow.id });
    const payoutsAfterPayOld = (await s.aget('/api/admin/payouts')).json;
    check('marking pre-wipe kitchen paid leaves new kitchen balance untouched', [
      payOld.status,
      payoutsAfterPayOld.restaurants.find((r) => r.id === gillRow.id).balance_cents,
      payoutsAfterPayOld.restaurants.find((r) => r.id === ribRow.id).balance_cents > 0,
    ], [201, 0, true]);

    // Admin /owed and /tips also keep old and new kitchens separate.
    const owedAfterReuse = (await s.aget('/api/admin/owed')).json;
    const tipsAfterReuse = (await s.aget('/api/admin/tips?event_id=this-weekend')).json;
    check('admin /owed keeps wiped kitchen and new kitchen separate', [
      Boolean(owedAfterReuse.restaurants.find((r) => r.name === 'Gilligans')),
      Boolean(owedAfterReuse.restaurants.find((r) => r.name === 'River City Ribs')),
    ], [true, true]);
    check('admin /tips keeps wiped kitchen and new kitchen separate', [
      Boolean(tipsAfterReuse.restaurants.find((r) => r.restaurant_name === 'Gilligans')),
      Boolean(tipsAfterReuse.restaurants.find((r) => r.restaurant_name === 'River City Ribs')),
    ], [true, true]);

    // Wipe the same slot a SECOND time in the same event!
    const wipe2 = await s.apost('/api/admin/events/this-weekend/slots/restaurant-1/wipe', { confirm: 'WIPE' });
    check('second wipe of the same slot succeeds', [wipe2.status, wipe2.json.wiped, wipe2.json.old_name], [200, true, 'River City Ribs']);
    const payoutsAfterWipe2 = (await s.aget('/api/admin/payouts')).json;
    check('second wipe preserves both previous kitchens as separate payout rows', [
      Boolean(payoutsAfterWipe2.restaurants.find((r) => r.name === 'Gilligans')),
      Boolean(payoutsAfterWipe2.restaurants.find((r) => r.name === 'River City Ribs')),
    ], [true, true]);
    await s.aput('/api/admin/events/this-weekend/slots/restaurant-1', { name: 'Third Kitchen' });
    const thirdTok = new URL((await slotApi('restaurant-1')).setup_url).searchParams.get('token');
    const thirdDash = (await s.get(`/api/restaurant/restaurant-1/dashboard?token=${encodeURIComponent(thirdTok)}`)).json;
    check('third kitchen in twice-wiped slot starts completely fresh', [(thirdDash.slots || []).length, thirdDash.tips.earned_cents], [0, 0]);

    console.log('== B: browser, phone size');
    let chromium = null;
    for (const p of ['playwright', '/workspace/review/node_modules/playwright']) { try { ({ chromium } = require(p)); break; } catch { /* */ } }
    const exe = ['/usr/bin/google-chrome', '/usr/bin/chromium'].find((p) => fs.existsSync(p));
    if (!chromium || !exe) {
      console.log('SKIP  browser checks (Playwright / Chrome not installed)');
    } else {
      // restaurant-2 (Demo Tacos) gets a driver, one delivered order (for Delivered today check), and one live order.
      const d2 = await mkDriver('Ben', 'restaurant-2');
      const win2Done = (await s.apost('/api/admin/restaurants/restaurant-2/window/open')).json;
      const tDone = await order('restaurant-2', 'Carl', 'taco-trio');
      await s.apost(`/api/admin/batches/${win2Done.id}/close`);
      await s.post(`/api/drivers/${d2.id}/batches/${win2Done.id}/pickup`, {}, d2.h);
      const codeDone2 = (await adminOrders()).find((o) => o.id === tDone.order_id).delivery_code;
      await s.post(`/api/drivers/${d2.id}/orders/${tDone.order_id}/status`, { status: 'delivered', code: codeDone2 }, d2.h);
      const win2 = (await s.apost('/api/admin/restaurants/restaurant-2/window/open')).json;
      const t1 = await order('restaurant-2', 'Eve', 'taco-trio');
      await s.apost(`/api/admin/batches/${win2.id}/close`);
      check('driver 2 sees Demo Tacos', (await driverNames(d2)).deliveries, ['Demo Tacos']);

      browser = await chromium.launch({ executablePath: exe });
      const phone = { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 };

      // Driver page online, saved stops cached.
      const dctx = await browser.newContext(phone);
      const dp = await dctx.newPage();
      const derrs = [];
      dp.on('pageerror', (e) => derrs.push(e.message));
      await dp.goto(`${s.base}/driver.html?token=${d2.tok}`, { waitUntil: 'networkidle' });
      await dp.waitForTimeout(2500);
      check('driver screen shows Demo Tacos before the wipe', (await dp.locator('body').innerText()).includes('Demo Tacos'), true);

      // Admin page: button and confirmation.
      const actx = await browser.newContext({ ...phone, httpCredentials: { username: 'admin', password: PASS } });
      const ap = await actx.newPage();
      const aerrs = [];
      ap.on('pageerror', (e) => aerrs.push(e.message));
      await ap.goto(`${s.base}/admin/login`, { waitUntil: 'networkidle' });
      await ap.fill('#pw', PASS);
      await ap.click('#f button[type=submit]');
      await ap.waitForURL(/\/admin(?!\/login)/, { timeout: 8000 }).catch(() => {});
      await ap.goto(`${s.base}/admin#restaurants`, { waitUntil: 'networkidle' });
      await ap.waitForTimeout(1500);
      await ap.waitForTimeout(1500);
      const card = ap.locator('.rest-card[data-rid="restaurant-2"]');
      const openCard = async () => {
        if (!(await wipeBtn.isVisible().catch(() => false))) { await card.locator('[data-toggle-card]').click().catch(() => {}); await ap.waitForTimeout(600); }
      };
      const wipeBtn = ap.locator('button[data-wipe="restaurant-2"]');
      check('admin: Wipe kitchen button on the restaurant card', await wipeBtn.count(), 1);
      await openCard();
      await wipeBtn.scrollIntoViewIfNeeded().catch(() => {});
      await wipeBtn.click();
      await ap.waitForTimeout(400);
      const dlgText = await ap.locator('#wipe-dialog').innerText();
      check('admin: confirmation lists what is wiped and asks to type WIPE', [/Demo Tacos/.test(dlgText), /Type\s+WIPE/.test(dlgText), /canceled/.test(dlgText), /Delivered orders, payouts and totals stay/.test(dlgText)], [true, true, true, true]);
      const dlgFit = await ap.evaluate(() => {
        const card = document.querySelector('.wipe-card');
        const cancel = document.getElementById('wipe-cancel').getBoundingClientRect();
        const go = document.getElementById('wipe-go').getBoundingClientRect();
        return {
          noScroll: card.scrollHeight <= card.clientHeight + 1,
          cancelVisible: cancel.bottom <= window.innerHeight && cancel.top >= 0,
          goVisible: go.bottom <= window.innerHeight && go.top >= 0,
        };
      });
      check('admin: iPhone 390x844 confirm dialog buttons sit above the fold with no scroll', [dlgFit.noScroll, dlgFit.cancelVisible, dlgFit.goVisible], [true, true, true]);
      check('admin: Wipe button disabled until WIPE is typed', await ap.locator('#wipe-go').isDisabled(), true);
      await ap.fill('#wipe-confirm', 'WIP');
      check('admin: still disabled after a partial word', await ap.locator('#wipe-go').isDisabled(), true);
      await ap.click('#wipe-cancel');
      check('admin: Cancel closes the dialog and nothing is wiped', [await ap.locator('#wipe-dialog').isHidden(), (await slotApi('restaurant-2')).name], [true, 'Demo Tacos']);
      await openCard();
      await wipeBtn.click();
      await ap.fill('#wipe-confirm', 'wipe');
      ap.once('dialog', (d) => d.accept());
      await ap.click('#wipe-go');
      await ap.waitForTimeout(2500);
      const s2 = await slotApi('restaurant-2');
      check('admin: typing WIPE wipes the kitchen', [s2.name, s2.items, s2.wiped], ['', 0, true]);
      check('admin: card shows the wiped hint', /wiped and empty/.test(await ap.locator('.rest-card[data-rid="restaurant-2"]').innerText()), true);
      check('admin: no page errors', aerrs, []);

      // Driver refreshes (10 s poll) and no longer sees the name or the stops.
      await dp.waitForTimeout(11000);
      await dp.locator('#jobs details summary').click().catch(() => {});
      await dp.waitForTimeout(300);
      const dtext = await dp.locator('body').innerText();
      const doneText = await dp.locator('#jobs details').innerText().catch(() => '');
      check('driver screen after the wipe: old kitchen name gone', dtext.includes('Demo Tacos'), false);
      check('driver Delivered today after wipe: no double middot and earnings intact', [doneText.includes('· ·'), /Your earnings/.test(doneText)], [false, true]);
      check('driver screen after the wipe: canceled stop no longer active', await dp.locator('#jobs .stopcard').count(), 0);
      const saved = await dp.evaluate((id) => localStorage.getItem(`stl-driver-stops-${id}`) || '', d2.id);
      check('driver offline saved stops updated: old kitchen name gone from the phone', saved.includes('Demo Tacos'), false);
      await dctx.setOffline(true);
      await dp.reload({ waitUntil: 'load' });
      await dp.waitForTimeout(2000);
      check('driver offline reload after the wipe: old kitchen name gone', (await dp.locator('body').innerText()).includes('Demo Tacos'), false);
      check('driver: no page errors', derrs, []);
      check('wiped kitchen order canceled', await statusOf(t1.order_id), 'cancelled');

      // Customer home.
      const cctx = await browser.newContext(phone);
      const cp = await cctx.newPage();
      await cp.goto(`${s.base}/`, { waitUntil: 'networkidle' });
      await cp.goto(`${s.base}/`, { waitUntil: 'networkidle' });
      await cp.waitForTimeout(1000);
      const ctext = await cp.locator('body').innerText();
      check('customer home: wiped kitchens not shown', /Demo Tacos|Gilligans/.test(ctext), false);
      await browser.close(); browser = null;
    }
  } catch (e) {
    fail++; console.log('FAIL  test crashed:', (e && e.stack) || e);
  } finally {
    if (browser) await browser.close();
    await s.stop();
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* */ }
  }
  console.log(`\nkitchen-wipe tests: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
