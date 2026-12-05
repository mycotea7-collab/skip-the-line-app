#!/usr/bin/env node
/**
 * square-test.js - Square card payments, with Square's API MOCKED by scripts/fake-square.js.
 * Run: node scripts/square-test.js   (also run by npm run smoke)
 * Starts two throwaway servers (Square keys set / keys missing) with throwaway databases in /tmp.
 * Nothing here ever reaches the real Square or sends a text.
 */
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { startFakeSquare } = require('./fake-square');

const ROOT = path.join(__dirname, '..');
const BASE_PORT = Number(process.env.SQUARE_TEST_PORT || 4120);
const PASS = 'sq-test-pass';
const TOKEN = 'EAAA-test-secret-token';
let pass = 0, fail = 0;
function check(desc, actual, want) {
  const ok = String(actual).includes(String(want));
  if (ok) { pass += 1; console.log(`PASS  ${desc}`); } else { fail += 1; console.log(`FAIL  ${desc}\n      got: ${actual}\n      want: ${want}`); }
}

async function startServer(port, extraEnv) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stl-square-'));
  fs.mkdirSync(path.join(dir, 'events'));
  fs.copyFileSync(path.join(ROOT, 'data/events/_template.json'), path.join(dir, 'events/_template.json'));
  const env = {
    ...process.env, SEED_DEMO: '0', PORT: String(port), DB_PATH: path.join(dir, 't.db'), EVENTS_DIR: path.join(dir, 'events'),
    ADMIN_PASSWORD: PASS, BASE_URL: `http://localhost:${port}`, STRIPE_SECRET_KEY: '', OPENAI_API_KEY: '', TWILIO_ACCOUNT_SID: '',
    TWILIO_AUTH_TOKEN: '', TWILIO_FROM: '', NOTIFY_DRY_RUN: '1', DELIVERY_FEE: '10', TAX_RATE: '0', ZONE_CHECK: 'off',
    TIP_DRIVER_PERCENT: '50', SQUARE_APPLICATION_ID: '', SQUARE_ACCESS_TOKEN: '', SQUARE_LOCATION_ID: '', SQUARE_ENV: '', SQUARE_API_BASE: '',
    ...extraEnv,
  };
  const logFile = path.join(dir, 'server.log');
  const out = fs.openSync(logFile, 'w');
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
    return { status: r.status, json, text };
  };
  const s = {
    base, dir, logFile, child, call,
    get: (u) => call('GET', u),
    post: (u, b) => call('POST', u, b || {}),
    aget: (u) => call('GET', u, null, { Authorization: auth }),
    apost: (u, b) => call('POST', u, b || {}, { Authorization: auth }),
    aput: (u, b) => call('PUT', u, b || {}, { Authorization: auth }),
    log: () => fs.readFileSync(logFile, 'utf8'),
    stop: () => { child.kill(); try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } },
  };
  // One event, one open restaurant ("Square Grill", $10 burger), one driver on shift.
  await s.apost('/api/admin/events', { id: 'sq-weekend', name: 'Square Test Fest', dates: 'test', location: { lat: 40, lng: -75, radius_km: 5 } });
  await s.aput('/api/admin/active-event', { event_id: 'sq-weekend' });
  const slot = (await s.apost('/api/admin/events/sq-weekend/slots')).json;
  await s.aput(`/api/admin/events/sq-weekend/slots/${slot.id}`, { name: 'Square Grill', fulfillment: 'partner', menu: [{ id: 'burger', name: 'Burger', price: 10, category: 'Menu', available: true }] });
  const slots = (await s.aget('/api/admin/events/sq-weekend/slots')).json;
  s.rid = slot.id;
  s.rtoken = new URL(slots.find((x) => x.id === slot.id).setup_url, base).searchParams.get('token');
  const win = (await s.apost(`/api/admin/restaurants/${slot.id}/window/open`)).json;
  s.batch = win.id;
  const d = (await s.apost('/api/admin/drivers', { name: 'Sam Driver', phone: '5550001111', restaurant_id: 'any' })).json;
  s.driver = d.id;
  await s.apost(`/api/drivers/${d.id}/availability`, { available: true });
  s.order = (card, extra = {}) => s.post('/api/orders', {
    restaurant_id: slot.id, items: [{ id: 'burger', qty: 1 }], tip_cents: extra.tip_cents == null ? 500 : extra.tip_cents,
    customer: { name: 'Test Customer', phone: '(555) 123-4567' }, delivery: { campsite: 'B-42' },
    location: { lat: 40, lng: -74.996, accuracy_m: 8, source: 'gps' },
    payment: card, ...extra.body,
  });
  return s;
}

const fee = (cents, pct, fixed) => Math.round((cents * pct) / 100 + fixed);

(async () => {
  const fake = await startFakeSquare({ token: TOKEN });
  const keyed = await startServer(BASE_PORT, {
    SQUARE_APPLICATION_ID: 'sandbox-sq0idb-TESTAPPID', SQUARE_ACCESS_TOKEN: TOKEN, SQUARE_LOCATION_ID: 'LTESTLOC', SQUARE_ENV: 'sandbox', SQUARE_API_BASE: fake.url,
  });
  const bare = await startServer(BASE_PORT + 1, {});
  try {
    // ---------- keys MISSING: cash only, nothing breaks ----------
    const cfg0 = (await bare.get('/api/config')).json;
    check('keys missing: /api/config says cardEnabled false and exposes no Square ids', `${cfg0.cardEnabled},${cfg0.square.enabled},${cfg0.square.application_id},${cfg0.card_provider}`, 'false,false,null,null');
    check('keys missing: admin settings show Square not set, no errors', `${(await bare.aget('/api/admin/settings')).json.keys.square.set},${(await bare.aget('/api/admin/settings')).json.keys.square.effect}`, 'false,Card option hidden');
    const c0 = await bare.order({ method: 'cash' });
    check('keys missing: cash order works', `${c0.status},${c0.json.order && c0.json.order.payment_method},${c0.json.order && c0.json.order.payment_status}`, '201,pay_on_delivery,due_on_delivery');
    const c0b = await bare.order(undefined);
    check('keys missing: an old client that sends no payment field still gets cash', `${c0b.status},${c0b.json.order && c0b.json.order.payment_method}`, '201,pay_on_delivery');
    const k0 = await bare.order({ method: 'card', source_id: 'cnon:card-nonce-ok' });
    check('keys missing: a card order is refused politely (no server error)', `${k0.status},${k0.json.code},${k0.json.error}`, '400,CARD_UNAVAILABLE,Card payments are not available');
    check('keys missing: checkout page and config load fine', `${(await bare.get('/checkout.html')).status},${(await bare.get('/api/restaurants')).status}`, '200,200');

    // ---------- keys SET ----------
    const cfg = (await keyed.get('/api/config')).json;
    check('keys set: /api/config has cardEnabled true + public Square ids + sandbox SDK url', `${cfg.cardEnabled},${cfg.square.application_id},${cfg.square.location_id},${cfg.square.env},${cfg.square.sdk_url}`, 'true,sandbox-sq0idb-TESTAPPID,LTESTLOC,sandbox,https://sandbox.web.squarecdn.com/v1/square.js');
    check('the access token is never in /api/config, admin settings or the page', `${JSON.stringify(cfg).includes(TOKEN)},${(await keyed.aget('/api/admin/settings')).text.includes(TOKEN)},${(await keyed.get('/checkout.html')).text.includes(TOKEN)}`, 'false,false,false');
    check('admin settings: Square set + card_enabled, only flags', `${(await keyed.aget('/api/admin/settings')).json.keys.square.set},${(await keyed.aget('/api/admin/settings')).json.card_enabled},${(await keyed.aget('/api/admin/settings')).json.keys.square.env}`, 'true,true,sandbox');

    // In-app card: food 10 + fee 10 + tip 5 = 25.00
    const q = (await keyed.post('/api/quote', { restaurant_id: keyed.rid, items: [{ id: 'burger', qty: 1 }], tip_cents: 500 })).json;
    const ok = await keyed.order({ method: 'card', source_id: 'cnon:card-nonce-ok' });
    const o = ok.json.order || {};
    check('card order: 201, paid, method square_card, label Card in app', `${ok.status},${o.payment_status},${o.payment_method},${o.payment_label}`, '201,paid,square_card,Card in app');
    const pc = fake.calls.filter((c) => c.path === '/v2/payments').pop();
    check('Square charged food + $10 fee + tip (= the quote total) in cents, with an idempotency key and location', `${pc.body.amount_money.amount}=${q.total_cents},${pc.body.amount_money.currency},${pc.body.idempotency_key.length > 10 && pc.body.idempotency_key.length <= 45},${pc.body.location_id},${pc.body.source_id},${pc.body.reference_id},${pc.body.autocomplete}`, '2500=2500,USD,true,LTESTLOC,cnon:card-nonce-ok,');
    check('the server sent the bearer token and a Square-Version header (never to the browser)', `${pc.authOk},${Boolean(pc.version)}`, 'true,true');
    let adm = (await keyed.aget('/api/admin/orders')).json.find((x) => x.id === o.id);
    const f1 = fee(2500, 2.9, 30);
    check('admin order shows Square payment id, card, estimated fee 2.9%+30c and net', `${adm.square_payment_id},${adm.square_card},${adm.square_fee_cents}=${f1},${adm.net_cents}=${2500 - f1}`, `PAY0001FAKE,VISA ..1111,${f1}=${f1},${2500 - f1}=${2500 - f1}`);
    check('internal idempotency key is never in any API output', `${JSON.stringify((await keyed.aget('/api/admin/orders')).json).includes('square_idempotency_key')},${ok.text.includes('square_idempotency_key')}`, 'false,false');
    const pub = (await keyed.get(`/api/orders/${o.id}?token=${ok.json.token}`)).json;
    check('customer status shows Card in app and no fee', `${pub.payment_label},${pub.payment_status},${'square_fee_cents' in pub}`, 'Card in app,paid,false');
    const dash = (await keyed.call('GET', `/api/restaurant/${keyed.rid}/dashboard`, null, { 'X-Restaurant-Token': keyed.rtoken })).json;
    const dord = dash.slots.flatMap((s) => s.orders).find((x) => x.id === o.id);
    check('kitchen ticket shows the payment label and Square id, but no fee/net', `${dord.payment_label},${dord.square_payment_id},${'square_fee_cents' in dord},${'net_cents' in dord}`, 'Card in app,PAY0001FAKE,false,false');
    check('delivery text code still sent and order is live for the kitchen', `${(await keyed.aget(`/api/admin/orders/${o.id}/notifications`)).json.length > 0}`, 'true');

    // Declined card -> friendly 402, order cancelled, hidden from the kitchen
    const dec = await keyed.order({ method: 'card', source_id: 'cnon:card-nonce-declined' });
    check('declined card: 402 with a friendly message, no raw Square text', `${dec.status},${dec.json.code},${dec.json.error}`, '402,CARD_DECLINED,Your card was declined');
    const decOrder = (await keyed.aget('/api/admin/orders')).json.find((x) => x.status === 'cancelled' && x.payment_method === 'square_card');
    const dash2 = (await keyed.call('GET', `/api/restaurant/${keyed.rid}/dashboard`, null, { 'X-Restaurant-Token': keyed.rtoken })).json;
    check('declined order is cancelled, unpaid, never shown to the kitchen', `${decOrder && decOrder.payment_status},${dash2.slots.flatMap((s) => s.orders).some((x) => decOrder && x.id === decOrder.id)}`, 'awaiting_payment,false');
    const cvv = await keyed.order({ method: 'card', source_id: 'cnon:card-nonce-cvv' });
    check('CVV failure gets its own message', `${cvv.status},${cvv.json.error}`, '402,The security code did not match');
    const nos = await keyed.order({ method: 'card' });
    check('card without a token is refused before any order is made', `${nos.status},${nos.json.code}`, '400,CARD_MISSING');
    // Retry once with the SAME key after a server error
    const before = fake.calls.filter((c) => c.path === '/v2/payments').length;
    const flaky = await keyed.order({ method: 'card', source_id: 'cnon:card-nonce-flaky' });
    const flakyCalls = fake.calls.filter((c) => c.path === '/v2/payments').slice(before);
    check('a Square 500 is retried once with the same idempotency key and the order is charged once', `${flaky.status},${flakyCalls.length},${flakyCalls[0].body.idempotency_key === flakyCalls[1].body.idempotency_key},${flaky.json.order && flaky.json.order.payment_status}`, '201,2,true,paid');

    // Cash still works alongside card
    const cash = await keyed.order({ method: 'cash' });
    check('keys set: cash on delivery still works', `${cash.status},${cash.json.order.payment_method},${cash.json.order.payment_status},${cash.json.order.payment_label}`, '201,pay_on_delivery,due_on_delivery,Cash');
    const cashId = cash.json.order.id;

    // Booth card (Square Tap to Pay), admin
    const booth = await keyed.apost(`/api/admin/orders/${cashId}/booth-card`, { reference: 'SQ-RCPT-77' });
    const fb = fee(2500, 2.6, 15);
    check('admin: paid by card at booth -> paid, label, reference, estimated fee 2.6%+15c, no Square API call', `${booth.status},${booth.json.payment_method},${booth.json.payment_status},${booth.json.payment_label},${booth.json.square_reference},${booth.json.square_fee_cents}=${fb},${booth.json.net_cents}=${2500 - fb}`, `200,card_booth,paid,Card at booth,SQ-RCPT-77,${fb}=${fb},${2500 - fb}=${2500 - fb}`);
    check('marking booth payment made no Square request', `${fake.calls.filter((c) => c.body && c.body.reference_id === String(cashId)).length}`, '0');
    check('booth: marking twice is refused', `${(await keyed.apost(`/api/admin/orders/${cashId}/booth-card`, {})).status}`, '409');
    const undo = await keyed.apost(`/api/admin/orders/${cashId}/booth-card/undo`);
    check('booth: undo puts it back to cash on delivery', `${undo.json.payment_method},${undo.json.payment_status},${undo.json.square_reference}`, 'pay_on_delivery,due_on_delivery,null');
    await keyed.apost(`/api/admin/orders/${cashId}/booth-card`, { reference: 'SQ-RCPT-77' });

    // Driver path: close the window so the driver gets the cash order, then driver marks card at booth
    const cash2 = await keyed.order({ method: 'cash' });
    await keyed.apost(`/api/admin/batches/${keyed.batch}/close`);
    await keyed.apost(`/api/admin/batches/${keyed.batch}/ready`);
    const cash2row = (await keyed.aget('/api/admin/orders')).json.find((x) => x.id === cash2.json.order.id);
    if (cash2row && cash2row.driver_id) {
      const dview = (await keyed.aget(`/api/drivers/${cash2row.driver_id}/deliveries`)).json.deliveries.find((x) => x.id === cash2row.id);
      check('driver sees Collect cash for a cash order and no Square fee', `${dview.payment_status},${dview.payment_label},${'square_fee_cents' in dview}`, 'due_on_delivery,Cash,false');
      const dp = await keyed.apost(`/api/drivers/${cash2row.driver_id}/orders/${cash2row.id}/paid-by-card`, { reference: 'DRV-1' });
      check('driver: Paid by card at booth -> paid, no cash to collect', `${dp.status},${dp.json.payment_method},${dp.json.payment_status},${dp.json.payment_label},${dp.json.square_reference}`, '200,card_booth,paid,Card at booth,DRV-1');
      const other = await keyed.apost(`/api/drivers/${cash2row.driver_id + 99}/orders/${cash2row.id}/paid-by-card`, {});
      check('another driver cannot mark someone else\'s order', `${other.status}`, '404');
    } else {
      check('a driver was assigned to the cash order (needed for the driver booth test)', 'no driver', 'driver');
    }

    // Refunds
    const ref = await keyed.apost(`/api/admin/orders/${o.id}/refund`);
    const rc = fake.calls.filter((c) => c.path === '/v2/refunds').pop();
    check('admin refund: full refund sent to Square with the payment id, amount and a stable idempotency key', `${ref.status},${rc.body.payment_id},${rc.body.amount_money.amount},${rc.body.idempotency_key}`, `200,PAY0001FAKE,2500,stl-refund-${o.id}`);
    check('refunded order: payment_status refunded, refunded_cents, cancelled (not delivered yet)', `${ref.json.payment_status},${ref.json.refunded_cents},${ref.json.status},${ref.json.square_refund_id}`, 'refunded,2500,cancelled,REF');
    check('refunding twice is refused (and sends nothing more to Square)', `${(await keyed.apost(`/api/admin/orders/${o.id}/refund`)).status},${fake.calls.filter((c) => c.path === '/v2/refunds').length}`, '409,1');
    check('booth card orders are not refunded through the API', `${(await keyed.apost(`/api/admin/orders/${cashId}/refund`)).json.error}`, 'Refund it in the Square POS app');
    check('cash orders cannot be refunded here', `${(await keyed.apost(`/api/admin/orders/${cash2.json.order.id + 0}/refund`)).status}`, '409');

    // Money view
    const owed = (await keyed.aget('/api/admin/owed')).json;
    const p = owed.payments;
    check('Money view: payments by method with fee and net', `${p.card_app.orders},${p.card_booth.orders >= 1},${p.refunded_cents},${p.refunded_orders},${p.card_app.fee_cents > 0},${p.card_gross_cents - p.total_fee_cents === p.card_net_cents}`, '1,true,2500,1,true,true');
    check('Money view: card orders listed with Square id/ref', `${owed.card_orders.some((c) => c.square_payment_id)},${owed.card_orders.some((c) => c.square_reference === 'SQ-RCPT-77')}`, 'true,true');
    check('business rules untouched: $10 fee, 6/4 split fields still reported', `${owed.delivery_fee_cents},${owed.platform_delivery_cut_cents},${owed.driver_delivery_share_cents}`, '1000,600,400');

    // Admin toggle
    const off = await keyed.aput('/api/admin/settings', { card_enabled: false });
    const cfgOff = (await keyed.get('/api/config')).json;
    check('admin can switch card payments off: config hides the card option', `${off.json.card_enabled},${cfgOff.cardEnabled},${cfgOff.square.enabled}`, 'false,false,false');
    const blocked = await keyed.order({ method: 'card', source_id: 'cnon:card-nonce-ok' });
    check('card switched off: card orders refused, cash still fine', `${blocked.status},${blocked.json.code},${(await keyed.order({ method: 'cash' })).status}`, '400,CARD_UNAVAILABLE,201');
    const on = await keyed.aput('/api/admin/settings', { card_enabled: true });
    check('...and back on', `${on.json.card_enabled},${(await keyed.get('/api/config')).json.cardEnabled}`, 'true,true');

    // Module-level checks: fee math + idempotent charge with the same key
    process.env.SQUARE_APPLICATION_ID = 'a'; process.env.SQUARE_ACCESS_TOKEN = TOKEN; process.env.SQUARE_LOCATION_ID = 'LTESTLOC'; process.env.SQUARE_ENV = 'sandbox'; process.env.SQUARE_API_BASE = fake.url;
    const sq = require('../src/square');
    check('fee estimate: $10.00 in app = 59c (2.9% + 30c), at booth = 41c (2.6% + 15c)', `${sq.estimateFeeCents(1000, 'in_app')},${sq.estimateFeeCents(1000, 'booth')},${sq.estimateFeeCents(0, 'booth')}`, '59,41,0');
    const k = sq.newIdempotencyKey();
    const a = await sq.createPayment({ sourceId: 'cnon:card-nonce-ok', amountCents: 1234, idempotencyKey: k, referenceId: 'x' });
    const b = await sq.createPayment({ sourceId: 'cnon:card-nonce-ok', amountCents: 1234, idempotencyKey: k, referenceId: 'x' });
    check('same idempotency key = same payment (never charged twice)', `${a.id === b.id},${a.status}`, 'true,COMPLETED');
    process.env.SQUARE_ACCESS_TOKEN = 'wrong-token';
    let bad = ''; try { await sq.createPayment({ sourceId: 'cnon:card-nonce-ok', amountCents: 100, idempotencyKey: sq.newIdempotencyKey() }); } catch (e) { bad = `${e.name},${e.code},${e.message.includes('wrong-token')}`; }
    check('a bad access token is a clean error that does not echo the token', bad, 'SquareError,UNAUTHORIZED,false');

    // The token must never be logged
    check('the access token is not in the server log', `${keyed.log().includes(TOKEN)}`, 'false');
  } finally {
    keyed.stop(); bare.stop(); await fake.close();
  }
  console.log(`square tests: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
