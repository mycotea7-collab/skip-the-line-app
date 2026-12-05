/**
 * square.js - Square card payments (optional, dry-run when not configured).
 *
 *   In-app card checkout: the browser tokenizes the card with Square's Web Payments
 *   SDK (the card number never touches this server); we create the payment on the
 *   server with the Payments API (idempotency key per order) and can refund it with
 *   the Refunds API.
 *   Booth / door: Michael takes the card in the Square POS app (Tap to Pay on his
 *   Android phone) and marks the order "Paid by card at booth". No API call needed.
 *
 * Config (env vars only, nothing is stored in the database):
 *   SQUARE_APPLICATION_ID   public id, goes to the browser for the card form
 *   SQUARE_ACCESS_TOKEN     SECRET. Server only. Never logged, never in a response.
 *   SQUARE_LOCATION_ID      the Square location that receives the money
 *   SQUARE_ENV              sandbox (default) or production
 * If any of the first three is missing, card payments are unavailable and the app
 * keeps working with cash on delivery.
 *
 * We call Square's REST API directly with fetch (Payments + Refunds endpoints) so
 * there is no extra npm dependency. Tests point SQUARE_API_BASE at a fake server
 * (only honoured when SQUARE_ENV is sandbox, so production can never be redirected).
 */
const crypto = require('crypto');
const settings = require('./settings');

const SQUARE_VERSION = '2025-01-23';
// Square's published US rates (Square Free). Estimates only; the real fee is on the Square dashboard.
const FEE_IN_APP = { pct: 2.9, fixed_cents: 30 };  // Payments API / Web Payments SDK
const FEE_BOOTH = { pct: 2.6, fixed_cents: 15 };   // Tap to Pay / card in person

function clean(v) { return String(v == null ? '' : v).trim(); }
function envName() { return clean(process.env.SQUARE_ENV).toLowerCase() === 'production' ? 'production' : 'sandbox'; }
function applicationId() { return clean(process.env.SQUARE_APPLICATION_ID); }
function locationId() { return clean(process.env.SQUARE_LOCATION_ID); }
function accessToken() { return clean(process.env.SQUARE_ACCESS_TOKEN); }

/** All three keys are set. */
function configured() { return Boolean(applicationId() && accessToken() && locationId()); }
/** Keys are set AND the admin has not switched card payments off. */
function enabled() { return configured() && settings.live().card_enabled !== false; }

function apiBase() {
  if (envName() === 'sandbox' && clean(process.env.SQUARE_API_BASE)) return clean(process.env.SQUARE_API_BASE).replace(/\/$/, '');
  return envName() === 'production' ? 'https://connect.squareup.com' : 'https://connect.squareupsandbox.com';
}

/** What the browser needs to show the card form. Never includes the access token. */
function publicInfo() {
  const on = enabled();
  return {
    enabled: on,
    application_id: on ? applicationId() : null,
    location_id: on ? locationId() : null,
    env: on ? envName() : null,
    sdk_url: on ? (envName() === 'production' ? 'https://web.squarecdn.com/v1/square.js' : 'https://sandbox.web.squarecdn.com/v1/square.js') : null,
  };
}

/** Estimated Square fee on a charge, in cents. kind: 'in_app' (2.9% + 30c) or 'booth' (2.6% + 15c). */
function estimateFeeCents(totalCents, kind) {
  const r = kind === 'booth' ? FEE_BOOTH : FEE_IN_APP;
  const t = Math.max(0, Math.round(Number(totalCents) || 0));
  if (!t) return 0;
  return Math.round((t * r.pct) / 100 + r.fixed_cents);
}

/** A Square error turned into a message a customer can act on (no secrets, no raw payloads). */
function friendlyError(status, body) {
  const errs = (body && Array.isArray(body.errors)) ? body.errors : [];
  const code = (errs[0] && errs[0].code) || '';
  const map = {
    GENERIC_DECLINE: 'Your card was declined. Try another card or pay cash on delivery.',
    CARD_DECLINED: 'Your card was declined. Try another card or pay cash on delivery.',
    CARD_DECLINED_CALL_ISSUER: 'Your card was declined. Call your bank, try another card, or pay cash on delivery.',
    CARD_DECLINED_VERIFICATION_REQUIRED: 'Your bank needs to verify this card. Try another card or pay cash on delivery.',
    INSUFFICIENT_FUNDS: 'That card has insufficient funds. Try another card or pay cash on delivery.',
    CVV_FAILURE: 'The security code did not match. Check it and try again.',
    ADDRESS_VERIFICATION_FAILURE: 'The billing ZIP code did not match. Check it and try again.',
    INVALID_EXPIRATION: 'The card expiration date is not valid.',
    EXPIRATION_FAILURE: 'The card expiration date is not valid.',
    INVALID_CARD: 'That card number is not valid.',
    CARD_NOT_SUPPORTED: 'That card is not supported. Try another card or pay cash on delivery.',
    CARD_TOKEN_EXPIRED: 'The card form timed out. Please enter the card again.',
    CARD_TOKEN_USED: 'The card form timed out. Please enter the card again.',
    PAYMENT_LIMIT_EXCEEDED: 'That payment is over the limit for this card. Try another card or pay cash.',
  };
  const message = map[code] || (status === 401 || status === 403
    ? 'Card payments are not available right now. Please pay cash on delivery.'
    : 'We could not take that payment. Try another card or pay cash on delivery.');
  return { code: code || `HTTP_${status}`, message };
}

class SquareError extends Error {
  constructor(status, body, network) {
    const f = network ? { code: 'NETWORK', message: 'We could not reach the card processor. Try again, or pay cash on delivery.' } : friendlyError(status, body);
    super(f.message);
    this.name = 'SquareError';
    this.status = status || 502; // the HTTP status we answer our own client with is set by the route
    this.square_status = status || 0;
    this.code = f.code;
    this.network = Boolean(network);
    // A card decline is a definite "no charge"; a network/5xx failure is "unknown, retry with the same key".
    this.definite = !network && status >= 400 && status < 500;
  }
}

let transportOverride = null; // tests can inject a function (method, path, body) => { status, body }
function setTransport(fn) { transportOverride = fn || null; }

/** One call to Square. The token is only ever put in the Authorization header. */
async function request(method, path, payload) {
  if (!configured()) throw Object.assign(new Error('Card payments are not set up.'), { status: 503 });
  if (transportOverride) {
    const r = await transportOverride(method, path, payload);
    if (r.status >= 200 && r.status < 300) return r.body;
    throw new SquareError(r.status, r.body, false);
  }
  let res;
  try {
    res = await fetch(`${apiBase()}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${accessToken()}`,
        'Square-Version': SQUARE_VERSION,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: payload ? JSON.stringify(payload) : undefined,
      signal: AbortSignal.timeout(20000),
    });
  } catch {
    throw new SquareError(0, null, true);
  }
  let body = null;
  try { body = await res.json(); } catch { body = null; }
  if (res.ok) return body;
  throw new SquareError(res.status, body, res.status >= 500);
}

/** Retry once, with the SAME idempotency key, when Square could not be reached or had a server error. */
async function withRetry(fn) {
  try { return await fn(); } catch (e) {
    if (e instanceof SquareError && e.network) return fn();
    throw e;
  }
}

/** A fresh idempotency key (<= 45 chars, Square's limit). */
function newIdempotencyKey() { return crypto.randomUUID(); }

/**
 * Charge a tokenized card. amountCents is the whole order: food + delivery fee + tax + tip.
 * Returns { id, status, receipt_url, card_brand, card_last4 }.
 */
async function createPayment({ sourceId, amountCents, idempotencyKey, referenceId, note, buyerPhone }) {
  const amount = Math.round(Number(amountCents));
  if (!Number.isInteger(amount) || amount < 1) throw Object.assign(new Error('Nothing to charge.'), { status: 400 });
  const body = {
    source_id: String(sourceId),
    idempotency_key: String(idempotencyKey),
    amount_money: { amount, currency: 'USD' },
    location_id: locationId(),
    autocomplete: true,
    reference_id: referenceId ? String(referenceId).slice(0, 40) : undefined,
    note: note ? String(note).slice(0, 500) : undefined,
  };
  if (buyerPhone) body.buyer_phone_number = String(buyerPhone);
  const out = await withRetry(() => request('POST', '/v2/payments', body));
  const p = (out && out.payment) || {};
  const card = (p.card_details && p.card_details.card) || {};
  return { id: p.id || null, status: p.status || null, receipt_url: p.receipt_url || null, card_brand: card.card_brand || null, card_last4: card.last_4 || null };
}

/** Refund (all or part of) a Square payment. Returns { id, status }. */
async function refundPayment({ paymentId, amountCents, idempotencyKey, reason }) {
  const amount = Math.round(Number(amountCents));
  if (!Number.isInteger(amount) || amount < 1) throw Object.assign(new Error('Nothing to refund.'), { status: 400 });
  const out = await withRetry(() => request('POST', '/v2/refunds', {
    idempotency_key: String(idempotencyKey),
    payment_id: String(paymentId),
    amount_money: { amount, currency: 'USD' },
    reason: reason ? String(reason).slice(0, 190) : undefined,
  }));
  const r = (out && out.refund) || {};
  return { id: r.id || null, status: r.status || null };
}

module.exports = {
  configured, enabled, envName, publicInfo, estimateFeeCents, createPayment, refundPayment,
  newIdempotencyKey, setTransport, SquareError, FEE_IN_APP, FEE_BOOTH,
};
