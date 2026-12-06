/**
 * lockout.js - Wrong-code / wrong-password lockout for staff sign-in.
 *
 * After LOCKOUT_MAX_TRIES (default 5) wrong tries for the same IP + code (or
 * the same IP on the admin password), that key is locked for LOCKOUT_MINUTES
 * (default 5). Separately, one IP that sends many different wrong codes
 * (LOCKOUT_IP_MAX, default 20 in 15 minutes) is locked as a whole, so nobody
 * can walk through random codes. A right code clears its own key.
 * In memory: a server restart clears it (fine for a festival-sized app).
 */
const MAX = Math.max(1, Number(process.env.LOCKOUT_MAX_TRIES) || 5);
const MINUTES = Math.max(1, Number(process.env.LOCKOUT_MINUTES) || 5);
const IP_MAX = Math.max(MAX, Number(process.env.LOCKOUT_IP_MAX) || 20);
const IP_WINDOW_MS = 15 * 60e3;

const keys = new Map(); // key -> { n, first, until }

function norm(code) {
  return String(code || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 40);
}

function state(key) {
  const s = keys.get(key);
  if (!s) return null;
  const now = Date.now();
  if (s.until && s.until <= now) { keys.delete(key); return null; }
  if (!s.until && now - s.first > IP_WINDOW_MS) { keys.delete(key); return null; }
  return s;
}

function minutesLeft(s) {
  return Math.max(1, Math.ceil((s.until - Date.now()) / 60e3));
}

/** Is this sign-in blocked? Returns { locked, minutes, message } . */
function check(scope, ip, code) {
  for (const key of [`${scope}|${ip}|${norm(code)}`, `${scope}|${ip}|*`]) {
    const s = state(key);
    if (s && s.until) {
      const m = minutesLeft(s);
      return { locked: true, minutes: m, message: `Too many wrong tries. Locked for ${m} minute${m === 1 ? '' : 's'}; try again after that.` };
    }
  }
  return { locked: false };
}

function bump(key, max) {
  const s = state(key) || { n: 0, first: Date.now(), until: 0 };
  s.n += 1;
  if (s.n >= max) s.until = Date.now() + MINUTES * 60e3;
  keys.set(key, s);
  return s;
}

/** Record a wrong try. Returns how many tries are left before the lock (0 = now locked). */
function fail(scope, ip, code) {
  const s = bump(`${scope}|${ip}|${norm(code)}`, MAX);
  bump(`${scope}|${ip}|*`, IP_MAX);
  return Math.max(0, MAX - s.n);
}

/** A right code clears that IP + code key (the IP-wide counter keeps running). */
function success(scope, ip, code) {
  keys.delete(`${scope}|${ip}|${norm(code)}`);
}

function reset() { keys.clear(); }

module.exports = { check, fail, success, reset, MAX, MINUTES };
