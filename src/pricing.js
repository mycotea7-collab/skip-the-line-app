/**
 * pricing.js - Turns a cart (+ optional tip) into a priced order.
 *
 * Prices ALWAYS come from the server-side menu, never from the browser,
 * so a customer cannot edit prices in their cart.
 *
 *   total = subtotal + flat delivery fee ($10) + tax + tip
 *
 * ASSUMPTION: tax applies to the food subtotal only (not delivery or tip).
 * TIPS: the customer leaves one tip, split between the delivering driver and
 * the restaurant by TIP_DRIVER_PERCENT (default 70% driver / 30% restaurant).
 * Both shares are stored on the order (tip_driver_cents, tip_restaurant_cents)
 * and are never counted as platform revenue.
 */
const config = require('./config');

const fail = (msg) => Object.assign(new Error(msg), { status: 400 });

/** Validate a tip in cents (integer, 0..MAX_TIP). Missing = no tip. */
function parseTipCents(value) {
  if (value === undefined || value === null || value === '') return 0;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0) throw fail('Tip must be a whole number of cents, 0 or more.');
  if (n > config.maxTipCents) throw fail(`Tip can't be more than $${(config.maxTipCents / 100).toFixed(2)}.`);
  return n;
}

/**
 * Split a tip: driver gets TIP_DRIVER_PERCENT (rounded to the cent), the
 * restaurant gets the remainder, so the two always add up to the full tip.
 */
function splitTip(tipCents) {
  const driver = Math.round((tipCents * config.tipDriverPercent) / 100);
  return { tip_driver_cents: driver, tip_restaurant_cents: tipCents - driver };
}

/**
 * @param {object} restaurant - from events.getActiveRestaurant()
 * @param {Array<{id:string, qty:number}>} cartItems
 * @param {number} [tipCents=0] - tip in cents (split driver/restaurant)
 * @returns {{items, subtotal_cents, delivery_fee_cents, tax_cents, tip_cents, tip_driver_cents, tip_restaurant_cents, total_cents}}
 * @throws Error with .status = 400 on bad input
 */
function priceCart(restaurant, cartItems, tipCents = 0) {
  if (!Array.isArray(cartItems) || cartItems.length === 0) throw fail('Cart is empty.');
  if (cartItems.length > 50) throw fail('Too many different items in one order.');
  const tip = parseTipCents(tipCents);

  const menuById = new Map(restaurant.menu.map((m) => [m.id, m]));
  const merged = new Map(); // combine duplicate lines of the same item

  for (const line of cartItems) {
    const item = menuById.get(String(line && line.id));
    const qty = Number(line && line.qty);
    if (!item) throw fail(`Item "${line && line.id}" is not on this menu.`);
    if (item.available === false) throw fail(`"${item.name}" is sold out.`);
    if (!Number.isInteger(qty) || qty < 1 || qty > 99) throw fail(`Quantity for "${item.name}" must be 1-99.`);
    merged.set(item.id, (merged.get(item.id) || 0) + qty);
  }

  const items = [...merged].map(([id, qty]) => {
    const m = menuById.get(id);
    const unit = Math.round(m.price * 100);
    return { id, name: m.name, unit_price_cents: unit, qty, line_total_cents: unit * qty };
  });

  const subtotal = items.reduce((s, i) => s + i.line_total_cents, 0);
  const tax = Math.round(subtotal * config.taxRate);
  const fee = config.deliveryFeeCents;
  return {
    items,
    subtotal_cents: subtotal,
    delivery_fee_cents: fee,
    tax_cents: tax,
    tip_cents: tip,
    ...splitTip(tip),
    total_cents: subtotal + fee + tax + tip,
  };
}

module.exports = { priceCart, parseTipCents, splitTip };
