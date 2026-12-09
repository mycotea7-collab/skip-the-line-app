/**
 * pricing.js - Turns a cart (+ optional tip) into a priced order.
 *
 * Prices ALWAYS come from the server-side menu, never from the browser,
 * so a customer cannot edit prices in their cart.
 *
 *   total = subtotal + flat delivery fee ($10) + tax + tip
 *
 * Tax applies to food, or to food plus the delivery fee, based on live settings.
 * TIPS: the customer leaves one tip, split between the delivering driver and
 * either the restaurant (partner) or the business (in-person). The split used
 * is snapshotted on the order (fulfillment, tip_driver_percent, tip_share_to).
 * Both shares are stored on the order (tip_driver_cents, tip_restaurant_cents)
 * and are never counted as platform revenue.
 */
const config = require('./config');
const settings = require('./settings');
const fulfillment = require('./fulfillment');
const options = require('./options');

const fail = (msg) => Object.assign(new Error(msg), { status: 400 });

const NOTE_MAX = 200;
/** Trim and cap a per-item special-instructions note (empty string if none). */
function cleanItemNote(value) {
  return String(value == null ? '' : value).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u200b-\u200f\u2028\u2029\ufeff]/g, '').replace(/\s+/g, ' ').trim().slice(0, NOTE_MAX);
}

/** Validate a tip in cents (integer, 0..MAX_TIP). Missing = no tip. */
function parseTipCents(value) {
  if (value === undefined || value === null || value === '') return 0;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0) throw fail('Tip must be a whole number of cents, 0 or more.');
  if (n > settings.live().max_tip_cents) throw fail(`Tip can't be more than $${(settings.live().max_tip_cents / 100).toFixed(2)}.`);
  return n;
}

/**
 * Split a tip using the restaurant's type: partner uses the restaurant split,
 * in-person uses the business split. The two shares always add up to the tip.
 */
function splitTip(tipCents, restaurant) {
  const mode = fulfillment.fulfillmentOf(restaurant);
  const tipPct = fulfillment.tipDriverPercentFor(mode, settings.live());
  return {
    fulfillment: mode,
    tip_share_to: fulfillment.tipShareTo(mode),
    tip_driver_percent: tipPct,
    ...fulfillment.splitTipCents(tipCents, tipPct),
  };
}

/**
 * @param {object} restaurant - from events.getActiveRestaurant()
 * @param {Array<{id:string, qty:number, note?:string}>} cartItems
 * @param {number} [tipCents=0] - tip in cents (split driver/restaurant)
 * @returns {{items, subtotal_cents, delivery_fee_cents, tax_cents, tip_cents, tip_driver_cents, tip_restaurant_cents, total_cents}}
 * @throws Error with .status = 400 on bad input
 */
function priceCart(restaurant, cartItems, tipCents = 0, { allowEmpty = false } = {}) {
  if (!Array.isArray(cartItems) || cartItems.length === 0) {
    if (!allowEmpty) throw fail('Cart is empty.');
    cartItems = [];
  }
  if (cartItems.length > 50) throw fail('Too many different items in one order.');
  const tip = parseTipCents(tipCents);

  const menuById = new Map(restaurant.menu.map((m) => [m.id, m]));
  const merged = new Map(); // same item + same note combines; different notes stay separate

  for (const line of cartItems) {
    const item = menuById.get(String(line && line.id));
    const qty = Number(line && line.qty);
    const note = cleanItemNote(line && line.note);
    if (!item) throw fail(`Item "${line && line.id}" is not on this menu.`);
    if (item.available === false) throw fail(`"${item.name}" is sold out.`);
    if (!Number.isInteger(qty) || qty < 1 || qty > 99) throw fail(`Quantity for "${item.name}" must be 1-99.`);
    // Options are checked and priced here from the server menu. Any price the browser sent is ignored.
    const picked = options.resolve(item, line && line.options);
    const key = item.id + '\n' + picked.keys.join('|') + '\n' + note;
    const prev = merged.get(key);
    if (prev) prev.qty = Math.min(99, prev.qty + qty); // merged lines are capped at 99 too
    else merged.set(key, { id: item.id, note, qty, picked });
  }

  const items = [...merged.values()].map((line) => {
    const m = menuById.get(line.id);
    const unit = Math.round(m.price * 100) + line.picked.delta_cents;
    const out = { id: line.id, name: m.name, unit_price_cents: unit, qty: line.qty, line_total_cents: unit * line.qty };
    if (line.picked.options.length) { out.options = line.picked.options; out.option_keys = line.picked.keys; out.base_price_cents = Math.round(m.price * 100); }
    if (line.note) out.note = line.note;
    return out;
  });

  const subtotal = items.reduce((s, i) => s + i.line_total_cents, 0);
  const live = settings.live();
  const fee = live.delivery_fee_cents;
  const taxBase = live.tax_on === 'food_and_delivery' ? subtotal + fee : subtotal;
  const tax = Math.round(taxBase * (live.tax_rate_percent / 100));
  return {
    items,
    subtotal_cents: subtotal,
    delivery_fee_cents: fee,
    platform_delivery_cut_cents: live.platform_delivery_cut_cents,
    tax_cents: tax,
    tax_rate_percent: live.tax_rate_percent,
    tax_on: live.tax_on,
    tip_cents: tip,
    ...splitTip(tip, restaurant),
    total_cents: subtotal + fee + tax + tip,
  };
}

/** A required group with no choice left in stock (every choice sold out) makes the whole item unavailable. */
function itemUnavailable(item) {
  if (!item) return true;
  if (item.available === false) return true;
  return (item.option_groups || []).some((g) => (g.min || 0) > 0 && g.options.filter((o) => o.available !== false).length < g.min);
}

/**
 * Why a cart line can't be ordered right now (t183b): the item is gone / sold out, or a picked option is gone / sold out.
 * Returns '' when the line is fine. Used by the quote's "preview" mode so checkout can keep showing stale lines.
 */
function lineProblem(menuById, line) {
  const item = menuById.get(String(line && line.id));
  if (!item) return 'This item is no longer on the menu.';
  if (item.available === false) return `${item.name} is sold out.`;
  if (itemUnavailable(item)) return `${item.name} is unavailable right now.`;
  const groups = item.option_groups || [];
  const list = line.options === undefined || line.options === null ? [] : line.options;
  if (!Array.isArray(list)) return 'Choose again.';
  for (const k of list) {
    const [gid, oid] = String(k).split(':');
    const g = groups.find((x) => x.id === gid);
    const o = g && g.options.find((x) => x.id === oid);
    if (!g || !o) return 'One of your choices is no longer offered.';
    if (o.available === false) return `"${o.name}" is sold out.`;
  }
  // The restaurant changed the rules (e.g. made a group required): the picks no longer work.
  try { options.resolve(item, list); } catch (e) { return 'Your choices need updating.'; }
  return '';
}

module.exports = { itemUnavailable, lineProblem, priceCart, parseTipCents, splitTip, cleanItemNote, NOTE_MAX };
