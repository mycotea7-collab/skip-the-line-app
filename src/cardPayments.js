/**
 * cardPayments.js - what happens to an order's payment fields when it is paid by
 * Square card (in the app), paid by card at the booth (Square Tap to Pay), or refunded.
 * The delivery money rules (fee 60/40, tip splits) live elsewhere and are NOT touched here:
 * only payment_method / payment_status and the Square reference columns change.
 */
const { db } = require('./db');
const orders = require('./orders');
const square = require('./square');

function fail(status, message) { return Object.assign(new Error(message), { status }); }

const trimTo = (v, n) => String(v == null ? '' : v).replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, n);

/** An in-app Square charge went through. */
function recordSquarePaid(orderId, payment) {
  const order = orders.getOrder(orderId);
  const card = payment.card_brand ? `${String(payment.card_brand).replace(/_/g, ' ')} ..${payment.card_last4 || ''}`.trim() : null;
  db.prepare(`UPDATE orders SET payment_method = 'square_card', payment_status = 'paid', square_payment_id = ?, square_receipt_url = ?,
      square_card = ?, square_fee_cents = ?, paid_at = ?, updated_at = datetime('now') WHERE id = ?`)
    .run(payment.id, payment.receipt_url || null, card, square.estimateFeeCents(order.total_cents, 'in_app'), new Date().toISOString(), orderId);
  orders.addOrderEvent(orderId, order.status, `Paid by card in app (Square ${payment.id})`);
  return orders.getOrder(orderId);
}

/**
 * Staff (admin, or the driver on that order) says this cash-on-delivery order was paid by card
 * in the Square POS app (Tap to Pay on Michael's phone). No Square API call.
 */
function markBoothCard(orderId, { reference, by } = {}) {
  const order = orders.getOrder(orderId);
  if (!order) throw fail(404, 'Order not found.');
  if (order.status === 'cancelled') throw fail(409, 'That order is cancelled.');
  if (order.payment_method === 'card_booth') throw fail(409, 'Already marked as paid by card at the booth.');
  if (order.payment_method !== 'pay_on_delivery' || !['due_on_delivery', 'collected_on_delivery'].includes(order.payment_status)) {
    throw fail(409, 'Only a cash-on-delivery order that is not paid yet can be marked paid by card at the booth.');
  }
  const ref = trimTo(reference, 80) || null;
  db.prepare(`UPDATE orders SET payment_method = 'card_booth', payment_status = 'paid', square_reference = ?, square_fee_cents = ?,
      paid_at = ?, updated_at = datetime('now') WHERE id = ?`)
    .run(ref, square.estimateFeeCents(order.total_cents, 'booth'), new Date().toISOString(), orderId);
  orders.addOrderEvent(orderId, order.status, `Paid by card at booth (Square Tap to Pay)${ref ? ` ref ${ref}` : ''}${by ? ` - marked by ${by}` : ''}`);
  return orders.getOrder(orderId);
}

/** Mistake? Put a booth-card order back to cash on delivery. */
function undoBoothCard(orderId, { by } = {}) {
  const order = orders.getOrder(orderId);
  if (!order) throw fail(404, 'Order not found.');
  if (order.payment_method !== 'card_booth') throw fail(409, 'That order was not marked as paid by card at the booth.');
  const status = order.status === 'delivered' ? 'collected_on_delivery' : 'due_on_delivery';
  db.prepare(`UPDATE orders SET payment_method = 'pay_on_delivery', payment_status = ?, square_reference = NULL, square_fee_cents = NULL,
      paid_at = NULL, updated_at = datetime('now') WHERE id = ?`).run(status, orderId);
  orders.addOrderEvent(orderId, order.status, `Booth card payment undone - back to cash${by ? ` (by ${by})` : ''}`);
  return orders.getOrder(orderId);
}

/**
 * Full refund of an in-app Square card order through the Refunds API.
 * Not-yet-delivered orders are cancelled too. Booth (Tap to Pay) refunds are done in the Square POS app.
 */
async function refundOrder(orderId, { by } = {}) {
  const order = orders.getOrder(orderId);
  if (!order) throw fail(404, 'Order not found.');
  if (order.payment_method === 'card_booth') throw fail(409, 'This was paid at the booth with Tap to Pay. Refund it in the Square POS app, then mark the order cancelled here.');
  if (order.payment_method !== 'square_card' || !order.square_payment_id) throw fail(409, 'Only orders paid by card in the app can be refunded here.');
  if (order.payment_status === 'refunded' || (order.refunded_cents || 0) > 0) throw fail(409, 'This order was already refunded.');
  if (order.payment_status !== 'paid') throw fail(409, 'This order has not been paid.');
  if (!square.configured()) throw fail(422, 'Square is not set up on this server (SQUARE_ACCESS_TOKEN, SQUARE_APPLICATION_ID and SQUARE_LOCATION_ID), so the refund cannot be sent. Refund it in the Square dashboard.');
  let refund;
  try {
    refund = await square.refundPayment({
      paymentId: order.square_payment_id,
      amountCents: order.total_cents,
      idempotencyKey: `stl-refund-${order.id}`, // one refund per order, even if the button is pressed twice
      reason: `SKIP THE LINE order #${order.id} refunded${by ? ` by ${by}` : ''}`,
    });
  } catch (e) {
    if (e instanceof square.SquareError) {
      console.error('[square] refund failed for order', order.id, e.code);
      throw fail(422, `Square could not refund this payment (${e.code}). Check the Square dashboard.`);
    }
    throw e;
  }
  db.prepare(`UPDATE orders SET payment_status = 'refunded', refunded_cents = ?, square_refund_id = ?, updated_at = datetime('now') WHERE id = ?`)
    .run(order.total_cents, refund.id, orderId);
  orders.addOrderEvent(orderId, order.status, `Refunded ${(order.total_cents / 100).toFixed(2)} to the customer's card (Square ${refund.id || ''})`.trim());
  if (!['delivered', 'cancelled'].includes(order.status)) {
    orders.setStatus(orderId, 'cancelled', 'Cancelled with refund');
    if (order.batch_id) { try { require('./batches').refreshStatus(order.batch_id); } catch { /* ignore */ } }
  }
  return orders.getOrder(orderId);
}

module.exports = { recordSquarePaid, markBoothCard, undoBoothCard, refundOrder };
