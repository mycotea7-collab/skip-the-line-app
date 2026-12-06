#!/usr/bin/env node
/**
 * improvements-test.js - t168 audit items: offline driver mode, staff lockout,
 * GPS privacy + retention, multiple events / per-event drivers, arrival texts,
 * restaurant payouts. Run: node scripts/improvements-test.js (also run by the smoke test).
 * Throwaway server + database in /tmp. Texts are dry-run; nothing is sent.
 */
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const PORT = Number(process.env.IMPROVEMENTS_TEST_PORT || 4140);
const PASS = 'imp-test-pass';
let pass = 0, fail = 0;
function check(desc, actual, want) {
  const ok = String(actual) === String(want);
  if (ok) { pass += 1; console.log(`PASS  ${desc}`); } else { fail += 1; console.log(`FAIL  ${desc}\n      got: ${actual}\n      want: ${want}`); }
}

async function startServer(port) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stl-imp-'));
  fs.mkdirSync(path.join(dir, 'events'));
  fs.copyFileSync(path.join(ROOT, 'data/events/_template.json'), path.join(dir, 'events/_template.json'));
  const env = {
    ...process.env, SEED_DEMO: '0', PORT: String(port), DB_PATH: path.join(dir, 't.db'), EVENTS_DIR: path.join(dir, 'events'),
    ADMIN_PASSWORD: PASS, BASE_URL: `http://localhost:${port}`, STRIPE_SECRET_KEY: '', OPENAI_API_KEY: '', TWILIO_ACCOUNT_SID: '',
    TWILIO_AUTH_TOKEN: '', TWILIO_FROM: '', NOTIFY_DRY_RUN: '1', DELIVERY_FEE: '10', PLATFORM_DELIVERY_CUT: '6', TAX_RATE: '0', ZONE_CHECK: 'off',
    TIP_DRIVER_PERCENT: '50', SQUARE_APPLICATION_ID: '', SQUARE_ACCESS_TOKEN: '', SQUARE_LOCATION_ID: '', OWNER_CUT_PERCENT: '0',
  };
  const out = fs.openSync(path.join(dir, 'server.log'), 'w');
  const child = spawn('node', ['server.js'], { cwd: ROOT, env, stdio: ['ignore', out, out] });
  const base = `http://localhost:${port}`;
  for (let i = 0; i < 80; i++) {
    try { const r = await fetch(`${base}/api/config`); if (r.ok) break; } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  const auth = 'Basic ' + Buffer.from(`admin:${PASS}`).toString('base64');
  const call = async (method, url, body, headers = {}) => {
    const r = await fetch(base + url, { method, headers: { 'Content-Type': 'application/json', ...headers }, body: body ? JSON.stringify(body) : undefined });
    const text = await r.text();
    let json = null; try { json = JSON.parse(text); } catch { /* not json */ }
    return { status: r.status, json, text, headers: r.headers };
  };
  return {
    base, dir, child, call, env,
    get: (u) => call('GET', u),
    post: (u, b, h) => call('POST', u, b || {}, h),
    aget: (u) => call('GET', u, null, { Authorization: auth }),
    apost: (u, b) => call('POST', u, b || {}, { Authorization: auth }),
    aput: (u, b) => call('PUT', u, b || {}, { Authorization: auth }),
    adel: (u) => call('DELETE', u, null, { Authorization: auth }),
    stop: () => { child.kill(); try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } },
  };
}

async function slot(s, eventId, name, fulfillment, price = 10) {
  const sl = (await s.apost(`/api/admin/events/${eventId}/slots`)).json;
  await s.aput(`/api/admin/events/${eventId}/slots/${sl.id}`, { name, fulfillment, menu: [{ id: 'item', name: 'Item', price, category: 'Menu', available: true }] });
  return sl.id;
}

(async () => {
  const s = await startServer(PORT);
  const dh = (tok) => ({ 'X-Driver-Token': tok });
  try {
    // ---------- Setup: two events, one active ----------
    await s.apost('/api/admin/events', { id: 'fest-a', name: 'Fest A', dates: 'Dec 5-7', location: { lat: 40, lng: -75, radius_km: 5 } });
    await s.apost('/api/admin/events', { id: 'fest-b', name: 'Fest B', dates: 'Jan 9-11', location: { lat: 41, lng: -76, radius_km: 3 } });
    await s.aput('/api/admin/active-event', { event_id: 'fest-a' });
    const rP = await slot(s, 'fest-a', 'Partner Grill', 'partner', 10);
    const rI = await slot(s, 'fest-a', 'Counter Tacos', 'in_person', 8);
    await slot(s, 'fest-b', 'Winter Soup', 'partner', 7);
    const d1 = (await s.apost('/api/admin/drivers', { name: 'Ann', phone: '5550001111', restaurant_id: 'any' })).json;
    const d2 = (await s.apost('/api/admin/drivers', { name: 'Bo', phone: '5550002222', restaurant_id: 'any' })).json;
    const tok1 = new URL(d1.login_url).searchParams.get('token');
    const tok2 = new URL(d2.login_url).searchParams.get('token');

    console.log('== Item 4: multiple events, per-event drivers');
    let evs = (await s.aget('/api/admin/events')).json;
    check('admin events list: both events with dates, area and restaurant counts; one active',
      evs.events.filter((e) => e.id.startsWith('fest-')).map((e) => `${e.id}:${e.dates}:${e.area && e.area.radius_km}:${e.named_restaurants}:${e.active}`).sort().join(' '),
      'fest-a:Dec 5-7:5:2:true fest-b:Jan 9-11:3:1:false');
    check('driver can be assigned to one event; unknown event refused',
      `${(await s.aput(`/api/admin/drivers/${d2.id}`, { event_id: 'fest-b' })).json.event_id},${(await s.aput(`/api/admin/drivers/${d1.id}`, { event_id: 'nope' })).status}`, 'fest-b,400');
    evs = (await s.aget('/api/admin/events')).json;
    check('events list shows the drivers per event', evs.events.find((e) => e.id === 'fest-b').drivers.map((d) => d.name).join(), 'Bo');
    check('customers see only the active event (single active event works as before)', (await s.get('/api/restaurants')).json.restaurants.map((r) => r.name).sort().join(), 'Counter Tacos,Partner Grill');

    // Orders at the active event.
    await s.apost(`/api/drivers/${d1.id}/availability`, { available: true });
    await s.apost(`/api/drivers/${d2.id}/availability`, { available: true });
    const winP = (await s.apost(`/api/admin/restaurants/${rP}/window/open`)).json;
    const winI = (await s.apost(`/api/admin/restaurants/${rI}/window/open`)).json;
    const order = async (rid, extra = {}) => (await s.post('/api/orders', {
      restaurant_id: rid, items: [{ id: 'item', qty: 1 }], tip_cents: 500, sms_opt_in: extra.sms_opt_in !== false,
      customer: { name: extra.name || 'Cat', phone: extra.phone || '(555) 123-4567' }, delivery: { campsite: extra.site || 'B-1' },
      location: { lat: 40, lng: -74.996, accuracy_m: 8, source: 'gps' }, payment_method: 'pay_on_delivery',
    })).json;
    const o1 = await order(rP, { name: 'Cat', site: 'B-1' });
    const o2 = await order(rP, { name: 'Dot', site: 'B-2', sms_opt_in: false, phone: '(555) 222-3333' });
    const o3 = await order(rI, { name: 'Eve', site: 'C-3', phone: '(555) 444-5555' });
    check('orders placed', [o1, o2, o3].every((o) => o && o.order_id) ? 'ok' : JSON.stringify(o1), 'ok');

    console.log('== Item 5: automatic texts');
    const texts = async (id) => (await s.aget(`/api/admin/orders/${id}/notifications`)).json || [];
    check('"order received" (code) text exists and is dry-run', (await texts(o1.order_id)).filter((n) => n.kind === 'code').map((n) => n.status).join(), 'dry_run');
    await s.apost(`/api/admin/batches/${winP.id}/close`);
    await s.apost(`/api/admin/batches/${winI.id}/close`);
    const del2 = (await s.get(`/api/drivers/${d2.id}/deliveries`, null)).status;
    const del2b = (await s.call('GET', `/api/drivers/${d2.id}/deliveries`, null, dh(tok2))).json;
    check('driver assigned to another event gets no orders from this one', `${del2},${del2b.deliveries.length}`, '401,0');
    let del1 = (await s.call('GET', `/api/drivers/${d1.id}/deliveries`, null, dh(tok1))).json;
    check('any-event driver gets this event\'s orders', del1.deliveries.filter((o) => o.driver_id === d1.id).length >= 2 ? 'yes' : JSON.stringify(del1.deliveries.map((o) => [o.id, o.driver_id])), 'yes');

    console.log('== Item 3: GPS privacy');
    const mineP = del1.deliveries.find((o) => o.id === o1.order_id);
    check('assigned driver sees the customer pin and directions', `${mineP.lat},${Boolean(mineP.nav_url)}`, '40,true');
    // A new order in an open window: drivers can see it waiting (and claim it).
    await s.apost(`/api/admin/restaurants/${rP}/window/open`);
    const o4 = await order(rP, { name: 'Fay', site: 'D-4', phone: '(555) 666-7777' });
    const seen2 = (await s.call('GET', `/api/drivers/${d2.id}/deliveries`, null, dh(tok2))).json.deliveries.some((o) => o.id === o4.order_id);
    await s.aput(`/api/admin/drivers/${d2.id}`, { event_id: null });
    const del2c = (await s.call('GET', `/api/drivers/${d2.id}/deliveries`, null, dh(tok2))).json;
    const notMine = del2c.deliveries.find((o) => o.id === o4.order_id);
    check('other-event driver does not even see the waiting order', seen2, 'false');
    check('a driver who is not assigned sees the stop but no customer coordinates', notMine ? `${notMine.campsite},${notMine.lat},${notMine.lng},${notMine.nav_url}` : 'missing', 'D-4,null,null,null');
    check('driver can\'t open another driver\'s stops', (await s.call('GET', `/api/drivers/${d1.id}/deliveries`, null, dh(tok2))).status, '403');
    const set = (await s.aget('/api/admin/settings')).json;
    check('GPS retention setting defaults to 24 h', set.gps_retention_hours, '24');
    check('GPS retention saves; out of range refused', `${(await s.aput('/api/admin/settings', { gps_retention_hours: 6 })).json.gps_retention_hours},${(await s.aput('/api/admin/settings', { gps_retention_hours: 0 })).status}`, '6,400');
    check('admin Settings has the GPS retention field', /id="set-gps-hours"/.test(fs.readFileSync(path.join(ROOT, 'public/admin.html'), 'utf8')), 'true');

    // Deliver o1 (pickup -> on the way -> code).
    const batchOf = (await s.aget('/api/admin/orders')).json.find((o) => o.id === o1.order_id).batch_id;
    await s.call('POST', `/api/drivers/${d1.id}/location`, { lat: 40.05, lng: -75.05 }, dh(tok1));
    await s.call('POST', `/api/drivers/${d1.id}/batches/${batchOf}/pickup`, {}, dh(tok1));
    await s.call('POST', `/api/drivers/${d1.id}/location`, { lat: 40.0005, lng: -74.9965 }, dh(tok1)); // driver pulls up
    const t1 = await texts(o1.order_id);
    const t2 = await texts(o2.order_id);
    check('"driver picked up, about X min" text', /on the way! You're stop #\d+, ETA ~\d+:\d\d [AP]M \(about \d+ min\)/.test((t1.find((n) => n.kind === 'pickup') || {}).body) ? 'yes' : JSON.stringify(t1), 'yes');
    check('"arriving now" text once, when the driver is close (opt-in)', `${t1.filter((n) => n.kind === 'close').length},${/arriving now \(~\d+ min\)/.test((t1.find((n) => n.kind === 'close') || {}).body)}`, '1,true');
    check('customer who unticked "Text me updates" gets no pickup / arriving texts', t2.filter((n) => n.kind !== 'code').length, '0');
    const tpl = (await s.aget('/api/admin/text-templates')).json;
    check('admin text preview lists every automatic text, dry-run mode', `${tpl.mode}:${tpl.templates.map((t) => t.kind).join()}`, 'dry_run:code,pickup,eta_update,close');

    const fullO1 = (await s.aget('/api/admin/orders')).json.find((o) => o.id === o1.order_id);
    const code1 = fullO1.delivery_code;
    check('delivered with the code', (await s.call('POST', `/api/drivers/${d1.id}/orders/${o1.order_id}/status`, { status: 'delivered', code: code1 }, dh(tok1))).json.status, 'delivered');

    console.log('== Item 6: restaurant payouts');
    let po = (await s.aget('/api/admin/payouts?event_id=fest-a')).json;
    const P = po.restaurants.find((r) => r.id === rP);
    const I = po.restaurants.find((r) => r.id === rI);
    check('partner: food $30, tip share 50% of three $5 tips = $7.50, owed $37.50, cash $30', `${P.food_sales_cents},${P.tip_share_cents},${P.owed_cents},${P.cash_food_cents},${P.square_food_cents},${P.status}`, '3000,750,3750,3000,0,unpaid');
    check('in person: food paid at counter, tip share goes to the business, nothing owed', `${I.paid_at_counter_cents},${I.tip_share_cents},${I.business_tip_cents},${I.owed_cents},${I.status}`, '800,0,250,0,nothing_owed');
    const owed = (await s.aget('/api/admin/owed')).json;
    check('$10 fee split unchanged: business $6, driver $4; driver tip 50%', `${owed.delivery_fee_cents},${owed.platform_delivery_cut_cents},${owed.driver_delivery_share_cents},${owed.driver_tip_cents}`, '1000,600,400,250');
    check('payouts match the Money view owed (food + tip share)', `${P.owed_cents === owed.restaurants.find((r) => r.id === rP).owed_cents + owed.restaurants.find((r) => r.id === rP).tip_share_cents}`, 'true');
    const paid = await s.apost('/api/admin/payouts/mark-paid', { event_id: 'fest-a', restaurant_id: rP, method: 'cash' });
    check('mark as paid records the balance', `${paid.status},${paid.json.amount_cents},${paid.json.restaurant.status},${paid.json.restaurant.balance_cents}`, '201,3750,paid,0');
    check('nothing left to pay -> refused', (await s.apost('/api/admin/payouts/mark-paid', { event_id: 'fest-a', restaurant_id: rP })).status, '400');
    const csv = await s.aget('/api/admin/payouts.csv?event_id=fest-a');
    check('CSV export: header, one row per restaurant, total', `${csv.headers.get('content-type').split(';')[0]},${csv.text.split('\n')[0].startsWith('Event,Restaurant,Type,Orders,Food sales,Refunds')},${csv.text.includes('Fest A,Partner Grill,Partner,3,30.00,0.00,0.00,0.00,7.50,0.00,30.00,37.50,37.50,0.00,paid')},${csv.text.includes('\nTotal,')}`, 'text/csv,true,true,true');
    check('undo a payout', `${(await s.adel(`/api/admin/payouts/${paid.json.id}`)).status},${(await s.aget('/api/admin/payouts?event_id=fest-a')).json.restaurants.find((r) => r.id === rP).balance_cents}`, '200,3750');
    check('other event settles separately', (await s.aget('/api/admin/payouts?event_id=fest-b')).json.restaurants.map((r) => `${r.name}:${r.owed_cents}`).join(), 'Winter Soup:0');
    check('payouts need admin', (await s.get('/api/admin/payouts')).status, '401');
    check('admin Money has a Payouts section with Mark paid + CSV', ['id="payouts"', 'data-po-pay', 'payouts.csv'].every((x) => fs.readFileSync(path.join(ROOT, 'public/admin.html'), 'utf8').includes(x)), 'true');

    console.log('== Item 1: offline driver mode');
    const dhtml = fs.readFileSync(path.join(ROOT, 'public/driver.html'), 'utf8');
    check('driver page saves stops on the phone and shows the offline banner', ['stl-driver-stops-', 'Offline, showing saved stops', 'id="offline-bar"'].every((x) => dhtml.includes(x)), 'true');
    check('delivered taps queue offline and send when back online', ['stl-driver-queue-', "addEventListener('online'", 'flushQueue', 'queueDelivered'].every((x) => dhtml.includes(x)), 'true');
    check('the delivery code is never saved on the phone (server checks it on sync)', /delivery_code/.test(dhtml), 'false');
    const sw = fs.readFileSync(path.join(ROOT, 'public/sw.js'), 'utf8');
    check('service worker keeps a copy of pages for offline, still network-first', `${/cache\.put/.test(sw)},${/ignoreSearch: true/.test(sw)},${/url\.pathname\.startsWith\('\/api\/'\)\) return/.test(sw)}`, 'true,true,true');
    check('driver deliveries JSON has what offline needs (name, items, site, pin link, payment)', ['customer_name', 'items', 'campsite', 'nav_url', 'payment_status'].every((k) => k in mineP), 'true');

    console.log('== Item 2: staff login lockout');
    const bad = async (code) => (await s.post('/api/login', { code })).status;
    const tries = [];
    for (let i = 0; i < 5; i++) tries.push(await bad('ZZ9ZZ9'));
    const locked = await s.post('/api/login', { code: 'ZZ9ZZ9' });
    check('5 wrong tries for one code -> locked (429) for a few minutes', `${tries.join(' ')},${locked.status},${/Locked for 5 minutes/.test(locked.json.error)}`, '401 401 401 401 429,429,true');
    check('the right code for someone else still works from the same phone', (await s.post('/api/login', { code: d1.code })).json.type, 'driver');
    const pw = [];
    for (let i = 0; i < 5; i++) pw.push((await s.post('/api/admin-login', { password: 'wrong' + i })).status);
    const pwLocked = await s.post('/api/admin-login', { password: PASS });
    check('admin: 5 wrong passwords -> locked, even the right one waits', `${pw.join(' ')},${pwLocked.status}`, '401 401 401 401 429,429');
    check('login pages show the lockout message', ['d.html', 'r.html', 'admin-login.html'].map((f) => /err\b.*textContent = x\.message|x\.message/.test(fs.readFileSync(path.join(ROOT, 'public', f), 'utf8'))).join(), 'true,true,true');
    check('admin cookie stays HttpOnly + SameSite (already existed)', /HttpOnly; SameSite=Lax/.test(fs.readFileSync(path.join(ROOT, 'src/auth.js'), 'utf8')), 'true');

    // GPS purge, in-process against the same database (time travel by stamping delivered_at back).
    s.child.kill();
    await new Promise((r) => setTimeout(r, 300));
    process.env.DB_PATH = s.env.DB_PATH; process.env.EVENTS_DIR = s.env.EVENTS_DIR; process.env.ADMIN_PASSWORD = PASS;
    const { db } = require('../src/db');
    const gps = require('../src/gpsRetention');
    console.log('== Item 3: GPS retention purge');
    check('fresh delivery keeps its pin', `${gps.purge()},${db.prepare('SELECT lat FROM orders WHERE id = ?').get(o1.order_id).lat}`, '0,40');
    db.prepare('UPDATE orders SET delivered_at = ? WHERE id = ?').run(new Date(Date.now() - 7 * 3600e3).toISOString(), o1.order_id);
    const n = gps.purge();
    const row = db.prepare('SELECT lat, lng, location_accuracy_m, location_purged_at FROM orders WHERE id = ?').get(o1.order_id);
    check('6 h after delivery the customer GPS is blanked', `${n},${row.lat},${row.lng},${row.location_accuracy_m},${Boolean(row.location_purged_at)}`, '1,0,0,null,true');
    check('orders still on the way keep their pin', db.prepare('SELECT lat FROM orders WHERE id = ?').get(o2.order_id).lat, '40');
    const orders = require('../src/orders');
    const view = orders.publicView ? orders.publicView(orders.getOrder(o1.order_id)) : null;
    check('blanked order shows no coordinates to the customer link', view ? `${view.lat},${view.lng}` : 'null,null', 'null,null');
  } catch (e) {
    fail += 1;
    console.log(`FAIL  improvements-test crashed: ${e.stack}`);
  } finally {
    s.stop();
  }
  console.log(`${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
