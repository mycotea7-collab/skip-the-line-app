/**
 * logo.js - Restaurant card logos (the circle on the customer home page).
 * Stored on the restaurant record as a small data URL (png / jpeg / webp) or an https:// link to a hosted logo.
 * Client resizes before upload; this enforces the cap so the event file stays small.
 * On Render's free plan the event file is wiped on sleep/redeploy, so logos go too.
 */
const MAX_BYTES = 200 * 1024;
const MAX_CHARS = 280000; // ~200 KB of binary as base64, plus the header
const URL_KIND = /^https:\/\/[^\s"'<>]{4,480}$/i; // a link to a hosted logo (https only)
const KIND = /^data:image\/(png|jpeg|jpg|webp);base64,([A-Za-z0-9+/]+={0,2})$/i;

function byteLength(b64) {
  const pad = b64.endsWith('==') ? 2 : b64.endsWith('=') ? 1 : 0;
  return Math.floor((b64.length * 3) / 4) - pad;
}

/**
 * Accept a data URL, an empty string (clear the logo), or reject.
 * Throws Error with .status = 400.
 */
function validateLogo(value) {
  if (value === undefined) return undefined;
  if (value === null || value === '') return '';
  if (typeof value !== 'string') {
    throw Object.assign(new Error('Logo must be an image file.'), { status: 400 });
  }
  const s = value.trim();
  if (s.length > MAX_CHARS) {
    throw Object.assign(new Error('Logo must be 200 KB or smaller. Try a simpler photo.'), { status: 400 });
  }
  if (URL_KIND.test(s)) return s; // hosted logo link; the customer pages fall back to initials if it fails to load
  const m = KIND.exec(s);
  if (!m) {
    throw Object.assign(new Error('Use a PNG, JPG, or WebP image, or an https:// link to one.'), { status: 400 });
  }
  if (byteLength(m[2]) > MAX_BYTES) {
    throw Object.assign(new Error('Logo must be 200 KB or smaller. Try a simpler photo.'), { status: 400 });
  }
  return s;
}

module.exports = { validateLogo, MAX_BYTES };
