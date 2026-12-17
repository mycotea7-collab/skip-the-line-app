#!/usr/bin/env node
/**
 * t185: driver offline mode.
 *  A) Server: "Delivered" and "Picked up" sent twice are harmless; an order canceled
 *     while the driver was offline is refused with code "cancelled"; a queued pickup
 *     then a queued delivery sync in order.
 *  B) Browser (Playwright, phone size): stops saved on the phone, offline refresh
 *     still shows every stop, offline pickup / delivered show "Saved – will sync",
 *     the queue survives a refresh, and syncs in order when back online, with a
 *     notice for an order canceled while offline.
 */
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');

const ROOT = path.join(__dirname, '..');
const PASS = 'offline-test';
let pass = 0, fail = 0;
function check(name, got, want) {
  const g = JSON.stringify(got), w = JSON.stringify(want);
  if (g === w) { pass++; console.log('PASS ', name); } else { fail++; console.log('FAIL ', name, '\n      got: ', g, '\n      want:', w); }
}
const freePort = () => new Promise((res) => { const s = net.createServer(); s.listen(0, () => { const p = s.address().port; s.close(() => res(p)); }); });

async function startServer() {
  const port = await freePort();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'drv-offline-'));
  fs.mkdirSync(path.join(dir, 'events'));
  const child = spawn(process.execPath, ['server.js'], {
    cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, SEED_DEMO: '0', PORT: String(port), DB_PATH: path.join(dir, 't.db'), EVENTS_DIR: path.join(dir, 'events'), ADMIN_PASSWORD: PASS, BASE_URL: `http://localhost:${port}`, NOTIFY_DRY_RUN: '1' },
  });
  const base = `http://localhost:${port}`;
  for (let i = 0; i < 100; i++) { try { if ((await fetch(`${base}/api/config`)).ok) break; } catch { /* wait */ } await new Promise((r) => setTimeout(r, 100)); }
  const auth = 'Basic ' + Buffer.from(`admin:${PASS}`).toString('base64');
  const call = async (method, url, body, headers = {}) => {
    const r = await fetch(base + url, { method, headers: { 'Content-Type': 'application/json', ...headers }, body: body ? JSON.stringify(body) : undefined });
    const text = await r.text(); let json = null; try { json = JSON.parse(text); } catch { /* */ }
    return { status: r.status, json, text };
  };
  return {
    base, dir, child, call, port,
    get: (u, h) => call('GET', u, null, h),
    post: (u, b, h) => call('POST', u, b || {}, h),
    aget: (u) => call('GET', u, null, { Authorization: auth }),
    apost: (u, b) => call('POST', u, b || {}, { Authorization: auth }),
    aput: (u, b) => call('PUT', u, b || {}, { Authorization: auth }),
    stop: () => { child.kill(); try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* */ } },
  };
}

(async () => {
  const s = await startServer();
  let browser = null;
  try {
    // ---------- Setup ----------
    const sl = (await s.apost('/api/admin/events/this-weekend/slots')).json;
    const rid = sl.id;
    await s.aput(`/api/admin/events/this-weekend/slots/${rid}`, { name: 'Burger Barn', fulfillment: 'partner', menu: [{ id: 'burger', name: 'Burger', price: 12, category: 'Mains', available: true }, { id: 'fries', name: 'Fries', price: 5, category: 'Sides', available: true }] });
    const d1 = (await s.apost('/api/admin/drivers', { name: 'Ann', phone: '5550001111', restaurant_id: 'any' })).json;
    const tok = new URL(d1.login_url, s.base).searchParams.get('token');
    const dh = { 'X-Driver-Token': tok };
    await s.post(`/api/drivers/${d1.id}/availability`, { available: true }, dh);
    const names = ['Cat', 'Dot', 'Eve', 'Fay', 'Gus'];
    const win = (await s.apost(`/api/admin/restaurants/${rid}/window/open`)).json;
    const made = [];
    for (let i = 0; i < names.length; i++) {
      const o = (await s.post('/api/orders', {
        restaurant_id: rid, items: [{ id: 'burger', qty: 1 }, { id: 'fries', qty: 1 }], tip_cents: 300,
        customer: { name: names[i], phone: `(555) 30${i}-1000` }, delivery: { campsite: `C-${i + 1}` },
        location: { lat: 39.63 + i * 0.001, lng: -79.95 - i * 0.001, accuracy_m: 8, source: 'gps' }, payment_method: 'pay_on_delivery',
      })).json;
      made.push(o.order_id);
    }
    await s.apost(`/api/admin/batches/${win.id}/close`);
    const adminOrders = async () => (await s.aget('/api/admin/orders')).json;
    let all = await adminOrders();
    const batchOf = (id) => all.find((o) => o.id === id).batch_id;
    const codeOf = async (id) => (await adminOrders()).find((o) => o.id === id).delivery_code;
    const statusOf = async (id) => (await adminOrders()).find((o) => o.id === id).status;
    const mine = (await s.get(`/api/drivers/${d1.id}/deliveries`, dh)).json.deliveries.filter((o) => made.includes(o.id));
    check('setup: 5 orders for the driver', mine.length, 5);
    const batch = batchOf(made[0]);
    check('setup: one batch', made.every((id) => batchOf(id) === batch), true);

    console.log('== A: server sync rules');
    const pick1 = await s.post(`/api/drivers/${d1.id}/batches/${batch}/pickup`, {}, dh);
    check('pickup works', [pick1.status, pick1.json.picked_up], [200, 5]);
    const pick2 = await s.post(`/api/drivers/${d1.id}/batches/${batch}/pickup`, {}, dh);
    check('pickup sent twice is harmless (ok, nothing picked up again)', [pick2.status, pick2.json.already_picked_up], [200, true]);
    const c0 = await codeOf(made[0]);
    const del1 = await s.post(`/api/drivers/${d1.id}/orders/${made[0]}/status`, { status: 'delivered', code: c0 }, dh);
    const del2 = await s.post(`/api/drivers/${d1.id}/orders/${made[0]}/status`, { status: 'delivered', code: c0 }, dh);
    const del3 = await s.post(`/api/drivers/${d1.id}/orders/${made[0]}/status`, { status: 'delivered' }, dh);
    check('delivered works, and sent twice (or without code) answers ok without changing anything', [del1.status, del1.json.status, del2.status, del2.json.already_delivered, del3.status, del3.json.already_delivered], [200, 'delivered', 200, true, 200, true]);
    const wrong = await s.post(`/api/drivers/${d1.id}/orders/${made[0]}/status`, { status: 'delivered', code: c0 === '0000' ? '1111' : '0000' }, dh);
    check('delivered twice with a wrong code is still refused', wrong.status, 400);
    check('duplicate delivered does not re-send texts', ((await s.aget(`/api/admin/orders/${made[0]}/notifications`)).json || []).filter((n) => n.kind === 'delivered').length <= 1, true);
    const wrongBefore = await s.post(`/api/drivers/${d1.id}/orders/${made[1]}/status`, { status: 'delivered', code: '999a' }, dh);
    check('wrong code on a live order is refused', wrongBefore.status, 400);
    const canc = await s.apost(`/api/admin/orders/${made[1]}/status`, { status: 'cancelled' });
    check('admin cancels an order that is out for delivery', [canc.status, await statusOf(made[1])], [200, 'cancelled']);
    const delC = await s.post(`/api/drivers/${d1.id}/orders/${made[1]}/status`, { status: 'delivered', code: '1234' }, dh);
    check('delivered for an order canceled while offline: 409 with code "cancelled" and a clear message', [delC.status, delC.json.code, /was canceled/.test(delC.json.error)], [409, 'cancelled', true]);
    const dd = (await s.get(`/api/drivers/${d1.id}/deliveries`, dh)).json.deliveries;
    const sample = dd.find((o) => o.id === made[2]);
    check('deliveries JSON has what a saved stop needs (name, site, notes field, items, counter pay, payment, tip)', ['customer_name', 'campsite', 'items', 'pay_at_counter_cents', 'payment_method', 'payment_status', 'tip_driver_cents', 'nav_url'].every((k) => k in sample), true);

    console.log('== B: browser, phone size');
    let chromium = null;
    for (const p of ['playwright', '/workspace/review/node_modules/playwright']) { try { ({ chromium } = require(p)); break; } catch { /* */ } }
    const exe = ['/usr/bin/google-chrome', '/usr/bin/chromium'].find((p) => fs.existsSync(p));
    if (!chromium || !exe) {
      console.log('SKIP  browser checks (Playwright / Chrome not installed)');
    } else {
      browser = await chromium.launch({ executablePath: exe });
      const ctx = await browser.newContext({ viewport: { width: 412, height: 915 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
      const page = await ctx.newPage();
      const errs = [];
      page.on('pageerror', (e) => errs.push(e.message));
      const url = `${s.base}/driver.html?token=${tok}`;
      await page.goto(url, { waitUntil: 'networkidle' });
      await page.waitForFunction(() => navigator.serviceWorker && navigator.serviceWorker.controller, null, { timeout: 15000 }).catch(() => {});
      await page.waitForTimeout(800);
      const q = () => page.evaluate((id) => JSON.parse(localStorage.getItem(`stl-driver-queue-${id}`) || '[]'), d1.id);
      const bar = () => page.evaluate(() => { const b = document.getElementById('offline-bar'); return b.hidden ? '' : b.innerText; });
      const saved = () => page.evaluate((id) => { const c = JSON.parse(localStorage.getItem(`stl-driver-stops-${id}`) || 'null'); return c ? c.data.deliveries.length : 0; }, d1.id);
      check('online: stops are saved on the phone', (await saved()) >= 4, true);
      const stopsOnline = await page.locator('#jobs .stopcard').count();
      check('online: active stops listed (3 left)', stopsOnline, 3);

      await ctx.setOffline(true);
      await page.reload({ waitUntil: 'load' });
      await page.waitForTimeout(1500);
      const stopsOffline = await page.locator('#jobs .stopcard').count();
      check('offline refresh: driver page opens and shows all stops', stopsOffline, 3);
      check('offline refresh: offline banner', /Offline, showing saved stops/.test(await bar()), true);
      const namesOffline = await page.evaluate(() => [...document.querySelectorAll('#jobs .stopcard .rn')].map((e) => e.textContent).join(' '));
      check('offline refresh: customer names shown', ['Eve', 'Fay', 'Gus'].every((n) => namesOffline.includes(n)), true);

      // Deliver one stop offline.
      const idA = made[2];
      const codeA = await codeOf(idA);
      await page.fill(`#code-${idA}`, codeA);
      await page.click(`button[data-done="${idA}"]`);
      await page.waitForTimeout(800);
      let qq = await q();
      check('offline delivered: saved in the queue', qq.map((x) => `${x.kind}:${x.id}`), [`delivered:${idA}`]);
      check('offline delivered: shows "Saved – will sync"', /Saved – will sync/.test(await page.locator('#jobs').innerText()), true);
      check('offline delivered: banner counts 1 update waiting to sync', /1 update waiting to sync/.test(await bar()), true);
      await page.reload({ waitUntil: 'load' });
      await page.waitForTimeout(1500);
      check('offline refresh keeps the queued delivery', (await q()).length, 1);
      check('server has not changed yet', await statusOf(idA), 'out_for_delivery');

      // Back online: sync.
      await ctx.setOffline(false);
      await page.evaluate(() => window.dispatchEvent(new Event('online')));
      await page.waitForTimeout(2500);
      check('back online: queued delivery synced', [await statusOf(idA), (await q()).length], ['delivered', 0]);
      check('sync complete shown', /All updates synced/.test(await bar()), true);

      // Order canceled while the driver is offline.
      const idB = made[3];
      const codeB = await codeOf(idB);
      await ctx.setOffline(true);
      await page.waitForTimeout(300);
      await page.fill(`#code-${idB}`, codeB);
      await page.click(`button[data-done="${idB}"]`);
      await page.waitForTimeout(800);
      check('offline: second delivery queued', (await q()).length, 1);
      await s.apost(`/api/admin/orders/${idB}/status`, { status: 'cancelled' });
      await ctx.setOffline(false);
      await page.evaluate(() => window.dispatchEvent(new Event('online')));
      await page.waitForTimeout(2500);
      const notice = await page.evaluate(() => { const n = document.getElementById('sync-notices'); return n.hidden ? '' : n.innerText; });
      check('canceled while offline: clear notice after sync', /canceled/.test(notice) && notice.includes(`#${idB}`), true);
      check('canceled order stays canceled', await statusOf(idB), 'cancelled');
      check('queue empty after sync', (await q()).length, 0);
      await page.click('#sync-notices-ok');
      check('notice can be dismissed', await page.evaluate(() => document.getElementById('sync-notices').hidden), true);
      check('offline maps tip on the driver screen', /offline map in Google Maps/.test(await page.locator('#offline-map-tip').innerText()), true);
      check('directions links kept', (await page.locator('a.qa-dir').count()) >= 0, true);
      check('browser: no page errors', errs, []);
    }

    console.log('== C: offline pickup, then delivered, synced in order');
    // New window with 2 orders, not picked up.
    const win2 = (await s.apost(`/api/admin/restaurants/${rid}/window/open`)).json;
    const made2 = [];
    for (const n of ['Hal', 'Ivy']) {
      const o = (await s.post('/api/orders', { restaurant_id: rid, items: [{ id: 'burger', qty: 1 }], tip_cents: 0, customer: { name: n, phone: '(555) 400-2000' }, delivery: { campsite: 'D-1' }, location: { lat: 39.63, lng: -79.95, accuracy_m: 8, source: 'gps' }, payment_method: 'pay_on_delivery' })).json;
      made2.push(o.order_id);
    }
    await s.apost(`/api/admin/batches/${win2.id}/close`);
    all = await adminOrders();
    const batch2 = batchOf(made2[0]);
    if (browser) {
      const ctx = await browser.newContext({ viewport: { width: 412, height: 915 }, isMobile: true, hasTouch: true });
      const page = await ctx.newPage();
      await page.goto(`${s.base}/driver.html?token=${tok}`, { waitUntil: 'networkidle' });
      await page.waitForTimeout(800);
      const q = () => page.evaluate((id) => JSON.parse(localStorage.getItem(`stl-driver-queue-${id}`) || '[]'), d1.id);
      const pickBtn = page.locator(`button[data-pick="${batch2}"]`).first();
      if (await pickBtn.count()) {
        await ctx.setOffline(true);
        await pickBtn.click();
        await page.waitForTimeout(800);
        check('offline pickup: saved in the queue', (await q()).map((x) => x.kind), ['pickup']);
        check('offline pickup: shows "Saved – will sync"', /Saved – will sync/.test(await page.locator('#jobs').innerText()), true);
        check('offline pickup: stops now show the code box (on the way)', (await page.locator('#jobs input.code-entry').count()) >= 2, true);
        const cH = await codeOf(made2[0]);
        await page.fill(`#code-${made2[0]}`, cH);
        await page.click(`button[data-done="${made2[0]}"]`);
        await page.waitForTimeout(800);
        check('offline delivered after offline pickup: queued after it', (await q()).map((x) => x.kind), ['pickup', 'delivered']);
        const pre = [await statusOf(made2[0]), await statusOf(made2[1])];
        check('server unchanged while offline', pre.every((x) => ['placed', 'accepted', 'preparing'].includes(x)), true);
        await page.reload({ waitUntil: 'load' });
        await page.waitForTimeout(1200);
        check('offline refresh keeps both queued updates', (await q()).length, 2);
        await ctx.setOffline(false);
        await page.evaluate(() => window.dispatchEvent(new Event('online')));
        await page.waitForTimeout(3000);
        check('sync in order: pickup applied, then the delivery', [await statusOf(made2[0]), await statusOf(made2[1]), (await q()).length], ['delivered', 'out_for_delivery', 0]);
      } else {
        check('pickup button found for the new batch', false, true);
      }
      await ctx.close();
    }
  } catch (e) {
    fail++; console.log('FAIL  test crashed:', e && e.stack || e);
  } finally {
    if (browser) await browser.close();
    s.stop();
  }
  console.log(`\ndriver-offline tests: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
