/**
 * notifications.js - Customer text messages (SMS via Twilio).
 *
 * Sends to the phone number collected at checkout, only if the customer left
 * the "Text me updates" box ticked (orders.sms_opt_in). Every message is
 * stored in the notifications table and shown per order on the admin page.
 *
 * DRY-RUN: if TWILIO_ACCOUNT_SID / TWILIO_AUTH_TOKEN / TWILIO_FROM are not all
 * set (or NOTIFY_DRY_RUN=1), nothing is sent - the text is printed to the
 * console and saved with status "dry_run". The whole app works without keys.
 *
 * Twilio is called with plain fetch (no extra npm package).
 * ASSUMPTION: US numbers; stored as 10 digits, sent as +1XXXXXXXXXX.
 */
const config = require('./config');
const { db } = require('./db');

const live = () => Boolean(config.twilioSid && config.twilioToken && config.twilioFrom && !config.notifyDryRun);

/** Format a time as "7:45 PM" in the app time zone (admin setting / APP_TZ, default America/New_York), never the host's (Render runs UTC). */
function clock(isoString) {
  let tz = config.tz || 'America/New_York';
  try { const live = require('./settings').live(); if (live && live.tz) tz = live.tz; } catch { /* settings not ready */ }
  try {
    return new Date(isoString).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', timeZone: tz });
  } catch {
    return new Date(isoString).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', timeZone: 'America/New_York' });
  }
}

/**
 * Text one order's customer. Returns the stored notification row.
 * @param {object} order  - orders row (needs id, customer_phone, sms_opt_in)
 * @param {string} kind   - pickup | eta_update | close | location
 * @param {string} body
 */
async function sendText(order, kind, body) {
  if (!order.sms_opt_in) return null;
  const to = `+1${String(order.customer_phone).replace(/\D/g, '').slice(-10)}`;
  let status = 'dry_run';
  let error = null;
  if (live()) {
    try {
      const res = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${config.twilioSid}/Messages.json`, {
        method: 'POST',
        headers: {
          Authorization: 'Basic ' + Buffer.from(`${config.twilioSid}:${config.twilioToken}`).toString('base64'),
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: new URLSearchParams({ To: to, From: config.twilioFrom, Body: body }),
        signal: AbortSignal.timeout(10000),
      });
      if (res.ok) status = 'sent';
      else { status = 'failed'; error = `Twilio ${res.status}: ${(await res.text()).slice(0, 200)}`; }
    } catch (e) {
      status = 'failed';
      error = e.message;
    }
  } else {
    console.log(`[sms dry-run] to ${to} (order #${order.id}, ${kind}): ${body}`);
  }
  const info = db
    .prepare('INSERT INTO notifications (order_id, kind, to_phone, body, status, error) VALUES (?, ?, ?, ?, ?, ?)')
    .run(order.id, kind, to, body, status, error);
  return db.prepare('SELECT * FROM notifications WHERE id = ?').get(info.lastInsertRowid);
}

function historyFor(orderId) {
  return db.prepare('SELECT kind, body, status, error, created_at FROM notifications WHERE order_id = ? ORDER BY id').all(orderId);
}

module.exports = { sendText, historyFor, clock, isLive: live };
