/**
 * payouts.js - Restaurant settlement per event (admin Money view).
 *
 * For each restaurant in an event:
 *   food sales        subtotal of every order that was not cancelled
 *   refunds           food on orders refunded to the customer's card (taken off what is owed)
 *   paid at counter   food on "I order in person" orders: paid at the counter, never owed
 *   owner cut         settings.owner_cut_percent of partner food (default 0)
 *   tip share         the restaurant's share of in-app tips (Partner restaurants:
 *                     settings.tip_restaurant_percent, 50% by default). In-person
 *                     tip shares go to the business (Michael), so they are not owed.
 *   Square vs cash    food paid by card (Square in app / booth) vs cash on delivery
 *   amount owed       partner food - refunds - owner cut + tip share
 *   paid / balance    "Mark paid" records a payout row; balance = owed - paid
 *
 * Business rules are untouched: the $10 delivery fee split (60/40 business /
 * driver) and driver tips are not part of what a restaurant is owed; cash tips
 * go 100% to the driver and are never tracked.
 */
const { db } = require('./db');
const events = require('./events');
const settings = require('./settings');
const fulfillmentMod = require('./fulfillment');

db.exec(`CREATE TABLE IF NOT EXISTS payouts (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id      TEXT NOT NULL,
  restaurant_id TEXT NOT NULL,
  amount_cents  INTEGER NOT NULL,
  method        TEXT,
  note          TEXT,
  paid_at       TEXT NOT NULL DEFAULT (datetime('now'))
)`);

const CARD = ['square_card', 'stripe', 'card_booth'];

function settlement(eventId) {
  const ev = eventId ? events.loadEvent(eventId) : events.getActiveEvent();
  if (!ev) return { event_id: eventId || null, event_name: '', restaurants: [], totals: null };
  const cut = settings.live().owner_cut_percent;
  const rows = db.prepare(
    `SELECT id, restaurant_id, restaurant_name, subtotal_cents, total_cents, tip_restaurant_cents, fulfillment, tip_share_to,
            payment_method, payment_status, refunded_cents, status, created_at
     FROM orders WHERE event_id = ? AND IFNULL(payment_status,'') != 'awaiting_payment'`
  ).all(ev.id);
  const paidRows = db.prepare('SELECT * FROM payouts WHERE event_id = ? ORDER BY id').all(ev.id);
  const ids = [...new Set([...ev.restaurants.filter((r) => r.name).map((r) => r.id), ...rows.map((o) => o.restaurant_id)])];
  const buildRow = ({ id, name, fulfillment, mine, pays, wiped }) => {
    const t = { orders: 0, food: 0, refunds: 0, counter: 0, partner: 0, tip: 0, bizTip: 0, card: 0, cash: 0, refundedOrders: 0 };
    mine.forEach((o) => {
      const refunded = o.payment_status === 'refunded';
      if (o.status === 'cancelled' && !refunded) return;
      const mode = fulfillmentMod.fulfillmentOf(o);
      const food = o.subtotal_cents || 0;
      t.orders += 1;
      t.food += food;
      if (CARD.includes(o.payment_method)) t.card += food; else t.cash += food;
      if (mode === 'in_person') { t.counter += food; } else { t.partner += food; }
      if (refunded) {
        t.refundedOrders += 1;
        if (mode !== 'in_person') t.refunds += Math.min(food, o.refunded_cents || o.total_cents || food);
        return; // no tip share on a refunded order
      }
      const shareTo = o.tip_share_to || fulfillmentMod.tipShareTo(mode);
      if (shareTo === 'business') t.bizTip += o.tip_restaurant_cents || 0;
      else t.tip += o.tip_restaurant_cents || 0;
    });
    const net = Math.max(0, t.partner - t.refunds);
    const ownerCut = Math.round((net * cut) / 100);
    const owed = net - ownerCut + t.tip;
    const paid = pays.reduce((n, p) => n + p.amount_cents, 0);
    return {
      id,
      name,
      ...(wiped ? { wiped: true } : {}),
      fulfillment,
      orders: t.orders,
      food_sales_cents: t.food,
      refunds_cents: t.refunds,
      refunded_orders: t.refundedOrders,
      paid_at_counter_cents: t.counter,
      owner_cut_cents: ownerCut,
      tip_share_cents: t.tip,
      business_tip_cents: t.bizTip,
      square_food_cents: t.card,
      cash_food_cents: t.cash,
      owed_cents: owed,
      paid_cents: paid,
      balance_cents: owed - paid,
      status: owed <= 0 ? 'nothing_owed' : paid >= owed ? 'paid' : paid > 0 ? 'part_paid' : 'unpaid',
      last_paid_at: pays.length ? pays[pays.length - 1].paid_at : null,
      payouts: pays.map((p) => ({ id: p.id, amount_cents: p.amount_cents, method: p.method, note: p.note, paid_at: p.paid_at })),
    };
  };
  const hasBillable = (list) => list.some((o) => o.status !== 'cancelled' || o.payment_status === 'refunded');
  const list = [];
  ids.forEach((rid) => {
    const r = ev.restaurants.find((x) => x.id === rid) || {};
    const mine = rows.filter((o) => o.restaurant_id === rid);
    const history = Array.isArray(r.wipe_history) ? r.wipe_history : [];
    const curFulfillment = events.fulfillmentOf ? events.fulfillmentOf(r) : fulfillmentMod.fulfillmentOf(r);
    if (!history.length) {
      list.push(buildRow({
        id: rid,
        name: r.name || (mine[0] && mine[0].restaurant_name) || rid,
        fulfillment: curFulfillment,
        mine,
        pays: paidRows.filter((p) => p.restaurant_id === rid),
      }));
      return;
    }
    // t189: keep each wiped kitchen's pre-wipe orders/payouts in its own settlement row
    // so reusing a slot in the same event never merges two kitchens' money.
    let prevOrderMax = 0;
    let prevPayoutMax = 0;
    history.forEach((h, i) => {
      const orderMax = Number(h.max_order_id || 0);
      const payoutMax = Number(h.max_payout_id || 0);
      const eraKey = `${rid}::w${i + 1}`;
      const eraOrders = mine.filter((o) => o.id > prevOrderMax && o.id <= orderMax);
      const eraPays = paidRows.filter((p) => p.restaurant_id === eraKey || (p.restaurant_id === rid && p.id > prevPayoutMax && p.id <= payoutMax));
      if (hasBillable(eraOrders) || eraPays.length) {
        list.push(buildRow({
          id: eraKey,
          name: h.name || (eraOrders[0] && eraOrders[0].restaurant_name) || rid,
          fulfillment: h.fulfillment || curFulfillment,
          mine: eraOrders,
          pays: eraPays,
          wiped: true,
        }));
      }
      prevOrderMax = orderMax;
      prevPayoutMax = payoutMax;
    });
    const curOrders = mine.filter((o) => o.id > prevOrderMax);
    const curPays = paidRows.filter((p) => p.restaurant_id === rid && p.id > prevPayoutMax);
    if (String(r.name || '').trim() || hasBillable(curOrders) || curPays.length) {
      list.push(buildRow({
        id: rid,
        name: r.name || (curOrders[0] && curOrders[0].restaurant_name) || rid,
        fulfillment: curFulfillment,
        mine: curOrders,
        pays: curPays,
      }));
    }
  });
  const sum = (k) => list.reduce((n, r) => n + r[k], 0);
  return {
    event_id: ev.id,
    event_name: ev.name || ev.id,
    owner_cut_percent: cut,
    tip_restaurant_percent: settings.live().tip_restaurant_percent,
    restaurants: list,
    totals: {
      orders: sum('orders'), food_sales_cents: sum('food_sales_cents'), refunds_cents: sum('refunds_cents'),
      paid_at_counter_cents: sum('paid_at_counter_cents'), owner_cut_cents: sum('owner_cut_cents'),
      tip_share_cents: sum('tip_share_cents'), business_tip_cents: sum('business_tip_cents'),
      square_food_cents: sum('square_food_cents'), cash_food_cents: sum('cash_food_cents'),
      owed_cents: sum('owed_cents'), paid_cents: sum('paid_cents'), balance_cents: sum('balance_cents'),
    },
    note: 'Owed = partner food − refunds − owner cut + restaurant tip share. In-person food is paid at the counter and their tip share goes to the business, so neither is owed. Delivery fees (business / driver split) and driver tips are not part of restaurant payouts; cash tips are 100% the driver\'s.',
  };
}

/** Record that Michael paid a restaurant. Default amount = the current balance. */
function markPaid({ event_id, restaurant_id, amount_cents, method, note }) {
  const s = settlement(event_id);
  const r = s.restaurants.find((x) => x.id === restaurant_id);
  if (!r) throw Object.assign(new Error('That restaurant is not in this event.'), { status: 404 });
  const amount = amount_cents == null || amount_cents === '' ? r.balance_cents : Math.round(Number(amount_cents));
  if (!Number.isFinite(amount) || amount <= 0) throw Object.assign(new Error('Nothing left to pay this restaurant.'), { status: 400 });
  if (amount > 10000000) throw Object.assign(new Error('That amount is too large.'), { status: 400 });
  const m = ['cash', 'square', 'check', 'other'].includes(String(method || '')) ? String(method) : 'other';
  const info = db.prepare('INSERT INTO payouts (event_id, restaurant_id, amount_cents, method, note) VALUES (?, ?, ?, ?, ?)')
    .run(s.event_id, restaurant_id, amount, m, String(note || '').slice(0, 200) || null);
  return { id: info.lastInsertRowid, amount_cents: amount, restaurant: settlement(s.event_id).restaurants.find((x) => x.id === restaurant_id) };
}

function undo(id) {
  const r = db.prepare('DELETE FROM payouts WHERE id = ?').run(Number(id));
  if (!r.changes) throw Object.assign(new Error('Payout not found.'), { status: 404 });
  return { ok: true };
}

const d2 = (c) => (c / 100).toFixed(2);
function csvCell(v) {
  const s = String(v == null ? '' : v);
  const safe = /^[=+\-@\t\r]/.test(s) ? `'${s}` : s; // no spreadsheet formulas
  return /[",\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

function csv(eventId) {
  const s = settlement(eventId);
  const head = ['Event', 'Restaurant', 'Type', 'Orders', 'Food sales', 'Refunds', 'Paid at counter', 'Owner cut', 'Tip share', 'Square food', 'Cash food', 'Amount owed', 'Paid', 'Balance', 'Status', 'Last paid'];
  const lines = [head.join(',')];
  s.restaurants.forEach((r) => lines.push([
    s.event_name, r.name, r.fulfillment === 'in_person' ? 'In person' : 'Partner', r.orders,
    d2(r.food_sales_cents), d2(r.refunds_cents), d2(r.paid_at_counter_cents), d2(r.owner_cut_cents), d2(r.tip_share_cents),
    d2(r.square_food_cents), d2(r.cash_food_cents), d2(r.owed_cents), d2(r.paid_cents), d2(r.balance_cents), r.status, r.last_paid_at || '',
  ].map(csvCell).join(',')));
  if (s.totals) {
    const t = s.totals;
    lines.push(['Total', '', '', t.orders, d2(t.food_sales_cents), d2(t.refunds_cents), d2(t.paid_at_counter_cents), d2(t.owner_cut_cents), d2(t.tip_share_cents), d2(t.square_food_cents), d2(t.cash_food_cents), d2(t.owed_cents), d2(t.paid_cents), d2(t.balance_cents), '', ''].map(csvCell).join(','));
  }
  return { filename: `payouts-${s.event_id || 'none'}.csv`, body: lines.join('\n') + '\n' };
}

module.exports = { settlement, markPaid, undo, csv };
