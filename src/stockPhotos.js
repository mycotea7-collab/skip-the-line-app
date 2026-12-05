/**
 * stockPhotos.js - Free stock food photos for menu items.
 *
 * Search order:
 *   1. Unsplash / Pexels, only when an API key is set in the environment
 *   2. Openverse (CC-licensed, no key) — the default source
 *   3. Wikimedia Commons, to fill in if Openverse is short
 *
 * Image bytes are fetched only for URLs this module just returned, so the
 * proxy cannot be used as an open download tool.
 */
const config = require('./config');

const UA = 'SkipTheLine/1.0 (https://skip-the-line-app.onrender.com; menu stock photos)';
const ALLOW_MS = 15 * 60 * 1000;
const FETCH_MAX_BYTES = 8 * 1024 * 1024;
const SEARCH_TIMEOUT_MS = 8000;
const FETCH_TIMEOUT_MS = 12000;

const allowed = new Map(); // url -> { credit, expires }

function remember(hit) {
  if (hit && hit.url) allowed.set(hit.url, { credit: hit.credit, expires: Date.now() + ALLOW_MS });
  return hit;
}

function allowedCredit(url) {
  const row = allowed.get(url);
  if (!row) return null;
  if (row.expires < Date.now()) { allowed.delete(url); return null; }
  return row.credit || null;
}

function searchQuery(raw) {
  const q = String(raw || '').trim().slice(0, 80);
  if (!q) return '';
  return /\bfoods?\b/i.test(q) ? q : `${q} food`;
}

function licenseAllowsCommercial(license) {
  const s = String(license || '').toLowerCase();
  if (!s) return false;
  if (/\bnc\b|non[-\s]?commercial/.test(s)) return false;
  return true;
}

function needsAttribution(license) {
  const s = String(license || '').toLowerCase();
  if (!s) return true;
  if (/\bcc0\b|\bpdm\b|public\s*domain|cc0\s*1\.0|no rights reserved/.test(s)) return false;
  return true;
}

function cleanCredit(c = {}) {
  const photographer = String(c.photographer || '').replace(/<[^>]+>/g, '').trim().slice(0, 80);
  const source = String(c.source || '').trim().slice(0, 40);
  const license = String(c.license || '').trim().slice(0, 60);
  const license_url = String(c.license_url || '').trim().slice(0, 200);
  const url = String(c.url || '').trim().slice(0, 300);
  const title = String(c.title || '').trim().slice(0, 80);
  const credit = { photographer, source, license, license_url, url, title };
  credit.required = needsAttribution(license);
  credit.label = formatCredit(credit);
  return credit;
}

function formatCredit(c) {
  const who = c.photographer || 'Unknown';
  const src = c.source ? ` / ${c.source}` : '';
  const lic = c.license ? ` · ${c.license}` : '';
  return `${who}${src}${lic}`.trim();
}

function isHttpUrl(u) {
  try {
    const x = new URL(u);
    return x.protocol === 'http:' || x.protocol === 'https:';
  } catch {
    return false;
  }
}

async function request(fetchFn, url, { headers = {}, timeout = SEARCH_TIMEOUT_MS } = {}) {
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), timeout);
  try {
    return await fetchFn(url, { headers: { 'User-Agent': UA, ...headers }, signal: ac.signal, redirect: 'follow' });
  } finally {
    clearTimeout(t);
  }
}

async function readJson(res) {
  if (!res || !res.ok) return null;
  try { return await res.json(); } catch { return null; }
}

function hit({ thumb, url, title, credit }) {
  if (!isHttpUrl(url) || !isHttpUrl(thumb || url)) return null;
  return remember({
    thumb: thumb || url,
    url,
    title: String(title || '').slice(0, 80),
    credit: cleanCredit(credit),
  });
}

async function searchOpenverse(q, fetchFn) {
  const url = `https://api.openverse.org/v1/images/?q=${encodeURIComponent(q)}&license_type=commercial&page_size=12&mature=false`;
  const data = await readJson(await request(fetchFn, url, { headers: { Accept: 'application/json' } }));
  const rows = (data && data.results) || [];
  const out = [];
  for (const r of rows) {
    const license = [r.license, r.license_version].filter(Boolean).join(' ').trim() || (r.license_url || '');
    if (!licenseAllowsCommercial(license)) continue;
    const h = hit({
      thumb: r.thumbnail || r.url,
      url: r.url,
      title: r.title,
      credit: {
        photographer: r.creator,
        source: 'Openverse',
        license: r.license ? `CC ${String(r.license).toUpperCase()}${r.license_version ? ' ' + r.license_version : ''}` : '',
        license_url: r.license_url,
        url: r.foreign_landing_url || r.url,
        title: r.title,
      },
    });
    if (h) out.push(h);
    if (out.length >= 6) break;
  }
  return out;
}

function stripHtml(s) {
  return String(s || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
}

async function searchWikimedia(q, fetchFn) {
  const url = 'https://commons.wikimedia.org/w/api.php?action=query&format=json&origin=*'
    + '&generator=search&gsrnamespace=6&gsrlimit=12'
    + `&gsrsearch=${encodeURIComponent(q)}`
    + '&prop=imageinfo&iiprop=url|extmetadata|mime|size&iiurlwidth=400';
  const data = await readJson(await request(fetchFn, url, { headers: { Accept: 'application/json' } }));
  const pages = (data && data.query && data.query.pages) || {};
  const out = [];
  for (const p of Object.values(pages)) {
    const info = p.imageinfo && p.imageinfo[0];
    if (!info || !info.url) continue;
    const mime = String(info.mime || '');
    if (mime && !/^image\/(jpeg|jpg|png|webp|gif)$/i.test(mime)) continue;
    const meta = info.extmetadata || {};
    const license = stripHtml((meta.LicenseShortName && meta.LicenseShortName.value) || (meta.License && meta.License.value) || '');
    if (license && !licenseAllowsCommercial(license)) continue;
    const h = hit({
      thumb: info.thumburl || info.url,
      url: info.url,
      title: p.title,
      credit: {
        photographer: stripHtml((meta.Artist && meta.Artist.value) || (meta.Credit && meta.Credit.value) || ''),
        source: 'Wikimedia Commons',
        license: license || 'Wikimedia Commons',
        license_url: (meta.LicenseUrl && meta.LicenseUrl.value) || 'https://commons.wikimedia.org/wiki/Commons:Licensing',
        url: info.descriptionurl || info.url,
        title: p.title,
      },
    });
    if (h) out.push(h);
    if (out.length >= 6) break;
  }
  return out;
}

async function searchUnsplash(q, fetchFn, key) {
  const url = `https://api.unsplash.com/search/photos?query=${encodeURIComponent(q)}&per_page=6&content_filter=high`;
  const data = await readJson(await request(fetchFn, url, { headers: { Authorization: `Client-ID ${key}`, Accept: 'application/json' } }));
  const rows = (data && data.results) || [];
  const out = [];
  for (const r of rows) {
    const u = r.urls || {};
    const h = hit({
      thumb: u.small || u.thumb || u.regular,
      url: u.regular || u.full || u.small,
      title: r.alt_description || r.description || '',
      credit: {
        photographer: r.user && (r.user.name || r.user.username),
        source: 'Unsplash',
        license: 'Unsplash License',
        license_url: 'https://unsplash.com/license',
        url: r.links && r.links.html,
        title: r.alt_description || '',
      },
    });
    if (h) out.push(h);
  }
  return out;
}

async function searchPexels(q, fetchFn, key) {
  const url = `https://api.pexels.com/v1/search?query=${encodeURIComponent(q)}&per_page=6`;
  const data = await readJson(await request(fetchFn, url, { headers: { Authorization: key, Accept: 'application/json' } }));
  const rows = (data && data.photos) || [];
  const out = [];
  for (const r of rows) {
    const src = r.src || {};
    const h = hit({
      thumb: src.medium || src.small || src.large,
      url: src.large || src.original || src.medium,
      title: r.alt || '',
      credit: {
        photographer: r.photographer,
        source: 'Pexels',
        license: 'Pexels License',
        license_url: 'https://www.pexels.com/license/',
        url: r.url,
        title: r.alt || '',
      },
    });
    if (h) out.push(h);
  }
  return out;
}

function uniqueByUrl(list) {
  const seen = new Set();
  const out = [];
  for (const h of list) {
    if (!h || seen.has(h.url)) continue;
    seen.add(h.url);
    out.push(h);
  }
  return out;
}

/**
 * Search stock photos for a menu item name.
 * @param {string} rawQuery
 * @param {{ fetch?: typeof fetch, unsplashKey?: string, pexelsKey?: string }} [opts]
 */
async function search(rawQuery, opts = {}) {
  const q = searchQuery(rawQuery);
  if (!q) return { query: '', results: [], source: '' };
  const fetchFn = opts.fetch || globalThis.fetch;
  const unsplashKey = opts.unsplashKey !== undefined ? opts.unsplashKey : (config.unsplashAccessKey || '');
  const pexelsKey = opts.pexelsKey !== undefined ? opts.pexelsKey : (config.pexelsApiKey || '');

  const keyed = [];
  const errors = [];
  const tryOne = async (label, fn) => {
    try { return await fn(); }
    catch (e) { errors.push(label); return []; }
  };

  if (unsplashKey) keyed.push(...await tryOne('unsplash', () => searchUnsplash(q, fetchFn, unsplashKey)));
  if (pexelsKey) keyed.push(...await tryOne('pexels', () => searchPexels(q, fetchFn, pexelsKey)));

  let results = uniqueByUrl(keyed).slice(0, 6);
  let source = results.length ? (unsplashKey && results[0].credit.source === 'Unsplash' ? 'Unsplash' : results[0].credit.source) : '';

  if (results.length < 6) {
    const ov = await tryOne('openverse', () => searchOpenverse(q, fetchFn));
    results = uniqueByUrl(results.concat(ov)).slice(0, 6);
    if (!source && ov.length) source = 'Openverse';
  }
  if (results.length < 6) {
    const wm = await tryOne('wikimedia', () => searchWikimedia(q, fetchFn));
    results = uniqueByUrl(results.concat(wm)).slice(0, 6);
    if (!source && wm.length) source = 'Wikimedia Commons';
  }

  return { query: q, results, source: source || (results[0] && results[0].credit.source) || '', errors };
}

/**
 * Download a previously-searched image. Rejects unknown URLs (SSRF guard).
 * @returns {{ buffer: Buffer, contentType: string, credit: object }}
 */
async function fetchImage(rawUrl, opts = {}) {
  const url = String(rawUrl || '').trim();
  if (!isHttpUrl(url)) {
    const e = new Error('That photo link is not valid.');
    e.status = 400;
    throw e;
  }
  const credit = opts.credit || allowedCredit(url);
  if (!credit && !opts.allowAny) {
    const e = new Error('Search for a photo first, then pick one of the results.');
    e.status = 400;
    throw e;
  }
  const fetchFn = opts.fetch || globalThis.fetch;
  const res = await request(fetchFn, url, { timeout: FETCH_TIMEOUT_MS, headers: { Accept: 'image/*' } });
  if (!res || !res.ok) {
    const e = new Error('Could not download that photo. Try another one.');
    e.status = 502;
    throw e;
  }
  const type = String(res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
  if (type && !/^image\/(jpeg|jpg|png|webp|gif|bmp|tif|tiff)$/i.test(type)) {
    const e = new Error('That file is not a photo.');
    e.status = 400;
    throw e;
  }
  const chunks = [];
  let n = 0;
  if (res.body && typeof res.body[Symbol.asyncIterator] === 'function') {
    for await (const c of res.body) {
      n += c.length;
      if (n > FETCH_MAX_BYTES) {
        const e = new Error('That photo is too large.');
        e.status = 400;
        throw e;
      }
      chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
    }
  } else {
    const ab = await res.arrayBuffer();
    if (ab.byteLength > FETCH_MAX_BYTES) {
      const e = new Error('That photo is too large.');
      e.status = 400;
      throw e;
    }
    chunks.push(Buffer.from(ab));
  }
  return { buffer: Buffer.concat(chunks), contentType: type || 'image/jpeg', credit: credit || null };
}

function _resetAllowList() { allowed.clear(); }

module.exports = {
  search,
  fetchImage,
  searchQuery,
  licenseAllowsCommercial,
  needsAttribution,
  cleanCredit,
  _resetAllowList,
  _remember: remember,
};
