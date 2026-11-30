/**
 * siteVerification.js - Google Search Console "HTML tag" verification for the home page.
 *
 * To verify the site, either:
 *   - set the env var GOOGLE_SITE_VERIFICATION in Render, OR
 *   - paste the code into GOOGLE_SITE_VERIFICATION_CODE below and push.
 * Paste only the content="..." part, or the whole <meta ...> tag; both work.
 * The env var wins when both are set.
 */
const GOOGLE_SITE_VERIFICATION_CODE = ''; // <- paste here, e.g. 'abc123XYZ...'

const fs = require('fs');
const path = require('path');

function code() {
  const raw = String(process.env.GOOGLE_SITE_VERIFICATION || GOOGLE_SITE_VERIFICATION_CODE || '').trim();
  const m = raw.match(/content\s*=\s*["']([^"']+)["']/i); // a whole pasted <meta> tag
  const v = (m ? m[1] : raw).trim();
  return /^[A-Za-z0-9_\-.:=+/]{1,200}$/.test(v) ? v : '';
}

const INDEX = path.join(__dirname, '..', 'public', 'index.html');
/** Express handler: the home page, with the verification <meta> added to <head> when a code is set. */
function serveIndex(req, res) {
  let html = fs.readFileSync(INDEX, 'utf8');
  const c = code();
  if (c) html = html.replace('</head>', `  <meta name="google-site-verification" content="${c}" />\n</head>`);
  res.type('html').set('Cache-Control', 'no-cache').send(html);
}

module.exports = { code, serveIndex, GOOGLE_SITE_VERIFICATION_CODE };
