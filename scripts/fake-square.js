/**
 * fake-square.js - a tiny fake of Square's REST API (Payments + Refunds) for tests.
 * Start it with startFakeSquare() and point SQUARE_API_BASE at it (sandbox only).
 * It never talks to the internet.
 *
 * Test card tokens (the same names Square's sandbox uses):
 *   cnon:card-nonce-ok        -> COMPLETED payment
 *   cnon:card-nonce-declined  -> 402 CARD_DECLINED
 *   cnon:card-nonce-cvv       -> 402 CVV_FAILURE
 *   cnon:card-nonce-flaky     -> first call (per idempotency key) is a 500, the retry works
 */
const http = require('http');

function startFakeSquare({ token = 'EAAA-test-secret-token' } = {}) {
  const payments = new Map(); // id -> payment
  const byKey = new Map();    // idempotency key -> response
  const refunds = new Map();
  const calls = [];           // every request we saw (token redacted)
  const flaky = new Set();
  let n = 0;

  const send = (res, status, body) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
  const err = (res, status, category, code, detail) => send(res, status, { errors: [{ category, code, detail }] });

  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (d) => (raw += d));
    req.on('end', () => {
      if (req.url === '/_calls') return send(res, 200, calls);
      let body = {};
      try { body = raw ? JSON.parse(raw) : {}; } catch { return err(res, 400, 'INVALID_REQUEST_ERROR', 'BAD_JSON'); }
      calls.push({ method: req.method, path: req.url, body, version: req.headers['square-version'] || null, authOk: req.headers.authorization === `Bearer ${token}` });
      if (req.headers.authorization !== `Bearer ${token}`) return err(res, 401, 'AUTHENTICATION_ERROR', 'UNAUTHORIZED', 'bad token');

      if (req.method === 'POST' && req.url === '/v2/payments') {
        const key = body.idempotency_key;
        if (!key || !body.source_id || !body.location_id || !body.amount_money || !Number.isInteger(body.amount_money.amount)) return err(res, 400, 'INVALID_REQUEST_ERROR', 'MISSING_REQUIRED_PARAMETER');
        if (byKey.has(key)) return send(res, 200, byKey.get(key));
        if (body.source_id === 'cnon:card-nonce-declined') return err(res, 402, 'PAYMENT_METHOD_ERROR', 'CARD_DECLINED', 'Card declined.');
        if (body.source_id === 'cnon:card-nonce-cvv') return err(res, 402, 'PAYMENT_METHOD_ERROR', 'CVV_FAILURE', 'CVV failed.');
        if (body.source_id === 'cnon:card-nonce-flaky' && !flaky.has(key)) { flaky.add(key); return err(res, 500, 'API_ERROR', 'INTERNAL_SERVER_ERROR'); }
        n += 1;
        const payment = {
          id: `PAY${String(n).padStart(4, '0')}FAKE`, status: 'COMPLETED', source_type: 'CARD',
          amount_money: body.amount_money, total_money: body.amount_money, location_id: body.location_id, reference_id: body.reference_id,
          receipt_url: `https://squareupsandbox.com/receipt/preview/PAY${n}`, card_details: { status: 'CAPTURED', card: { card_brand: 'VISA', last_4: '1111' } },
        };
        payments.set(payment.id, payment);
        const out = { payment };
        byKey.set(key, out);
        return send(res, 200, out);
      }
      if (req.method === 'POST' && req.url === '/v2/refunds') {
        const key = body.idempotency_key;
        if (byKey.has(key)) return send(res, 200, byKey.get(key));
        const p = payments.get(body.payment_id);
        if (!p) return err(res, 404, 'INVALID_REQUEST_ERROR', 'NOT_FOUND');
        const already = [...refunds.values()].filter((r) => r.payment_id === p.id).reduce((s, r) => s + r.amount_money.amount, 0);
        if (!body.amount_money || body.amount_money.amount + already > p.amount_money.amount) return err(res, 400, 'REFUND_ERROR', 'REFUND_AMOUNT_INVALID');
        n += 1;
        const refund = { id: `REF${String(n).padStart(4, '0')}FAKE`, status: 'PENDING', payment_id: p.id, amount_money: body.amount_money, reason: body.reason };
        refunds.set(refund.id, refund);
        const out = { refund };
        byKey.set(key, out);
        return send(res, 200, out);
      }
      return err(res, 404, 'INVALID_REQUEST_ERROR', 'NOT_FOUND');
    });
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({
      url: `http://127.0.0.1:${server.address().port}`,
      token, calls, payments, refunds,
      close: () => new Promise((r) => server.close(r)),
    }));
  });
}

module.exports = { startFakeSquare };
if (require.main === module) startFakeSquare().then((f) => console.log('fake Square on', f.url));
