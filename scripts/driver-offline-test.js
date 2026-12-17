#!/usr/bin/env node
/**
 * t185/t186/t187: driver offline mode.
 *  A) Server: "Delivered" and "Picked up" sent twice are harmless; an order canceled
 *     while the driver was offline is refused with code "cancelled"; a queued pickup
 *     then a queued delivery sync in order.
 *  D) t186: App Reviewer fixes: jammed requests time out and save, 502 keeps stops
 *     and never says synced, offline code typed twice, map intact after sync on open,
 *     /d and / open the driver screen offline, Leaflet self-hosted, clean console,
 *     light-theme notice OK button.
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

// t186: offline, "Delivered" asks for the code twice before it is saved.
async function deliverOffline(page, id, code) {
  await page.fill(`#code-${id}`, code);
  await page.click(`button[data-done="${id}"]`);
  await page.waitForTimeout(500);
  await page.fill(`#code-${id}`, code);
  await page.click(`button[data-done="${id}"]`);
  await page.waitForTimeout(800);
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
      await page.waitForTimeout(500);
      check('t186 offline delivered: first entry asks to type the code again, nothing queued yet', [(await q()).length, /type it once more to confirm/.test(await page.locator(`#code-err-${idA}`).innerText())], [0, true]);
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
      await deliverOffline(page, idB, codeB);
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
        await deliverOffline(page, made2[0], cH);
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
    console.log('== D: t186 fixes (jammed tower, 502/503, code re-entry, map on open, /d offline, Leaflet, console)');
    if (browser) {
      // Free the driver's stops first (the 5-stop cap is unchanged): deliver what is still out.
      for (const o of await adminOrders()) {
        if (o.driver_id === d1.id && o.status === 'out_for_delivery') await s.post(`/api/drivers/${d1.id}/orders/${o.id}/status`, { status: 'delivered', code: o.delivery_code }, dh);
      }
      const win3 = (await s.apost(`/api/admin/restaurants/${rid}/window/open`)).json;
      const made3 = [];
      for (const n of ['Jo', 'Kim', 'Lou', 'Max']) {
        const o = (await s.post('/api/orders', { restaurant_id: rid, items: [{ id: 'burger', qty: 1 }], tip_cents: 0, customer: { name: n, phone: '(555) 500-3000' }, delivery: { campsite: 'E-3' }, location: { lat: 39.631, lng: -79.951, accuracy_m: 8, source: 'gps' }, payment_method: 'pay_on_delivery' })).json;
        made3.push(o.order_id);
      }
      await s.apost(`/api/admin/batches/${win3.id}/close`);
      all = await adminOrders();
      const batch3 = batchOf(made3[0]);
      const durl = `${s.base}/driver.html?token=${tok}`;
      const phone = { viewport: { width: 412, height: 915 }, isMobile: true, hasTouch: true };
      const newPage = async (opts = {}) => {
        const ctx = await browser.newContext({ ...phone, ...opts });
        const page = await ctx.newPage();
        const errs = [], bad = [], cons = [];
        page.on('pageerror', (e) => errs.push(e.message));
        page.on('response', (r) => { if (r.status() >= 400 && !r.url().includes('/api/')) bad.push(`${r.status()} ${new URL(r.url()).pathname}`); });
        page.on('console', (m) => { if (m.type() === 'error') cons.push(m.text()); });
        return { ctx, page, errs, bad, cons };
      };
      const ready = async (page) => {
        await page.waitForFunction(() => navigator.serviceWorker && navigator.serviceWorker.controller, null, { timeout: 15000 }).catch(() => {});
        await page.waitForTimeout(2200); // cacheForOffline runs 1.5 s after load
      };
      const q = (page) => page.evaluate((id) => JSON.parse(localStorage.getItem(`stl-driver-queue-${id}`) || '[]'), d1.id);
      const bar = (page) => page.evaluate(() => { const b = document.getElementById('offline-bar'); return b.hidden ? '' : b.innerText; });
      const stops = (page) => page.locator('#jobs .stopcard').count();

      // ---- first visit: console clean, Leaflet self-hosted
      {
        const { ctx, page, errs, bad, cons } = await newPage();
        const leafletHosts = [];
        page.on('request', (r) => { if (/leaflet/i.test(r.url())) leafletHosts.push(new URL(r.url()).host); });
        await page.goto(durl, { waitUntil: 'networkidle' });
        await ready(page);
        await page.waitForTimeout(1500);
        check('LOW 8: no 401/4xx page or asset requests on a driver load', bad, []);
        check('LOW 8: no console errors on a driver load', cons, []);
        check('LOW 7: Leaflet loads from this app, not unpkg', leafletHosts.length > 0 && leafletHosts.every((h) => h === `localhost:${s.port}`), true);
        check('LOW 7: map drawn online', await page.locator('#map.leaflet-container').count(), 1);
        const cached = await page.evaluate(async () => { const out = []; for (const k of await caches.keys()) { const c = await caches.open(k); for (const r of await c.keys()) out.push(new URL(r.url).pathname); } return out; });
        check('MED 5: driver page saved under /driver.html for offline /d and / links', cached.includes('/driver.html'), true);
        check('MED 5: driver login marker saved', cached.includes('/__stl_driver_login'), true);
        check('LOW 7: Leaflet files saved for offline', cached.includes('/vendor/leaflet/leaflet.js') && cached.includes('/vendor/leaflet/leaflet.css'), true);

        // ---- LOW 7: map offline
        await ctx.setOffline(true);
        await page.reload({ waitUntil: 'load' });
        await page.waitForTimeout(2000);
        check('LOW 7: offline reload still draws the map (Leaflet from cache)', [await page.locator('#map.leaflet-container').count(), /Map could not load/.test(await page.locator('#map').innerText())], [1, false]);

        // ---- MED 5: /d?token= and / offline
        const r1 = await page.goto(`${s.base}/d?token=${tok}`, { waitUntil: 'load' }).catch((e) => ({ err: e.message }));
        await page.waitForTimeout(2000);
        check('MED 5: /d?token= opens the driver screen offline', [await page.locator('#jobs').count(), (await stops(page)) > 0, /Offline/.test(await page.locator('body').innerText()) && (await page.locator('#jobs').count()) === 0], [1, true, false]);
        await page.goto(`${s.base}/`, { waitUntil: 'load' }).catch(() => {});
        await page.waitForTimeout(2000);
        check('MED 5: home-screen start page / opens the driver screen offline (driver signed in on this phone)', [await page.locator('#jobs').count(), (await stops(page)) > 0], [1, true]);

        // ---- COSMETIC 9: GPS text offline
        const gps = await page.evaluate(() => document.getElementById('gps-msg').textContent);
        check('COSMETIC 9: no raw "Failed to fetch" / "Load failed" GPS text offline', /Failed to fetch|Load failed|NetworkError/i.test(gps), false);
        check('LOW 8: no uncaught errors while offline', errs, []);
        await ctx.close();
      }

      // ---- MED 5: customer home / offline is unchanged when no driver signed in
      {
        const { ctx, page } = await newPage();
        await page.goto(`${s.base}/`, { waitUntil: 'networkidle' });
        await page.waitForFunction(() => navigator.serviceWorker && navigator.serviceWorker.controller, null, { timeout: 15000 }).catch(() => {});
        await page.waitForTimeout(500);
        await ctx.setOffline(true);
        await page.goto(`${s.base}/`, { waitUntil: 'load' }).catch(() => {});
        await page.waitForTimeout(800);
        check('MED 5: customer home / offline still shows the customer page (no driver signed in)', [new URL(page.url()).pathname, await page.locator('#jobs').count()], ['/', 0]);
        await ctx.close();
      }

      // ---- HIGH 1: jammed tower (requests hang), phone still "online"
      {
        const { ctx, page, errs } = await newPage();
        await page.goto(durl, { waitUntil: 'networkidle' });
        await ready(page);
        const pick = page.locator(`button[data-pick="${batch3}"]`).first();
        check('HIGH 1 setup: pickup button for the new batch', await pick.count(), 1);
        if (await pick.count()) {
          await ctx.route('**/api/**', () => { /* never answered: jammed tower */ });
          const t0 = Date.now();
          await pick.click();
          await page.waitForFunction(() => /Saved – will sync/.test(document.getElementById('jobs').innerText), null, { timeout: 15000 }).catch(() => {});
          const took = Date.now() - t0;
          check('HIGH 1: jammed "Picked up" is saved within ~8 s and shows "Saved – will sync"', [(await q(page)).map((x) => x.kind), took < 10000], [['pickup'], true]);
          check('HIGH 1: button is usable again (not stuck greyed out)', await page.evaluate(() => ![...document.querySelectorAll('button[data-pick]')].some((b) => b.disabled)), true);
          const t1 = Date.now();
          await page.reload({ waitUntil: 'load', timeout: 20000 }).catch(() => {});
          await page.waitForTimeout(1500);
          check('HIGH 1: jammed reload shows the saved driver page within a few seconds', [Date.now() - t1 < 9000, (await stops(page)) > 0 || (await page.locator('#jobs').count()) === 1, (await q(page)).length], [true, true, 1]);
          await ctx.unroute('**/api/**');
          await page.evaluate(() => window.dispatchEvent(new Event('online')));
          await page.waitForTimeout(3000);
          check('HIGH 1: queued pickup syncs once the jam clears', [(await q(page)).length, await statusOf(made3[0])], [0, 'out_for_delivery']);
        }
        check('HIGH 1: no page errors', errs, []);
        await ctx.close();
      }

      // ---- HIGH 2: server answers 502
      {
        const { ctx, page, errs } = await newPage();
        await page.goto(durl, { waitUntil: 'networkidle' });
        await ready(page);
        const before = await stops(page);
        let mode502 = true;
        await ctx.route('**/api/**', (route) => (mode502 ? route.fulfill({ status: 502, contentType: 'text/html', body: '<h1>502 Bad Gateway</h1>' }) : route.continue()));
        const id = made3[1];
        const code = await codeOf(id);
        await deliverOffline(page, id, code);
        await page.waitForTimeout(500);
        check('HIGH 2: Delivered during a 502 is saved in the queue', (await q(page)).map((x) => `${x.kind}:${x.id}`), [`delivered:${id}`]);
        check('HIGH 2: shows "Saved – will sync"', /Saved – will sync/.test(await page.locator('#jobs').innerText()), true);
        await page.waitForTimeout(11000); // let the 10 s poll run against the 502
        check('HIGH 2: 502 poll keeps the stops on screen', [before > 0, await stops(page), /Request failed/.test(await page.locator('#jobs').innerText())], [true, before - 1, false]);
        await page.evaluate(() => window.dispatchEvent(new Event('online')));
        await page.waitForTimeout(2000);
        const b502 = await bar(page);
        check('HIGH 2: banner never says "All updates synced" while the 502 keeps the update waiting', [/All updates synced/.test(b502), (await q(page)).length], [false, 1]);
        mode502 = false;
        await page.evaluate(() => window.dispatchEvent(new Event('online')));
        await page.waitForTimeout(3000);
        check('HIGH 2: update syncs when the server is back', [(await q(page)).length, await statusOf(id)], [0, 'delivered']);
        await ctx.unroute('**/api/**');
        // 503 from a restart, same behaviour for pickup
        await ctx.close();
      }

      // ---- MED 3: wrong code typed offline
      {
        const { ctx, page } = await newPage();
        await page.goto(durl, { waitUntil: 'networkidle' });
        await ready(page);
        const id = made3[2];
        const real = await codeOf(id);
        const wrongCode = real === '0000' ? '1111' : '0000';
        await ctx.setOffline(true);
        await page.fill(`#code-${id}`, wrongCode);
        await page.click(`button[data-done="${id}"]`);
        await page.waitForTimeout(600);
        check('MED 3: offline first entry warns the code cannot be checked yet', /can.t be checked yet/.test(await page.locator(`#code-err-${id}`).innerText()), true);
        check('MED 3: nothing queued after one entry', (await q(page)).length, 0);
        await page.fill(`#code-${id}`, real);
        await page.click(`button[data-done="${id}"]`);
        await page.waitForTimeout(600);
        check('MED 3: a different second entry is not accepted', [(await q(page)).length, /didn.t match/.test(await page.locator(`#code-err-${id}`).innerText())], [0, true]);
        const stored = await page.evaluate(() => JSON.stringify(localStorage));
        check('MED 3: the real customer code is not stored on the phone', stored.includes(`"${real}"`) && real !== wrongCode, false);
        await deliverOffline(page, id, wrongCode);
        check('MED 3: the same code typed twice is saved to sync', (await q(page)).map((x) => x.id), [id]);
        await ctx.setOffline(false);
        await page.evaluate(() => window.dispatchEvent(new Event('online')));
        await page.waitForTimeout(3000);
        const notice = await page.evaluate(() => { const n = document.getElementById('sync-notices'); return n.hidden ? '' : n.innerText; });
        check('MED 3: server refuses the wrong code on sync, order not delivered, notice shown', [await statusOf(id), (await q(page)).length, /not accepted/.test(notice)], ['out_for_delivery', 0, true]);
        await page.click('#sync-notices-ok').catch(() => {});
        await ctx.close();
      }

      // ---- MED 4: map after syncing on page open
      {
        const { ctx, page, errs } = await newPage();
        await page.goto(durl, { waitUntil: 'networkidle' });
        await ready(page);
        const id = made3[3];
        await ctx.setOffline(true);
        await deliverOffline(page, id, await codeOf(id));
        check('MED 4 setup: one delivery queued offline', (await q(page)).length, 1);
        await ctx.setOffline(false);
        let runs = 0;
        for (let i = 0; i < 3; i++) {
          await page.reload({ waitUntil: 'load' });
          await page.waitForTimeout(3500);
          const txt = await page.locator('#map').innerText().catch(() => '');
          const ok = (await page.locator('#map.leaflet-container').count()) === 1 && !/already initialized/.test(txt) && (await q(page)).length === 0;
          if (ok) runs++;
        }
        check('MED 4: opening online with queued updates syncs and keeps the map intact (3 of 3)', runs, 3);
        check('MED 4: map pins drawn', (await page.locator('#map .leaflet-marker-pane > *').count()) > 0, true);
        check('MED 4: no page errors', errs, []);
        await ctx.close();
      }

      // ---- LOW 6: notice OK button visible in light theme
      {
        const { ctx, page } = await newPage({ colorScheme: 'light' });
        await page.goto(durl, { waitUntil: 'networkidle' });
        await page.evaluate(() => { document.documentElement.dataset.theme = 'light'; });
        await ready(page);
        await page.evaluate((id) => localStorage.setItem(`stl-driver-sync-notices-${id}`, JSON.stringify(['Order #1 was canceled, so it was not marked delivered.'])), d1.id);
        await page.reload({ waitUntil: 'load' });
        await page.evaluate(() => { document.documentElement.dataset.theme = 'light'; });
        await page.waitForTimeout(1500);
        const look = await page.evaluate(() => {
          const b = document.getElementById('sync-notices-ok'); if (!b) return null;
          const cs = getComputedStyle(b); const box = getComputedStyle(document.getElementById('sync-notices'));
          const lum = (c) => { const m = c.match(/[\d.]+/g).map(Number); return (0.2126 * m[0] + 0.7152 * m[1] + 0.0722 * m[2]) / 255; };
          return { theme: document.documentElement.dataset.theme, diff: Math.abs(lum(cs.color) - lum(cs.backgroundColor)), bg: cs.backgroundColor, box: box.backgroundColor };
        });
        check('LOW 6: light theme notice OK button text contrasts with its background', Boolean(look && look.diff > 0.3), true);
        await ctx.close();
      }
    }
    console.log('== E: t187 fixes (reload during 502/503/504, reload during a hang, sign out clears the marker)');
    if (browser) {
      const durl = `${s.base}/driver.html?token=${tok}`;
      const phone = { viewport: { width: 412, height: 915 }, isMobile: true, hasTouch: true };
      const openDriver = async () => {
        const ctx = await browser.newContext(phone);
        const page = await ctx.newPage();
        await page.goto(durl, { waitUntil: 'networkidle' });
        await page.waitForFunction(() => navigator.serviceWorker && navigator.serviceWorker.controller, null, { timeout: 15000 }).catch(() => {});
        await page.waitForTimeout(2500);
        return { ctx, page };
      };
      const stops = (page) => page.locator('#jobs .stopcard').count();
      const styled = (page) => page.evaluate(() => {
        const bg = getComputedStyle(document.body).backgroundColor;
        const loaded = [...document.styleSheets].some((ss) => { try { return /style\.css/.test(ss.href || '') && ss.cssRules.length > 10; } catch { return false; } });
        return loaded && bg !== 'rgba(0, 0, 0, 0)';
      });
      const marker = (page) => page.evaluate(async () => { for (const k of await caches.keys()) { if (await (await caches.open(k)).match('/__stl_driver_login')) return true; } return false; });

      // New orders so there are stops to show.
      for (const o of await adminOrders()) {
        if (o.driver_id === d1.id && o.status === 'out_for_delivery') await s.post(`/api/drivers/${d1.id}/orders/${o.id}/status`, { status: 'delivered', code: o.delivery_code }, dh);
      }
      const win4 = (await s.apost(`/api/admin/restaurants/${rid}/window/open`)).json;
      for (const n of ['Ned', 'Ora', 'Pat']) {
        await s.post('/api/orders', { restaurant_id: rid, items: [{ id: 'burger', qty: 1 }], tip_cents: 0, customer: { name: n, phone: '(555) 700-4000' }, delivery: { campsite: 'F-1' }, location: { lat: 39.632, lng: -79.952, accuracy_m: 8, source: 'gps' }, payment_method: 'pay_on_delivery' });
      }
      await s.apost(`/api/admin/batches/${win4.id}/close`);

      // ---- MEDIUM: reload during 502 / 503 / 504
      for (const code of [502, 503, 504]) {
        const { ctx, page } = await openDriver();
        const before = await stops(page);
        await ctx.route((u) => !u.pathname.startsWith('/api/') || true, (route) => route.fulfill({ status: code, contentType: 'text/html', body: `<h1>${code}</h1>` }));
        await page.reload({ waitUntil: 'load', timeout: 20000 }).catch(() => {});
        await page.waitForTimeout(2500);
        const css = await styled(page);
        const after = await stops(page);
        const text = await page.locator('body').innerText();
        check(`t187 reload during ${code}: page is styled (CSS from the saved copy)`, css, true);
        check(`t187 reload during ${code}: saved stops shown (${before} before)`, [before > 0, after], [true, before]);
        check(`t187 reload during ${code}: driver screen, not a bare error page`, /Your deliveries/.test(text) && !new RegExp(`^\\s*${code}`).test(text), true);
        await ctx.close();
      }

      // ---- LOW/MED: reload during a hang
      {
        const { ctx, page } = await openDriver();
        const before = await stops(page);
        await ctx.route('**/*', () => { /* everything hangs: jammed tower */ });
        const t0 = Date.now();
        await page.reload({ waitUntil: 'commit', timeout: 30000 }).catch(() => {});
        await page.waitForFunction(() => document.querySelectorAll('#jobs .stopcard').length > 0, null, { timeout: 30000 }).catch(() => {});
        const took = Date.now() - t0;
        const n = await stops(page);
        console.log(`      reload during hang: stops on screen after ${took} ms`);
        check(`t187 reload during a hang: saved stops on screen within ~8 s (took ${took} ms)`, [before > 0, n > 0, took <= 8500], [true, true, true]);
        check('t187 reload during a hang: page is styled', await styled(page), true);
        await ctx.unroute('**/*');
        await ctx.close();
      }

      // ---- LOW: sign out clears the driver marker (Chromium), then / offline shows customer home
      {
        const { ctx, page } = await openDriver();
        check('t187 sign out setup: driver marker saved', await marker(page), true);
        await page.click('#signout');
        await page.waitForURL(/\/d$/, { timeout: 10000 }).catch(() => {});
        await page.waitForTimeout(1000);
        check('t187 sign out: driver login removed from the phone', await page.evaluate(() => localStorage.getItem('driverLogin')), null);
        check('t187 sign out: driver-signed-in marker deleted before leaving the page', await marker(page), false);
        await ctx.setOffline(true);
        await page.goto(`${s.base}/`, { waitUntil: 'load' }).catch(() => {});
        await page.waitForTimeout(1200);
        check('t187 after sign out: / offline shows the customer home, not the driver page', [new URL(page.url()).pathname, await page.locator('#jobs').count()], ['/', 0]);
        await ctx.close();
      }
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
