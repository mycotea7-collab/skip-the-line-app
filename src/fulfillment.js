/**
 * fulfillment.js - Partner restaurants vs "I order in person".
 *
 * Partner: the restaurant signed up and uses its kitchen screen. In-app tips
 * split driver / restaurant.
 * In person: Michael or the driver orders and pays at the counter (festival
 * vendors, places with no portal). In-app tips split driver / the business.
 * Food money is paid at the counter, not owed to the restaurant in the app.
 *
 * Missing fulfillment on an older restaurant or order is treated as partner,
 * because those were all kitchen-portal restaurants. New admin-created slots
 * default to partner too (see events.addSlot), so they get a kitchen screen;
 * the admin switches a counter-only vendor to in_person.
 */
function normalizeFulfillment(value, fallback = 'partner') {
  const v = String(value || '').trim();
  if (v === 'partner' || v === 'in_person') return v;
  return fallback === 'in_person' ? 'in_person' : 'partner';
}

function fulfillmentOf(restaurantOrOrder) {
  if (restaurantOrOrder && (restaurantOrOrder.fulfillment === 'partner' || restaurantOrOrder.fulfillment === 'in_person')) {
    return restaurantOrOrder.fulfillment;
  }
  return 'partner';
}

function isInPerson(restaurantOrOrder) {
  return fulfillmentOf(restaurantOrOrder) === 'in_person';
}

function tipShareTo(fulfillment) {
  return fulfillment === 'in_person' ? 'business' : 'restaurant';
}

function tipDriverPercentFor(fulfillment, live) {
  const pct = fulfillment === 'in_person' ? live.tip_in_person_driver_percent : live.tip_driver_percent;
  const n = Number(pct);
  return Number.isFinite(n) ? Math.min(100, Math.max(0, n)) : 50;
}

/** Split a tip so the two shares always add up to the full amount. */
function splitTipCents(tipCents, driverPercent) {
  const tip = Math.max(0, Number(tipCents) || 0);
  const pct = Math.min(100, Math.max(0, Number(driverPercent) || 0));
  const driver = Math.round((tip * pct) / 100);
  return { tip_driver_cents: driver, tip_restaurant_cents: tip - driver };
}

/**
 * Amount to pay the cashier: food plus tax on the food only.
 * Delivery fee and tip are collected from the customer, not at the counter.
 */
function counterPayCents(order) {
  const food = Math.max(0, Number(order && order.subtotal_cents) || 0);
  const rate = Number(order && order.tax_rate_percent) || 0;
  const foodTax = Math.round(food * (Math.max(0, rate) / 100));
  return food + foodTax;
}

module.exports = {
  normalizeFulfillment,
  fulfillmentOf,
  isInPerson,
  tipShareTo,
  tipDriverPercentFor,
  splitTipCents,
  counterPayCents,
};
