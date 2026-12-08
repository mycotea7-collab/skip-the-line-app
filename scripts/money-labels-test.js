#!/usr/bin/env node
/* money-labels-test.js - one $27 food order + 20% tip ($5.40) + $10 delivery = $42.40 order total.
 * Driver earnings = $4 delivery share + $2.70 tip share = $6.70.
 * Cancelled orders and unpaid checkouts must not change those figures.
 * Also checks the screens label food subtotal, order total, and driver earnings. */
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const PORT = 4096;
const B = `http://localhost:${PORT}`;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'stl-money-'));
fs.mkdirSync(path.join(tmp, 'events'));
fs.copyFileSync(path.join(__dirname, '../data/events/_template.json'), path.join(tmp, 'events/_template.json'));

const srv = spawn('node', ['server.js'], {
  cwd: path.join(__dirname, '..'),
  stdio: 'ignore',
  env: {
    ...process.env,
    PORT: String(PORT),
    SEED_DEMO: '1',
    DB_PATH: path.join(tmp, 't.db'),
    EVENTS_DIR: path.join(tmp, 'events'),
    ADMIN_PASSWORD: 'pw',
    NOTIFY_DRY_RUN: '1',
    ZONE_CHECK: 'off',
    BASE_URL: B,
    SQUARE_APPLICATION_ID: '',
    SQUARE_ACCESS_TOKEN: '',
    SQUARE_LOCATION_ID: '',
  },
});

let pass = 0, fail = 0;
const check = (name, got, want) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  ok ? pass++ : fail++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : `\n      got: ${JSON.stringify(got)}\n      want: ${JSON.stringify(want)}`}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function adminCookie() {
  const login = await fetch(B + '/api/admin-login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: 'pw' }) });
  return (login.headers.get('set-cookie') || '').split(';')[0];
}

async function place(items, tip, name) {
  const res = await fetch(B + '/api/orders', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      restaurant_id: 'restaurant-1',
      items,
      customer: { name, phone: '5550107788' },
      delivery: { campsite: 'B-12', location_note: 'blue tent' },
      location: { lat: 40.0011, lng: -74.9972, accuracy_m: 8, source: 'gps' },
      tip_cents: tip,
      payment_method: 'pay_on_delivery',
    }),
  });
  const o = await res.json();
  if (res.status !== 201) throw new Error(`order failed ${res.status} ${JSON.stringify(o)}`);
  return o.order || o;
}

(async () => {
  try {
    for (let i = 0; i < 80; i++) {
      try { if ((await fetch(B + '/api/config')).ok) break; } catch {}
      await sleep(150);
    }
    const cookie = await adminCookie();
    const auth = { cookie, 'content-type': 'application/json' };

    // $11 x 2 + $5 = $27 food. 20% tip = $5.40.
    const sample = await place([{ id: 'chicken-sandwich', qty: 2 }, { id: 'fries', qty: 1 }], 540, 'Sample Michael');
    check('sample food subtotal', sample.subtotal_cents, 2700);
    check('sample delivery fee', sample.delivery_fee_cents, 1000);
    check('sample tip', sample.tip_cents, 540);
    check('sample order total', sample.total_cents, 4240);
    check('sample driver tip share', sample.tip_driver_cents, 270);

    const oldTest = await place([{ id: 'lemonade', qty: 1 }], 0, 'Old Test Order');
    const cancelled = await place([{ id: 'smash-burger', qty: 1 }], 240, 'Cancelled Sample');
    const cancelRes = await fetch(B + `/api/admin/orders/${cancelled.id}/status`, { method: 'POST', headers: auth, body: JSON.stringify({ status: 'cancelled' }) });
    check('cancelled order accepted', cancelRes.status, 200);

    const owedAll = await (await fetch(B + '/api/admin/owed?date=today', { headers: { cookie } })).json();
    const bAll = owedAll.money_breakdown;
    // Old test is still open, so it is part of "how customers paid" until cancelled.
    // Cancelled order must be excluded.
    check('cancelled excluded from breakdown orders', bAll.orders, 2);
    check('cancelled excluded from order total', bAll.order_total_cents, 4240 + 1400);

    // Cancel the old test too so only the $27 sample remains.
    const cancelOld = await fetch(B + `/api/admin/orders/${oldTest.id}/status`, { method: 'POST', headers: auth, body: JSON.stringify({ status: 'cancelled' }) });
    check('old test cancelled', cancelOld.status, 200);

    const owed = await (await fetch(B + '/api/admin/owed?date=today', { headers: { cookie } })).json();
    const b = owed.money_breakdown;
    check('food subtotal', b.food_subtotal_cents, 2700);
    check('delivery fee', b.delivery_fee_cents, 1000);
    check('tip', b.tip_cents, 540);
    check('order total = food + delivery + tip', b.order_total_cents, 4240);
    check('cash column order total', owed.payments.cash.gross_cents, 4240);
    check('driver earnings', b.driver_earnings_cents, 670);
    check('driver delivery share', b.driver_delivery_share_cents, 400);
    check('driver tip share', b.driver_tip_share_cents, 270);
    check('business share', b.business_share_cents, 870);
    check('restaurant share (food paid at counter)', b.restaurant_share_cents, 2700);
    check('shares add up to order total', b.restaurant_share_cents + b.business_share_cents + b.driver_earnings_cents, b.order_total_cents);

    // Card at the booth: same $27 food + 20% tip. Marking it booth-card should keep the same order total.
    const cardOrder = await place([{ id: 'chicken-sandwich', qty: 2 }, { id: 'fries', qty: 1 }], 540, 'Card Sample');
    const booth = await fetch(B + `/api/admin/orders/${cardOrder.id}/booth-card`, { method: 'POST', headers: auth, body: JSON.stringify({}) });
    check('booth card marked', booth.status, 200);
    const owedCard = await (await fetch(B + '/api/admin/owed?date=today', { headers: { cookie } })).json();
    check('card at booth order total', owedCard.payments.card_booth.gross_cents, 4240);
    check('cash still the original sample', owedCard.payments.cash.gross_cents, 4240);
    check('breakdown includes cash + booth card', owedCard.money_breakdown.order_total_cents, 8480);
    check('breakdown food is two $27 orders', owedCard.money_breakdown.food_subtotal_cents, 5400);
    check('breakdown driver earnings two delivered? card may be undelivered', owedCard.money_breakdown.driver_earnings_cents, 1340);

    const adminHtml = fs.readFileSync(path.join(__dirname, '../public/admin.html'), 'utf8');
    const driverHtml = fs.readFileSync(path.join(__dirname, '../public/driver.html'), 'utf8');
    const checkout = fs.readFileSync(path.join(__dirname, '../public/checkout.html'), 'utf8');
    const track = fs.readFileSync(path.join(__dirname, '../public/order.html'), 'utf8');
    const rest = fs.readFileSync(path.join(__dirname, '../public/restaurant.html'), 'utf8');
    check('admin breakdown title', adminHtml.includes('Money breakdown'), true);
    check('admin order total label', adminHtml.includes('data-label="Order total"'), true);
    check('admin driver earnings label', adminHtml.includes('Driver earnings:'), true);
    check('driver your earnings label', driverHtml.includes('Your earnings'), true);
    check('driver no longer says Your payout', driverHtml.includes('Your payout'), false);
    check('checkout food subtotal', checkout.includes('Food subtotal'), true);
    check('checkout order total', checkout.includes('Order total'), true);
    check('tracking food subtotal', track.includes('Food subtotal'), true);
    check('tracking order total', track.includes('Order total'), true);
    check('restaurant food subtotal not Total', rest.includes('<td>Food subtotal</td>'), true);
  } catch (e) {
    fail++;
    console.log('FAIL  exception', e && e.stack || e);
  } finally {
    srv.kill('SIGTERM');
    console.log(`\n${pass} passed, ${fail} failed`);
    process.exit(fail ? 1 : 0);
  }
})();
