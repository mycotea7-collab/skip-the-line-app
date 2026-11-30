/**
 * auth.js - MINIMAL dashboard protection via HTTP Basic Auth.
 *
 * Any username + the ADMIN_PASSWORD from .env. The browser shows its own
 * login prompt. This is intentionally simple for a first version:
 *   - one shared password for restaurant, driver and admin dashboards
 *   - no per-restaurant or per-driver accounts
 *   - only safe over HTTPS in production (Basic Auth is not encrypted)
 * See README "Assumptions to confirm".
 */
const crypto = require('crypto');
const config = require('./config');

function safeEqual(a, b) {
  const ab = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  return ab.length === bb.length && crypto.timingSafeEqual(ab, bb);
}

function requireAdmin(req, res, next) {
  const header = req.headers.authorization || '';
  const [scheme, encoded] = header.split(' ');
  if (scheme === 'Basic' && encoded) {
    const decoded = Buffer.from(encoded, 'base64').toString('utf8');
    const password = decoded.slice(decoded.indexOf(':') + 1);
    if (safeEqual(password, config.adminPassword)) return next();
  }
  res.set('WWW-Authenticate', 'Basic realm="Dashboard", charset="UTF-8"');
  return res.status(401).send('Login required');
}

module.exports = { requireAdmin };

/**
 * Restaurant access: EITHER the admin password (Basic Auth) OR the
 * restaurant's own QR token (header "X-Restaurant-Token" or ?token=).
 * A token only unlocks its own restaurant: sets req.restaurantScope.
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

module.exports.requireRestaurantOrAdmin = requireRestaurantOrAdmin;

/**
 * Driver access: EITHER the admin password OR the driver's own QR token
 * (header "X-Driver-Token" or ?token=). A token only unlocks that driver:
 * sets req.driverScope = { id }.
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

module.exports.requireDriverOrAdmin = requireDriverOrAdmin;
