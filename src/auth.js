/**
 * auth.js - Dashboard protection.
 *
 * ADMIN: one password (ADMIN_PASSWORD, default "change-me" until you set one).
 *   - Normal sign-in PAGE at /admin/login (no browser pop-up). Signing in sets an
 *     HttpOnly cookie that holds an HMAC of the password, so changing ADMIN_PASSWORD
 *     signs everyone out. Cookie lasts 30 days.
 *   - HTTP Basic Auth (any username + the password) still works for scripts / curl.
 * RESTAURANTS / DRIVERS: their own QR token or short code (see tokens.js), or admin.
 * Only safe over HTTPS in production (Render gives you HTTPS automatically).
 */
const crypto = require('crypto');
const config = require('./config');
const lockout = require('./lockout');

const COOKIE = 'stl_admin';
const MAX_AGE_S = 30 * 24 * 3600;

function safeEqual(a, b) {
  const ab = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  return ab.length === bb.length && crypto.timingSafeEqual(ab, bb);
}

/** Session value = HMAC(password). Changes when the password changes. */
const sessionValue = () => crypto.createHmac('sha256', config.adminPassword).update('skip-the-line-admin-v1').digest('base64url');

function readCookie(req, name) {
  const m = (req.headers.cookie || '').split(/;\s*/).find((c) => c.startsWith(name + '='));
  return m ? decodeURIComponent(m.slice(name.length + 1)) : '';
}

/** Remember the public address the admin uses, if BASE_URL / RENDER_EXTERNAL_URL aren't set. */
function learnBaseUrl(req) {
  if (process.env.BASE_URL || process.env.RENDER_EXTERNAL_URL) return;
  const host = req.get('host');
  if (!host || !/^[a-z0-9.-]+(:\d+)?$/i.test(host)) return;
  const local = /^(localhost|127\.|0\.0\.0\.0)/i.test(host);
  if (local && config.learnedBaseUrl) return; // never swap a real address back to localhost
  config.learnedBaseUrl = `${req.protocol}://${host}`;
}

function isAdmin(req) {
  const header = req.headers.authorization || '';
  const [scheme, encoded] = header.split(' ');
  if (scheme === 'Basic' && encoded) {
    const decoded = Buffer.from(encoded, 'base64').toString('utf8');
    if (safeEqual(decoded.slice(decoded.indexOf(':') + 1), config.adminPassword)) return true;
  }
  const c = readCookie(req, COOKIE);
  return Boolean(c) && safeEqual(c, sessionValue());
}

/**
 * Admin only. Pages -> redirect to the sign-in page; API -> 401 JSON.
 * (No WWW-Authenticate header, so phones never show the confusing pop-up.)
 */
function requireAdmin(req, res, next) {
  // Scripts using HTTP Basic: wrong passwords count toward the same 5-try lockout as the sign-in page.
  const basic = /^Basic\s+\S/.test(req.headers.authorization || '');
  if (basic) {
    const lock = lockout.check('admin', req.ip, '');
    if (lock.locked) return res.status(429).json({ error: lock.message, locked: true, minutes: lock.minutes });
  }
  if (isAdmin(req)) {
    learnBaseUrl(req);
    return next();
  }
  const wantsPage = req.method === 'GET' && !req.originalUrl.startsWith('/api/') && (req.headers.accept || '').includes('text/html');
  if (wantsPage) return res.redirect(`/admin/login?next=${encodeURIComponent(req.originalUrl)}`);
  if (basic && !readCookie(req, COOKIE)) lockout.fail('admin', req.ip, '');
  return res.status(401).json({ error: 'Admin sign-in required. Go to /admin/login.' });
}

/** POST /api/admin-login { password } -> sets the session cookie.
 *  5 wrong passwords from one IP lock admin sign-in there for 5 minutes (lockout.js). */
function login(req, res) {
  const lock = lockout.check('admin', req.ip, '');
  if (lock.locked) return res.status(429).json({ error: lock.message, locked: true, minutes: lock.minutes });
  const password = String((req.body && req.body.password) || '').trim();
  if (!safeEqual(password, config.adminPassword)) {
    const left = lockout.fail('admin', req.ip, '');
    if (!left) return res.status(429).json({ error: lockout.check('admin', req.ip, '').message, locked: true, minutes: lockout.MINUTES });
    return res.status(401).json({ error: 'Wrong password. It is the ADMIN_PASSWORD set in Render (Environment).' });
  }
  lockout.success('admin', req.ip, '');
  learnBaseUrl(req);
  const secure = req.secure ? '; Secure' : '';
  res.set('Set-Cookie', `${COOKIE}=${sessionValue()}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${MAX_AGE_S}${secure}`);
  res.json({ ok: true, default_password: config.adminPassword === 'change-me' });
}

function logout(req, res) {
  res.set('Set-Cookie', `${COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`);
  res.json({ ok: true });
}

/**
 * Restaurant access: EITHER admin OR the restaurant's own QR token
 * (header "X-Restaurant-Token" or ?token=). A token only unlocks its own
 * restaurant: sets req.restaurantScope.
 */
function requireRestaurantOrAdmin(req, res, next) {
  const token = req.get('X-Restaurant-Token') || req.query.token;
  if (token) {
    const scope = require('./tokens').lookup(String(token));
    if (scope) {
      req.restaurantScope = scope;
      return next();
    }
    return res.status(401).json({ error: 'This restaurant link is not valid any more. Ask the organiser for a new QR code.' });
  }
  return requireAdmin(req, res, next);
}

/**
 * Driver access: EITHER admin OR the driver's own QR token
 * (header "X-Driver-Token" or ?token=). Sets req.driverScope = { id }.
 */
function requireDriverOrAdmin(req, res, next) {
  const token = req.get('X-Driver-Token') || req.query.token;
  if (token) {
    const d = require('./tokens').lookupDriver(String(token));
    if (d) {
      req.driverScope = d;
      return next();
    }
    return res.status(401).json({ error: 'This driver link is not valid any more. Ask the organiser for a new code.' });
  }
  return requireAdmin(req, res, next);
}

module.exports = { requireAdmin, requireRestaurantOrAdmin, requireDriverOrAdmin, isAdmin, login, logout };
