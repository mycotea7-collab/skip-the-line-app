// fulfillment-test.js - partner vs in-person tips, defaults, and counter pay.
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'stl-fulfill-'));
fs.mkdirSync(path.join(tmp, 'events'));
process.env.DB_PATH = path.join(tmp, 't.db');
process.env.EVENTS_DIR = path.join(tmp, 'events');
process.env.ADMIN_PASSWORD = 'test';
process.env.TIP_DRIVER_PERCENT = '50';
process.env.TIP_IN_PERSON_DRIVER_PERCENT = '50';
process.env.NOTIFY_DRY_RUN = '1';

const fulfillment = require('../src/fulfillment');
const settings = require('../src/settings');
const pricing = require('../src/pricing');
const events = require('../src/events');

settings.seedFromEnv();
const out = [];
const fail = [];
function check(name, actual, want) {
  const a = String(actual);
  const ok = a === String(want);
  out.push((ok ? 'ok ' : 'FAIL ') + name + (ok ? '' : ` got=${a} want=${want}`));
  if (!ok) fail.push(name);
}

check('legacy missing type is partner', fulfillment.fulfillmentOf({}), 'partner');
check('explicit in_person', fulfillment.fulfillmentOf({ fulfillment: 'in_person' }), 'in_person');
check('normalize junk falls back', fulfillment.normalizeFulfillment('nope', 'in_person'), 'in_person');
check('tip share partner -> restaurant', fulfillment.tipShareTo('partner'), 'restaurant');
check('tip share in-person -> business', fulfillment.tipShareTo('in_person'), 'business');
check('counter pay food only, no tax', fulfillment.counterPayCents({ subtotal_cents: 1250, tax_rate_percent: 0 }), 1250);
check('counter pay includes food tax only', fulfillment.counterPayCents({ subtotal_cents: 1000, tax_rate_percent: 10, delivery_fee_cents: 1000 }), 1100);
check('50/50 split adds up', JSON.stringify(fulfillment.splitTipCents(500, 50)), JSON.stringify({ tip_driver_cents: 250, tip_restaurant_cents: 250 }));
check('odd cent goes to driver then remainder', JSON.stringify(fulfillment.splitTipCents(101, 50)), JSON.stringify({ tip_driver_cents: 51, tip_restaurant_cents: 50 }));

const ev = events.saveEvent({ id: 'fulfill-test', name: 'Test', restaurants: [] });
events.setActiveEventId(ev.id);
const slot = events.addSlot('fulfill-test');
check('admin-created slot defaults to partner (gets a kitchen screen)', slot.fulfillment, 'partner');

events.updateRestaurant('fulfill-test', slot.id, {
  name: 'Festival Tacos',
  fulfillment: 'in_person',
  menu: events.normaliseMenu([{ name: 'Taco', price: 5 }]),
});
const partner = events.addSlot('fulfill-test');
events.updateRestaurant('fulfill-test', partner.id, {
  name: 'Partner Grill',
  fulfillment: 'partner',
  menu: events.normaliseMenu([{ name: 'Burger', price: 10 }]),
});

const taco = events.getRestaurant('fulfill-test', slot.id);
const grill = events.getRestaurant('fulfill-test', partner.id);
const qIn = pricing.priceCart(taco, [{ id: taco.menu[0].id, qty: 2 }], 500);
const qP = pricing.priceCart(grill, [{ id: grill.menu[0].id, qty: 1 }], 500);
check('in-person quote snapshots type', [qIn.fulfillment, qIn.tip_share_to, qIn.tip_driver_percent, qIn.tip_driver_cents, qIn.tip_restaurant_cents].join(), 'in_person,business,50,250,250');
check('partner quote snapshots type', [qP.fulfillment, qP.tip_share_to, qP.tip_driver_percent, qP.tip_driver_cents].join(), 'partner,restaurant,50,250');

settings.save({ tip_in_person_driver_percent: 60, tip_in_person_business_percent: 40, tip_driver_percent: 50, tip_restaurant_percent: 50 });
const qIn2 = pricing.priceCart(taco, [{ id: taco.menu[0].id, qty: 1 }], 1000);
const qP2 = pricing.priceCart(grill, [{ id: grill.menu[0].id, qty: 1 }], 1000);
check('in-person uses its own split', [qIn2.tip_driver_percent, qIn2.tip_driver_cents, qIn2.tip_restaurant_cents, qIn2.tip_share_to].join(), '60,600,400,business');
check('partner split is unchanged', [qP2.tip_driver_percent, qP2.tip_driver_cents, qP2.tip_restaurant_cents, qP2.tip_share_to].join(), '50,500,500,restaurant');

const live = settings.live();
check('settings expose both splits', [live.tip_driver_percent, live.tip_restaurant_percent, live.tip_in_person_driver_percent, live.tip_in_person_business_percent].join(), '50,50,60,40');

try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
if (fail.length) {
  console.log(out.join('\n'));
  console.log('fulfillment-test: failed ' + fail.join(', '));
  process.exit(1);
}
console.log('fulfillment-test: ok');
