/**
 * routes/public.js - Customer API (no login).
 *
 *   GET  /api/config                    fee, tax, tips, payment mode for the UI
 *   GET  /api/restaurants               this weekend's restaurants + their order-window state
 *   GET  /api/restaurants/:id           one restaurant + menu
 *   GET  /api/zone-check?zip=           optional ZIP check (only used when ZONE_CHECK=on)
 *   POST /api/quote                     price a cart + tip (no order created)
 *   POST /api/orders                    place an order (location REQUIRED)
 *   GET  /api/orders/:id?token=         live status, stop #, ETA, driver position (polled)
 *   POST /api/orders/:id/location       customer re-shares location before pickup
 *   POST /api/orders/find               { code, phone } -> the order's tracking link ("Track your order")
 *
 * Customers can only order from a restaurant whose ONE-HOUR ORDER WINDOW is
 * open (see batches.js). Each order joins that window's batch.
 */
const express = require('express');
const config = require('../config');
const settings = require('../settings');
const { db } = require('../db');
const events = require('../events');
const batches = require('../batches');
const pricing = require('../pricing');
const { priceCart } = pricing;
const { checkZone } = require('../zones');
const { validateLocation } = require('../geo');
const { computeEta } = require('../eta');
const orders = require('../orders');
const payments = require('../payments');
const square = require('../square');
const cardPayments = require('../cardPayments');

const router = express.Router();

router.use((req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });

router.get('/config', (req, res) => {
  const live = settings.live();
  res.json({
    delivery_fee_cents: live.delivery_fee_cents,
    platform_delivery_cut_cents: live.platform_delivery_cut_cents,
    driver_delivery_share_cents: live.driver_delivery_share_cents,
    tax_rate: live.tax_rate_percent / 100,
    tax_rate_percent: live.tax_rate_percent,
    tax_on: live.tax_on,
    // Card payments: Square (in-app card form) when its env vars are set and the admin toggle is on.
    // Missing keys = cash only, nothing breaks. (Legacy Stripe Checkout still works if only STRIPE_SECRET_KEY is set.)
    payment_mode: payments.enabled && !square.configured() ? 'stripe' : 'pay_on_delivery',
    cardEnabled: square.enabled(),
    card_enabled: square.enabled(),
    card_provider: square.enabled() ? 'square' : null,
    square: square.publicInfo(),
    zone_check: live.zone_check,
    tip_presets_cents: config.tipPresetsCents,
    tip_percents: live.tip_percents,
    tip_driver_percent: live.tip_driver_percent,
    tip_restaurant_percent: live.tip_restaurant_percent,
    tip_in_person_driver_percent: live.tip_in_person_driver_percent,
    tip_in_person_business_percent: live.tip_in_person_business_percent,
    max_tip_cents: live.max_tip_cents,
    order_window_minutes: live.order_window_minutes,
    prep_minutes: live.prep_minutes,
    hourly_order_cap: live.hourly_order_cap,
    max_stops_per_driver: live.max_stops_per_driver,
    tz: live.tz || config.tz || 'America/New_York', // every page shows times in this zone
    storage_persistent: config.persistentStorage, // false = free plan: photos/menus are wiped on deploy/sleep
  });
});

const demoSeed = require('../demoSeed');

/** Public summary of a restaurant (never includes tokens or private fields). */
function publicRestaurant(eventId, r) {
  // The window a new order would join right now (current hour, next hour slot, or a pre-order window).
  const hours = events.hoursState(r);
  const w = hours.open ? batches.targetWindow(eventId, r.id) : null; // outside opening hours = closed
  const current = batches.getOpenBatch(eventId, r.id);
  return {
    id: r.id,
    name: r.name,
    listed: events.isListed(r), // has a name + at least one item (otherwise "Menu coming soon")
    item_count: (r.menu || []).filter((m) => m.available !== false).length,
    logo_text: r.logo_text || '',
    tagline: (r.tagline && !(demoSeed.isSampleTagline(r.tagline) && !demoSeed.isSampleName(r.name))) ? r.tagline : '',
    cuisine: (r.cuisine && !(demoSeed.isSampleCuisine(r.cuisine) && !demoSeed.isSampleName(r.name))) ? r.cuisine : '',
    image: r.image || '',
    all_sold_out: (r.menu || []).length > 0 && (r.menu || []).every((m) => m.available === false),
    sold_out_count: (r.menu || []).filter((m) => m.available === false).length,
    open: Boolean(w), // can order now (false when paused / not started yet)
    paused: Boolean(r.paused),
    fulfillment: events.fulfillmentOf(r),
    window_offset: batches.windowOffset(r), // windows close at :00 (0) or :30 (30) past the hour
    hours: hours.set ? { opens: hours.opens, closes: hours.closes, label: hours.label } : null,
    closed_hours: !hours.open,          // true = outside opening hours ("Closed - opens 7:00 AM")
    window: w ? {
      opens_at: w.opens_at, closes_at: w.closes_at, pickup_at: w.pickup_at,
      status: w.status,                // open | upcoming
      next_slot: !current || w.reason === 'full', // this order goes in a later window than the one running now
      reason: w.reason || null,        // 'full' = this hour hit the restaurant's order cap
    } : null,
    next_window: batches.nextScheduled(r),
  };
}

// Restaurants are loaded per weekend from the active event file (none are hardcoded).
// Slots with a name are shown (e.g. the starter "Restaurant 1" / "Restaurant 2");
// until one has menu items its card says "Menu coming soon". Nameless slots stay hidden.
router.get('/restaurants', (req, res) => {
  const ev = events.getActiveEvent();
  if (!ev) return res.json({ event: null, restaurants: [] });
  res.json({
    event: { id: ev.id, name: ev.name || '', dates: ev.dates || '', location: ev.location || null },
    restaurants: ev.restaurants.filter((r) => r.name && r.name.trim()).map((r) => publicRestaurant(ev.id, r)),
  });
});

router.get('/restaurants/:id', (req, res) => {
  const ev = events.getActiveEvent();
  const r = ev && ev.restaurants.find((x) => x.id === req.params.id);
  // Named restaurants open even before they add items (the page says "Menu coming soon"),
  // so tapping a card on the front page always does something. Ordering still needs items.
  if (!r || !(r.name && r.name.trim())) return res.status(404).json({ error: "That restaurant is not part of this weekend's line-up." });
  res.json({ eventId: ev.id, ...publicRestaurant(ev.id, r), menu: r.menu, event_location: ev.location || null });
});

router.get('/zone-check', (req, res) => res.json(checkZone(req.query.zip, true)));

/**
 * One restaurant per order. The order names ONE restaurant_id, and every item is priced from that restaurant's menu.
 * A client may also tag each line with the restaurant it came from; if any line says a different one
 * (a cart that mixed two restaurants), the whole request is refused instead of silently re-pricing it.
 */
function mixedRestaurants(body) {
  const rid = String((body && body.restaurant_id) || '');
  const lines = Array.isArray(body && body.items) ? body.items : [];
  return lines.some((l) => l && l.restaurant_id != null && String(l.restaurant_id) !== rid);
}
const ONE_RESTAURANT_MSG = 'One order can only include items from one restaurant. Clear your cart and start again at the restaurant you want.';

router.post('/quote', (req, res, next) => {
  try {
    if (mixedRestaurants(req.body)) return res.status(400).json({ error: ONE_RESTAURANT_MSG, code: 'ONE_RESTAURANT' });
    const r = events.getActiveRestaurant(req.body.restaurant_id);
    if (!r || !events.isListed(r)) return res.status(404).json({ error: 'Restaurant not open.' });
    // t183b: checkout asks with preview:true. Lines whose item or option sold out / was deleted are reported (line_problems)
    // instead of failing the whole quote, so checkout can keep showing them flagged "No longer available".
    if (req.body.preview === true && Array.isArray(req.body.items)) {
      const byId = new Map(r.menu.map((m) => [m.id, m]));
      const line_problems = req.body.items.map((l) => pricing.lineProblem(byId, l));
      const good = req.body.items.filter((_, i) => !line_problems[i]);
      const priced = pricing.priceCart(r, good, req.body.tip_cents, { allowEmpty: true });
      return res.json({ ...priced, line_problems, all_unavailable: good.length === 0 });
    }
    res.json(priceCart(r, req.body.items, req.body.tip_cents));
  } catch (e) {
    next(e);
  }
});

const windowInfo = (b) => ({ batch_id: b.id, opens_at: b.opens_at, closes_at: b.closes_at, pickup_at: b.pickup_at, status: b.status });

/** Trim a string field and enforce a max length. */
function clean(v, max) {
  return typeof v === 'string' ? v.trim().slice(0, max) : '';
}

/**
 * Place an order. Body:
 * {
 *   restaurant_id, items:[{id,qty}],
 *   customer: { name, phone },
 *   location: { lat, lng, accuracy_m, source:'gps'|'pin' },     // REQUIRED
 *   delivery: { campsite, location_note, address_line1, city, zip },
 *   tip_cents,     // optional (default 0 = no tip); split driver/restaurant (TIP_DRIVER_PERCENT)
 *   sms_opt_in,    // default true: text me "on the way", ETA updates, "driver is close"
 *   notes
 * }
 */
router.post('/orders', async (req, res, next) => {
  try {
    const b = req.body || {};
    if (mixedRestaurants(b)) return res.status(400).json({ error: ONE_RESTAURANT_MSG, code: 'ONE_RESTAURANT' });
    const ev = events.getActiveEvent();
    const restaurant = events.getActiveRestaurant(b.restaurant_id);
    if (!ev || !restaurant || !events.isListed(restaurant)) {
      return res.status(400).json({ error: 'That restaurant is not taking orders right now.' });
    }
    if (restaurant.paused) return res.status(409).json({ error: `${restaurant.name}: Not taking orders right now.` });
    const hours = events.hoursState(restaurant);
    if (!hours.open) return res.status(409).json({ error: `${restaurant.name} is closed right now. Hours: ${hours.label}.` });
    // Missed the window? The order is not refused - it joins the next hour slot.
    const plan = batches.targetWindow(ev.id, restaurant.id);
    if (!plan) return res.status(409).json({ error: `${restaurant.name} isn't taking orders yet. Check back soon.` });

    const errors = [];
    const c = b.customer || {};
    const d = b.delivery || {};
    const name = clean(c.name, 100);
    const phone = clean(c.phone, 30);
    if (name.length < 2) errors.push('Name is required.');
    // ASSUMPTION: US phone numbers (10 digits, optional leading 1).
    const digits = phone.replace(/\D/g, '');
    if (!(digits.length === 10 || (digits.length === 11 && digits.startsWith('1')))) {
      errors.push('A valid 10-digit phone number is required.');
    }
    // Location is REQUIRED (GPS or map pin) and checked server-side.
    const loc = validateLocation(b.location, ev.location);
    if (!loc.ok) errors.push(loc.reason);
    // ZIP only matters for street addresses when ZONE_CHECK=on.
    const live = settings.live();
    const line1 = clean(d.address_line1, 200);
    const zone = checkZone(d.zip, live.zone_check && Boolean(line1));
    if (!zone.ok) errors.push(zone.reason);
    if (errors.length) return res.status(400).json({ error: errors.join(' '), errors });

    // How will they pay? Cash on delivery is always allowed. Card needs Square configured + switched on.
    const pay = b.payment && typeof b.payment === 'object' ? b.payment : {};
    const wantsCard = pay.method === 'card';
    const stripeFlow = payments.enabled && !square.configured(); // legacy hosted Stripe Checkout
    const squareFlow = wantsCard && square.enabled();
    const sourceId = typeof pay.source_id === 'string' ? pay.source_id.trim().slice(0, 200) : '';
    if (wantsCard && !squareFlow && !stripeFlow) {
      return res.status(400).json({ error: 'Card payments are not available right now. Choose cash on delivery.', code: 'CARD_UNAVAILABLE' });
    }
    if (squareFlow && !sourceId) return res.status(400).json({ error: 'Enter your card details, or choose cash on delivery.', code: 'CARD_MISSING' });

    const priced = priceCart(restaurant, b.items, b.tip_cents); // throws 400 on bad cart / tip
    const batch = plan.id ? plan : batches.targetWindow(ev.id, restaurant.id, { create: true });

    const order = orders.createOrder({
      event_id: ev.id,
      restaurant_id: restaurant.id,
      restaurant_name: restaurant.name,
      ...priced,
      customer_name: name,
      customer_phone: digits.slice(-10),
      lat: loc.lat,
      lng: loc.lng,
      location_accuracy_m: loc.accuracy_m,
      location_source: loc.source,
      location_updated_at: new Date().toISOString(),
      batch_id: batch.id,
      sms_opt_in: b.sms_opt_in === false ? 0 : 1,
      campsite: clean(d.campsite, 40) || null,
      location_note: clean(d.location_note, 300) || null,
      address_line1: line1 || null,
      city: clean(d.city, 100) || null,
      zip: zone.zip,
      notes: clean(b.notes, 500) || null,
      payment_method: squareFlow ? 'square_card' : stripeFlow ? 'stripe' : 'pay_on_delivery',
      payment_status: squareFlow || stripeFlow ? 'awaiting_payment' : 'due_on_delivery',
    });

    const statusUrl = `/order.html?id=${order.id}&token=${order.public_token}`;
    const trackUrl = `/t/${order.public_token}`; // unguessable link, no id, no login
    if (squareFlow) {
      // Charge food + $ delivery fee + tax + in-app tip (= total_cents) on the server. The order stays hidden
      // from kitchens and drivers (awaiting_payment) until Square says COMPLETED.
      const key = square.newIdempotencyKey();
      db.prepare('UPDATE orders SET square_idempotency_key = ? WHERE id = ?').run(key, order.id);
      const cancelUnpaid = (why) => {
        orders.setStatus(order.id, 'cancelled', why);
        if (order.batch_id) { try { batches.refreshStatus(order.batch_id); } catch { /* ignore */ } }
      };
      let charge;
      try {
        charge = await square.createPayment({
          sourceId, amountCents: order.total_cents, idempotencyKey: key,
          referenceId: order.id, note: `SKIP THE LINE order #${order.id}`,
        });
      } catch (e) {
        if (e instanceof square.SquareError) {
          console.error('[square] charge failed for order', order.id, e.code); // never the token or the card
          cancelUnpaid(e.definite ? `Card not charged (${e.code})` : `Card payment could not be confirmed (${e.code}) - check the Square dashboard for ${key}`);
          return res.status(e.definite ? 402 : 502).json({ error: e.message, code: e.code });
        }
        cancelUnpaid('Card payment error');
        throw e;
      }
      if (charge.status !== 'COMPLETED' || !charge.id) {
        console.error('[square] unexpected payment status for order', order.id, charge.status);
        cancelUnpaid(`Card payment not completed (${charge.status || 'unknown'})`);
        return res.status(402).json({ error: 'We could not complete that card payment. Try another card or pay cash on delivery.', code: 'NOT_COMPLETED' });
      }
      cardPayments.recordSquarePaid(order.id, charge);
      const paidOrder = orders.getOrder(order.id);
      if (paidOrder.status === 'cancelled') {
        // The window closed while the card was being charged: give the money straight back.
        await cardPayments.refundOrder(order.id, { by: 'auto' }).catch((e) => console.error('[square] auto refund failed', order.id, e.message));
        return res.status(409).json({ error: 'That order window closed before your payment finished. Your card was refunded. Please order again.', code: 'WINDOW_CLOSED' });
      }
      await require('../deliveryAlerts').sendOrderCode(paidOrder).catch((e) => console.error('[sms code]', e));
      return res.status(201).json({ order_id: order.id, token: order.public_token, status_url: statusUrl, track_url: trackUrl, window: windowInfo(batch), order: orders.publicView(orders.getOrder(order.id)) });
    }
    if (stripeFlow) {
      const session = await payments.createCheckoutSession(order);
      db.prepare('UPDATE orders SET stripe_session_id = ? WHERE id = ?').run(session.id, order.id);
      return res.status(201).json({ order_id: order.id, token: order.public_token, checkout_url: session.url, status_url: statusUrl, window: windowInfo(batch) });
    }
    // Text the 4-digit handoff code to the phone they typed (dry-run without Twilio keys).
    await require('../deliveryAlerts').sendOrderCode(order).catch((e) => console.error('[sms code]', e));
    res.status(201).json({ order_id: order.id, token: order.public_token, status_url: statusUrl, track_url: trackUrl, window: windowInfo(batch), order: orders.publicView(order) });
  } catch (e) {
    next(e);
  }
});

/**
 * "Already ordered? Track your order": the 4-digit code + the phone number used at
 * checkout -> that order's tracking link. Codes are unique among open orders; the
 * phone makes a guessed code useless. Wrong tries are rate-limited per IP.
 */
const findFails = new Map(); // ip -> { n, since }
router.post('/orders/find', (req, res) => {
  const f = findFails.get(req.ip);
  if (f && Date.now() - f.since < 10 * 60e3 && f.n >= 15) return res.status(429).json({ error: 'Too many tries. Wait 10 minutes.' });
  const code = String((req.body && req.body.code) || '').replace(/\D/g, '');
  const phone = String((req.body && req.body.phone) || '').replace(/\D/g, '').slice(-10);
  const hit = code.length === 4 && phone.length === 10 && db
    .prepare("SELECT id, public_token FROM orders WHERE delivery_code = ? AND customer_phone = ? AND status != 'cancelled' AND created_at > datetime('now','-3 days') ORDER BY id DESC LIMIT 1")
    .get(code, phone);
  if (!hit) {
    const cur = f && Date.now() - f.since < 10 * 60e3 ? f : { n: 0, since: Date.now() };
    cur.n += 1; findFails.set(req.ip, cur);
    return res.status(404).json({ error: 'No order found with that code.' });
  }
  res.json({ status_url: `/order.html?id=${hit.id}&token=${hit.public_token}`, track_url: `/t/${hit.public_token}` });
});

/** Look up an order by id + secret token (from the status link). */
function findOrder(req) {
  const token = String(req.query.token || (req.body && req.body.token) || '');
  const byToken = req.params.token ? tokenToOrder(req.params.token) : null; // /t/<token> style: the token alone finds the order
  const order = byToken || orders.getOrder(Number(req.params.id));
  return order && token_ok(order, byToken ? req.params.token : token) ? order : null;
}
const token_ok = (order, token) => typeof token === 'string' && token.length >= 16 && order.public_token === token;
function tokenToOrder(token) {
  if (!/^[a-f0-9]{16,64}$/i.test(String(token))) return null;
  const row = db.prepare('SELECT id FROM orders WHERE public_token = ?').get(String(token));
  return row ? orders.getOrder(row.id) : null;
}

/** Live status page data: status, stop #, ETA, driver position (only while out for delivery). */
router.get(['/orders/:id', '/track/:token'], async (req, res, next) => {
  try {
    let order = findOrder(req);
    if (!order) return res.status(404).json({ error: 'Order not found.' });

    // Returning from Stripe: verify payment server-side (never trust the URL alone).
    if (payments.enabled && order.payment_status === 'awaiting_payment' && req.query.session_id === order.stripe_session_id) {
      const { paid } = await payments.isSessionPaid(order.stripe_session_id);
      if (paid) markPaid(order.id);
      order = orders.getOrder(order.id);
    }
    const view = orders.publicView(order);
    view.eta = computeEta(order);
    const batch = order.batch_id && batches.getBatch(order.batch_id);
    const r = batch && events.getRestaurant(batch.event_id, batch.restaurant_id);
    view.restaurant_pin = r && Number.isFinite(r.lat) ? { lat: r.lat, lng: r.lng } : null;
    view.restaurant_logo = (r && r.image) || '';
    view.restaurant_logo_text = (r && r.logo_text) || '';
    view.track_url = `/t/${order.public_token}`;
    // The driver's dot is only shown while the order is out for delivery, and only if their phone has reported lately.
    view.driver_position = null;
    view.driver_location = 'not_yet';            // not_yet | shared | stale | n/a (tells the page what to say)
    if (['delivered', 'cancelled'].includes(order.status)) view.driver_location = 'n/a';
    if (order.status === 'out_for_delivery' && order.driver_id) {
      const d = db.prepare('SELECT lat, lng, location_at FROM drivers WHERE id = ?').get(order.driver_id);
      if (d && d.lat != null) {
        const age = d.location_at ? Date.now() - Date.parse(d.location_at) : Infinity;
        view.driver_location = age < 10 * 60 * 1000 ? 'shared' : 'stale';
        if (view.driver_location === 'shared') view.driver_position = { lat: d.lat, lng: d.lng, at: d.location_at };
      }
    }
    res.json(view);
  } catch (e) {
    next(e);
  }
});

/** Customer moved? Live (or manual) location until delivered/cancelled. Body: { token, location }. Auth is the order's tracking token. */
router.post('/orders/:id/location', async (req, res, next) => {
  try {
    const order = findOrder(req);
    if (!order) return res.status(404).json({ error: 'Order not found.' });
    if (['delivered', 'cancelled'].includes(order.status)) {
      return res.status(409).json({ error: 'This order is finished, so we are no longer updating its location.' });
    }
    const ev = events.loadEvent(order.event_id);
    const loc = validateLocation(req.body && req.body.location, ev && ev.location);
    if (!loc.ok) return res.status(400).json({ error: loc.reason });
    const { distanceM } = require('../geo');
    const moved = distanceM({ lat: order.lat, lng: order.lng }, loc);
    const last = order.location_updated_at ? Date.parse(order.location_updated_at) : 0;
    const recent = last && (Date.now() - last) < 15000 && moved < 10;
    if (!recent) {
      db.prepare("UPDATE orders SET lat = ?, lng = ?, location_accuracy_m = ?, location_source = ?, location_updated_at = ?, updated_at = datetime('now') WHERE id = ?")
        .run(loc.lat, loc.lng, loc.accuracy_m, loc.source, new Date().toISOString(), order.id);
      // Don't flood the history with live pings; log a manual pin/GPS change.
      if (loc.source !== 'live') orders.addOrderEvent(order.id, order.status, 'Customer updated location');
      // Re-plan only when the pin actually moved a noticeable amount.
      if (order.driver_id && order.batch_id && moved >= 40) await require('../dispatch').rerouteDriver(order.batch_id, order.driver_id);
    }
    res.json(orders.publicView(orders.getOrder(order.id)));
  } catch (e) {
    next(e);
  }
});

/** Mark an order paid (shared by redirect check and webhook). */
function markPaid(orderId) {
  const r = db.prepare("UPDATE orders SET payment_status = 'paid' WHERE id = ? AND payment_status = 'awaiting_payment'").run(orderId);
  if (r.changes) {
    orders.addOrderEvent(orderId, 'placed', 'Paid via Stripe');
    require('../deliveryAlerts').sendOrderCode(orders.getOrder(orderId)).catch((e) => console.error('[sms code]', e));
  }
}

module.exports = { router, markPaid };
