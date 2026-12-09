/**
 * payments.js - Stripe Checkout (optional).
 *
 * If STRIPE_SECRET_KEY is set:  customer is redirected to Stripe's hosted
 *   checkout page. The order stays "awaiting_payment" (hidden from the
 *   restaurant) until Stripe confirms payment, either via the return
 *   redirect (we verify the session server-side) or the webhook.
 * If no key is set: orders are "pay on delivery" (cash/card to the driver).
 *
 * Keys are NEVER hardcoded - they come from .env.
 */
const config = require('./config');
const settings = require('./settings');

let stripe = null;
if (config.stripeEnabled) {
  stripe = require('stripe')(config.stripeSecretKey);
}

/** Create a Stripe Checkout Session for an order. Returns { id, url }. */
async function createCheckoutSession(order) {
  const line_items = order.items.map((i) => ({
    quantity: i.qty,
    price_data: {
      currency: 'usd',
      unit_amount: i.unit_price_cents,
      product_data: { name: `${i.name}${(i.options || []).length ? ' · ' + i.options.map((x) => x.label).join(', ') : ''} (${order.restaurant_name})`.slice(0, 250) },
    },
  }));
  line_items.push({
    quantity: 1,
    price_data: { currency: 'usd', unit_amount: order.delivery_fee_cents, product_data: { name: 'Delivery fee' } },
  });
  if (order.tip_cents > 0) {
    // Shown as its own line on the Stripe receipt (split driver/restaurant).
    const pct = order.tip_driver_percent != null ? order.tip_driver_percent : settings.live().tip_driver_percent;
    line_items.push({
      quantity: 1,
      price_data: { currency: 'usd', unit_amount: order.tip_cents, product_data: { name: `Tip (${pct}% driver / ${100 - pct}% restaurant)` } },
    });
  }
  if (order.tax_cents > 0) {
    line_items.push({
      quantity: 1,
      price_data: { currency: 'usd', unit_amount: order.tax_cents, product_data: { name: 'Tax' } },
    });
  }
  const statusUrl = `${config.baseUrl}/order.html?id=${order.id}&token=${order.public_token}`;
  const session = await stripe.checkout.sessions.create({
    mode: 'payment',
    line_items,
    client_reference_id: String(order.id),
    metadata: { order_id: String(order.id) },
    success_url: `${statusUrl}&session_id={CHECKOUT_SESSION_ID}`,
    cancel_url: `${config.baseUrl}/checkout.html?r=${encodeURIComponent(order.restaurant_id)}&cancelled=1`,
  });
  return { id: session.id, url: session.url };
}

/** Ask Stripe whether a session is paid. */
async function isSessionPaid(sessionId) {
  const s = await stripe.checkout.sessions.retrieve(sessionId);
  return { paid: s.payment_status === 'paid', orderId: Number(s.metadata && s.metadata.order_id) };
}

/** Verify and parse a webhook (raw body required). */
function parseWebhook(rawBody, signature) {
  return stripe.webhooks.constructEvent(rawBody, signature, config.stripeWebhookSecret);
}

module.exports = { enabled: config.stripeEnabled, createCheckoutSession, isSessionPaid, parseWebhook };
