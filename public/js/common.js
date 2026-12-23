const APP_BUILD = 't189';

/* Every time on every page is shown in the app's time zone (Morgantown = America/New_York),
 * not the phone's or the host's. The server sends the zone in /api/config (APP_TZ env or the
 * admin Time zone setting); the last one seen is remembered so the first paint is right too. */
let APP_TZ = (() => { try { return localStorage.getItem('stl-tz') || 'America/New_York'; } catch { return 'America/New_York'; } })();
function setAppTz(tz) {
  try { Intl.DateTimeFormat('en-US', { timeZone: tz }); } catch { return; }
  APP_TZ = tz;
  try { localStorage.setItem('stl-tz', tz); } catch { /* private mode */ }
}
try { fetch('/api/config').then((r) => (r.ok ? r.json() : null)).then((c) => { if (c && c.tz) setAppTz(c.tz); if (c && c.storage_persistent) document.documentElement.classList.add('persistent'); }).catch(() => {}); } catch { /* old browser */ }
/* common.js - helpers shared by all pages: brand header, money formatting,
 * API calls, cart storage. */

/** 1234 -> "$12.34" */
function money(cents) {
  return '$' + (cents / 100).toFixed(2);
}

/** A menu price for display: a $0 item reads "Free". */
function menuPrice(cents) {
  return Number(cents) === 0 ? 'Free' : money(cents);
}

/** Escape text before inserting into HTML (menus come from editable JSON). */
function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

/** fetch wrapper: JSON in/out, throws Error(message) on non-2xx. */
async function api(url, options = {}) {
  // Resolve against location.origin (which never contains user:pass@), so calls
  // still work if a dashboard was opened via a URL with credentials in it.
  // t188: an optional timeoutMs (driver page) stops a jammed tower from hanging a
  // request; the aborted call fails with a network-style error so it is treated as offline.
  const { timeoutMs, ...opts } = options;
  let timer = null;
  let ctrl = null;
  if (timeoutMs && typeof AbortController !== 'undefined') {
    ctrl = new AbortController();
    timer = setTimeout(() => ctrl.abort(), timeoutMs);
    opts.signal = ctrl.signal;
  }
  let res;
  try {
    res = await fetch(new URL(url, location.origin), {
    cache: 'no-store',
    ...opts,
    headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
    body: opts.body && typeof opts.body !== 'string' ? JSON.stringify(opts.body) : opts.body,
    });
  } catch (e) {
    if (ctrl && ctrl.signal.aborted) throw Object.assign(new TypeError('Network timeout'), { timeout: true });
    throw e;
  } finally { if (timer) clearTimeout(timer); }
  let data;
  try { data = await res.json(); } catch (e) {
    if (ctrl && ctrl.signal.aborted) throw Object.assign(new TypeError('Network timeout'), { timeout: true });
    data = {};
  }
  // Admin sign-in expired / missing -> go to the sign-in page (not a browser pop-up).
  if (res.status === 401 && String(url).startsWith('/api/admin/') && !location.pathname.startsWith('/admin/login')) {
    location.href = `/admin/login?next=${encodeURIComponent(location.pathname + location.search)}`;
  }
  if (!res.ok) throw Object.assign(new Error(data.error || `Request failed (${res.status})`), { status: res.status, data });
  return data;
}

/** Query string param helper. */
function param(name) {
  return new URLSearchParams(location.search).get(name);
}

const NOTE_MAX = 200; // t182: special requests, up to 200 characters (same limit as the server)
function cleanItemNote(value) {
  return String(value == null ? '' : value).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u200b-\u200f\u2028\u2029\ufeff]/g, '').replace(/\s+/g, ' ').trim().slice(0, NOTE_MAX);
}
/** A character counter ("12/200") that follows a note textarea. Call once per textarea. */
/**
 * A price typed by a person, same rules as the server (src/events.js parsePrice):
 * 2, "2", "$2", " $ 1.99 ", "1,50" (comma = decimal), "1,000.50". NaN for blank, text, negative or over $10,000.
 */
function parsePrice(v) {
  if (typeof v === 'number') return v >= 0 && v <= 10000 ? v : NaN;
  const t = String(v == null ? '' : v).replace(/[$\s]/g, '').replace(/^usd/i, '');
  if (!t) return NaN;
  const n = /^\d+,\d{1,2}$/.test(t) ? t.replace(',', '.') : t.replace(/,/g, '');
  if (!/^\d*\.?\d+$|^\d+\.$/.test(n)) return NaN;
  const x = Number(n);
  return x >= 0 && x <= 10000 ? Math.round(x * 100) / 100 : NaN;
}
window.parsePrice = parsePrice;

/** Obvious drink names default to Drinks (the owner can change it). Returns '' when nothing obvious. */
const DRINK_WORDS = /\b(pop|soda|coke|cola|pepsi|sprite|fanta|tea|iced tea|lemonade|water|juice|coffee|latte|espresso|energy|drink|smoothie|beer|wine|milk|kombucha|slush)\b/i;
function inferCategory(name) { return DRINK_WORDS.test(String(name || '')) ? 'Drinks' : ''; }
window.inferCategory = inferCategory;
const CATEGORY_CHOICES = ['Mains', 'Sides', 'Drinks', 'Desserts'];
window.CATEGORY_CHOICES = CATEGORY_CHOICES;

function attachNoteCounter(el, counter) {
  const paint = () => { counter.textContent = `${el.value.length}/${NOTE_MAX}`; counter.classList.toggle('near', el.value.length >= NOTE_MAX - 20); };
  el.addEventListener('input', paint); paint();
  return paint;
}

/* t183: item options ("modifiers") like the big delivery apps.
 * A menu item may have option_groups [{ id, name, required, min, max, options: [{ id, name, price, available }] }].
 * A cart line keeps the picked options as keys "groupId:optionId". The server re-checks and re-prices everything. */
const Opt = {
  groups: (m) => (m && Array.isArray(m.option_groups) ? m.option_groups : []),
  key: (keys) => [...new Set(keys || [])].sort().join('|'),
  find(m, k) {
    const [gid, oid] = String(k).split(':');
    const g = this.groups(m).find((x) => x.id === gid);
    const o = g && g.options.find((x) => x.id === oid);
    return g && o ? { g, o } : null;
  },
  /** Keys in menu order, unknown or duplicate keys dropped. */
  tidy(m, keys) {
    const set = new Set(keys || []);
    const out = [];
    this.groups(m).forEach((g) => g.options.forEach((o) => { const k = `${g.id}:${o.id}`; if (set.has(k)) out.push(k); }));
    return out;
  },
  unitCents(m, keys) {
    return Math.round(((m && m.price) || 0) * 100) + this.tidy(m, keys).reduce((s, k) => s + Math.round(this.find(m, k).o.price * 100), 0);
  },
  /** Same wording as the server (src/options.js labelFor): "Large", "Coke", "No onions", "+ Bacon". */
  label(g, o) {
    if (g.max === 1) return o.name;
    if (/^(no|without|hold|light|easy|extra)\b/i.test(o.name)) return o.name;
    return `+ ${o.name}`;
  },
  labels(m, keys) { return this.tidy(m, keys).map((k) => { const f = this.find(m, k); return this.label(f.g, f.o); }); },
  /** First required group that isn't answered yet (or null). */
  missing(m, keys) {
    const set = new Set(this.tidy(m, keys));
    return this.groups(m).find((g) => g.options.filter((o) => set.has(`${g.id}:${o.id}`)).length < (g.min || 0)) || null;
  },
  /** Same rule as the server (pricing.itemUnavailable): sold out, or a required group with too few choices left in stock. */
  unavailable(m) {
    if (!m) return true;
    if (m.available === false) return true;
    return this.groups(m).some((g) => (g.min || 0) > 0 && g.options.filter((o) => o.available !== false).length < g.min);
  },
  /** Option labels with their extra price for cart sub-lines: [{ text: 'Bacon', price_cents: 150 }]. */
  priced(m, keys) { return this.tidy(m, keys).map((k) => { const f = this.find(m, k); return { text: this.label(f.g, f.o), price_cents: Math.round(f.o.price * 100) }; }); },
  rule(g) {
    if (g.max === 1) return g.required ? 'Select 1' : 'Choose up to 1';
    if (g.min > 1 && g.min === g.max) return `Select ${g.min}`;
    if (g.min > 1) return `Select ${g.min} to ${g.max}`;
    return g.max >= g.options.length ? 'Choose any' : `Choose up to ${g.max}`;
  },
};
window.Opt = Opt;

/** Grey sub-line for a priced order item from the server: options, then the note. Everything escaped. */
function itemExtrasHtml(i, cls = 'item-opts') {
  const opts = (i && Array.isArray(i.options) ? i.options : []).map((o) => o.label || o.name).filter(Boolean);
  const bits = [];
  if (opts.length) bits.push(`<span class="${cls}">${opts.map((t) => esc(t)).join(' · ')}</span>`);
  if (i && i.note) bits.push(`<span class="${cls} note">“${esc(i.note)}”</span>`);
  return bits.join('');
}
window.itemExtrasHtml = itemExtrasHtml;

/* Cart: one cart per restaurant, stored in the browser (localStorage).
 * Shape: { eventId, restaurantId, lines: [{ id, qty, note, opts }] }
 * The same item with different options or special-instruction notes is a separate line.
 * Old carts shaped { items: { [itemId]: qty } } are converted on load.
 * A cart from a previous weekend's event is ignored automatically. */
const sameLine = (l, id, note, opts) => l.id === id && cleanItemNote(l.note) === cleanItemNote(note) && Opt.key(l.opts) === Opt.key(opts);
const Cart = {
  key: (rid) => `cart-${rid}`,
  load(rid, eventId) {
    try {
      const c = JSON.parse(localStorage.getItem(this.key(rid)));
      if (c && c.eventId === eventId) return this.normalize(c, rid, eventId);
    } catch {}
    return { eventId, restaurantId: rid, lines: [] };
  },
  normalize(c, rid, eventId) {
    const fromOld = Object.entries(c.items || {}).filter(([, q]) => q > 0).map(([id, qty]) => ({ id, qty, note: '' }));
    const lines = (Array.isArray(c.lines) ? c.lines : fromOld)
      .map((l) => ({ id: l.id, qty: Number(l.qty) || 0, note: cleanItemNote(l.note), opts: Array.isArray(l.opts) ? [...new Set(l.opts.map(String))].sort() : [] }))
      .filter((l) => l.id && l.qty > 0);
    return { eventId, restaurantId: rid, lines };
  },
  save(cart) { localStorage.setItem(this.key(cart.restaurantId), JSON.stringify({ eventId: cart.eventId, restaurantId: cart.restaurantId, lines: cart.lines })); },
  clear(rid) { localStorage.removeItem(this.key(rid)); },
  lines(cart) { return (cart.lines || []).filter((l) => l.qty > 0).map((l) => ({ id: l.id, qty: l.qty, ...(l.note ? { note: l.note } : {}), ...((l.opts || []).length ? { options: l.opts } : {}) })); },
  count(cart) { return this.lines(cart).reduce((n, l) => n + l.qty, 0); },
  add(cart, id, note, d = 1, opts = []) {
    const n = cleanItemNote(note);
    const o = [...new Set(opts || [])].sort();
    const i = cart.lines.findIndex((l) => sameLine(l, id, n, o));
    if (i < 0) { if (d > 0) cart.lines.push({ id, qty: Math.min(99, d), note: n, opts: o }); }
    else {
      cart.lines[i].qty = Math.max(0, Math.min(99, cart.lines[i].qty + d));
      if (!cart.lines[i].qty) cart.lines.splice(i, 1);
    }
    return cart;
  },
  adjust(cart, index, d) {
    if (!cart.lines[index]) return cart;
    cart.lines[index].qty = Math.max(0, Math.min(99, cart.lines[index].qty + d));
    if (!cart.lines[index].qty) cart.lines.splice(index, 1);
    return cart;
  },
  /** Replace one line (edit from the cart). Merges into an identical line if there is one. */
  replace(cart, index, { note, opts, qty }) {
    const cur = cart.lines[index];
    if (!cur) return cart;
    const n = cleanItemNote(note), o = [...new Set(opts || [])].sort();
    const other = cart.lines.findIndex((l, i) => i !== index && sameLine(l, cur.id, n, o));
    if (other >= 0) {
      cart.lines[other].qty = Math.min(99, cart.lines[other].qty + qty);
      cart.lines.splice(index, 1);
    } else Object.assign(cur, { note: n, opts: o, qty: Math.max(1, Math.min(99, qty)) });
    return cart;
  },
  setNote(cart, index, note) {
    const cur = cart.lines[index];
    if (!cur) return cart;
    return this.replace(cart, index, { note, opts: cur.opts, qty: cur.qty });
  },
};

/** Format a short "updated X min ago" (or "just now") from an ISO timestamp. */
function ago(iso) {
  if (!iso) return '';
  const t = Date.parse(String(iso).includes('T') ? iso : String(iso).replace(' ', 'T') + 'Z');
  if (!Number.isFinite(t)) return '';
  const m = Math.max(0, Math.round((Date.now() - t) / 60000));
  if (m < 1) return 'just now';
  if (m === 1) return '1 min ago';
  if (m < 60) return m + ' min ago';
  const h = Math.round(m / 60);
  return h === 1 ? '1 hour ago' : h + ' hours ago';
}

function movedMeters(a, b) {
  if (!a || !b || !Number.isFinite(+a.lat) || !Number.isFinite(+b.lat)) return Infinity;
  const to = (d) => (d * Math.PI) / 180;
  const dLat = to(b.lat - a.lat), dLng = to(b.lng - a.lng);
  const s = Math.sin(dLat / 2) ** 2 + Math.cos(to(a.lat)) * Math.cos(to(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * 6371000 * Math.asin(Math.min(1, Math.sqrt(s)));
}

/**
 * Watch the customer's GPS on the tracking page and send throttled updates
 * until the order is delivered or cancelled. Returns a stop() function.
 * opts: { url, token, enabled, onStatus(text, kind) }
 */
function startLiveTracking(opts) {
  let watch = null, lastSent = null, lastAt = 0, stopped = false;
  const status = (msg, kind) => { if (opts.onStatus) opts.onStatus(msg, kind); };
  function stop() {
    stopped = true;
    if (watch != null && navigator.geolocation) navigator.geolocation.clearWatch(watch);
    watch = null;
  }
  async function send(p, source) {
    const loc = { lat: p.lat, lng: p.lng, accuracy_m: p.accuracy_m ?? null, source };
    const now = Date.now();
    if (lastSent && now - lastAt < 20000 && movedMeters(lastSent, loc) < 25) return;
    lastSent = loc; lastAt = now;
    try {
      await api(opts.url, { method: 'POST', body: { token: opts.token, location: loc } });
      status('Sharing your live location with your driver — keep this page open.', 'ok');
    } catch (e) {
      if (/finished|no longer updating|not found/i.test(e.message)) { stop(); status(e.message, 'err'); }
      else status(e.message, 'err');
    }
  }
  if (!opts.enabled) return stop;
  if (!navigator.geolocation) {
    status('This phone cannot share live location. Your driver will use the pin you already set.', 'err');
    return stop;
  }
  watch = navigator.geolocation.watchPosition(
    (p) => { if (!stopped) send({ lat: p.coords.latitude, lng: p.coords.longitude, accuracy_m: Math.round(p.coords.accuracy) }, 'live'); },
    (e) => {
      if (e.code === 1) status('Location sharing is off. Your driver will use the last pin we have. Tap Try sharing again, or keep this page open.', 'err');
      else status('Could not update live location. Your driver will use the last pin we have. Tap Try sharing again if you can.', 'err');
    },
    { enableHighAccuracy: true, maximumAge: 10000, timeout: 20000 }
  );
  return stop;
}

/** Delivery pin for this visit: share GPS once, reuse through checkout (and keep a way to adjust). */
const DeliveryLoc = {
  key: 'stl-delivery-loc',
  load() {
    try {
      const l = JSON.parse(sessionStorage.getItem(this.key) || '');
      if (l && Number.isFinite(+l.lat) && Number.isFinite(+l.lng)) return { lat: +l.lat, lng: +l.lng, accuracy_m: l.accuracy_m ?? null, source: l.source || 'pin' };
    } catch {}
    return null;
  },
  save(loc) {
    if (!loc || !Number.isFinite(+loc.lat) || !Number.isFinite(+loc.lng)) return sessionStorage.removeItem(this.key);
    sessionStorage.setItem(this.key, JSON.stringify({ lat: +loc.lat, lng: +loc.lng, accuracy_m: loc.accuracy_m ?? null, source: loc.source || 'pin' }));
  },
  clear() { sessionStorage.removeItem(this.key); },
};

/**
 * Shrink a logo file to a 256×256 square data URL (png/jpeg/webp, under ~200 KB)
 * so it fits the home-page circle.
 */
function resizeLogoFile(file) {
  return new Promise((resolve, reject) => {
    if (!file) return reject(new Error('Pick an image file.'));
    if (!/^image\/(png|jpeg|jpg|webp)$/i.test(file.type)) return reject(new Error('Use a PNG, JPG, or WebP image.'));
    const img = new Image();
    const url = URL.createObjectURL(file);
    img.onload = () => {
      const size = 256;
      const canvas = document.createElement('canvas');
      canvas.width = canvas.height = size;
      const ctx = canvas.getContext('2d');
      const side = Math.min(img.width, img.height) || size;
      const sx = (img.width - side) / 2;
      const sy = (img.height - side) / 2;
      ctx.drawImage(img, sx, sy, side, side, 0, 0, size, size);
      URL.revokeObjectURL(url);
      const tryOut = (type, q) => canvas.toDataURL(type, q);
      let out = tryOut('image/webp', 0.85);
      if (!out.startsWith('data:image/webp')) out = tryOut('image/jpeg', 0.85);
      if (out.length > 270000) out = tryOut('image/jpeg', 0.7);
      if (out.length > 270000) out = tryOut('image/jpeg', 0.5);
      if (out.length > 270000) return reject(new Error('That image is still too large after resizing. Try a simpler photo.'));
      resolve(out);
    };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('Could not read that image.')); };
    img.src = url;
  });
}

/**
 * Shrink a menu-item photo to about 800 px on the long side, as a JPEG data URL
 * (usually 40-120 KB) for the customer menu thumbnail and the item sheet.
 */
async function resizeLogoFromDataUrl(dataUrl) {
  const res = await fetch(dataUrl);
  const blob = await res.blob();
  const type = blob.type || 'image/jpeg';
  const file = new File([blob], 'logo.jpg', { type });
  return resizeLogoFile(file);
}

function resizeItemPhoto(file) {
  return new Promise((resolve, reject) => {
    if (!file) return reject(new Error('Pick a photo from your camera or gallery.'));
    if (file.type && !/^image\//i.test(file.type)) return reject(new Error('That file is not a photo. Try the camera or gallery.'));
    const img = new Image();
    const url = URL.createObjectURL(file);
    img.onload = () => {
      const max = 800;
      const scale = Math.min(1, max / Math.max(img.width, img.height, 1));
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(img.width * scale));
      canvas.height = Math.max(1, Math.round(img.height * scale));
      canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
      URL.revokeObjectURL(url);
      const limit = 200000; // keep a 20-item menu well under a few MB
      let out = '';
      for (const q of [0.82, 0.7, 0.55, 0.4]) {
        out = canvas.toDataURL('image/jpeg', q);
        if (out.length <= limit) break;
      }
      if (!out.startsWith('data:image/jpeg') || out.length > limit) {
        return reject(new Error('That photo is still too large after shrinking. Try a simpler one.'));
      }
      resolve(out);
    };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('Could not read that photo. Try another one from your gallery.')); };
    img.src = url;
  });
}



/** Auth header for stock-photo API: restaurant/setup token if present, else admin cookie. */
function stockAuthHeaders() {
  const t = typeof param === 'function' ? param('token') : '';
  return t ? { 'X-Restaurant-Token': t } : {};
}

function creditLine(c) {
  if (!c) return '';
  return c.label || [c.photographer, c.source, c.license].filter(Boolean).join(' · ');
}

function creditHtml(c) {
  if (!c || c.required === false) return '';
  const line = creditLine(c);
  return line ? `<p class="photo-credit">${esc(line)}</p>` : '';
}

async function searchStockPhotos(query) {
  const q = encodeURIComponent(String(query || '').trim());
  return api(`/api/stock-photos?q=${q}`, { headers: stockAuthHeaders() });
}

async function importStockPhoto(url) {
  const res = await fetch(new URL('/api/stock-photos/fetch?url=' + encodeURIComponent(url), location.origin), {
    cache: 'no-store',
    headers: stockAuthHeaders(),
  });
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    throw new Error(data.error || 'Could not download that photo.');
  }
  const blob = await res.blob();
  let credit = null;
  const raw = res.headers.get('X-Photo-Credit');
  if (raw) {
    try { credit = JSON.parse(decodeURIComponent(raw)); } catch {}
  }
  const file = new File([blob], 'photo.jpg', { type: blob.type || 'image/jpeg' });
  const image = await resizeItemPhoto(file);
  return { image, image_credit: credit };
}

function ensureStockSheet() {
  let root = document.getElementById('stock-root');
  if (root) return root;
  root = document.createElement('div');
  root.id = 'stock-root';
  root.innerHTML = `
    <div class="stock-scrim" id="stock-scrim" hidden></div>
    <div class="stock-sheet" id="stock-sheet" role="dialog" aria-modal="true" aria-labelledby="stock-title" hidden>
      <div class="stock-head"><strong id="stock-title">Photos</strong><button type="button" class="stock-x" id="stock-close" aria-label="Close">✕</button></div>
      <div class="stock-grid" id="stock-grid"></div>
      <p class="stock-msg" id="stock-msg" hidden></p>
    </div>`;
  document.body.appendChild(root);
  const close = () => {
    document.getElementById('stock-scrim').hidden = true;
    document.getElementById('stock-sheet').hidden = true;
    document.body.style.overflow = '';
  };
  document.getElementById('stock-close').onclick = close;
  document.getElementById('stock-scrim').onclick = close;
  return root;
}

/**
 * Minimal photo picker: a bottom sheet with a 6-photo grid. Tap one to pick it.
 * @param {{ query: string, onPick: (hit: {image, image_credit}) => void }} opts
 */
async function openStockPhotoPicker(opts) {
  const query = String((opts && opts.query) || '').trim();
  ensureStockSheet();
  const scrim = document.getElementById('stock-scrim');
  const sheet = document.getElementById('stock-sheet');
  const grid = document.getElementById('stock-grid');
  const msg = document.getElementById('stock-msg');
  const title = document.getElementById('stock-title');
  title.textContent = query ? query : 'Photos';
  grid.innerHTML = '';
  msg.hidden = false;
  msg.textContent = query ? 'Searching…' : 'Type a name first.';
  scrim.hidden = false;
  sheet.hidden = false;
  document.body.style.overflow = 'hidden';
  if (!query) return;
  try {
    const found = await searchStockPhotos(query);
    const hits = found.results || [];
    if (!hits.length) {
      msg.textContent = 'No photo found. The item stays blank until you add your own photo.';
      return;
    }
    msg.hidden = true;
    grid.innerHTML = hits.map((h, i) => `<button type="button" class="stock-cell" data-i="${i}" aria-label="Use photo ${i + 1}"><img src="${esc(h.thumb)}" alt=""></button>`).join('');
    grid.onclick = async (e) => {
      const btn = e.target.closest('[data-i]');
      if (!btn) return;
      const hit = hits[Number(btn.dataset.i)];
      if (!hit) return;
      msg.hidden = false;
      msg.textContent = 'Saving…';
      try {
        const picked = await importStockPhoto(hit.url);
        if (opts && opts.onPick) await opts.onPick(picked);
        document.getElementById('stock-close').click();
      } catch (err) {
        msg.textContent = err.message || 'Could not use that photo.';
      }
    };
  } catch (err) {
    msg.textContent = err.message || 'Could not search photos.';
  }
}

/**
 * Auto-pick the first search result for every item that has a name and no photo yet.
 * @param {object[]} items
 * @param {{ getName: fn, hasPhoto: fn, setPhoto: async fn, onProgress?: fn }} hooks
 */
async function fillMissingStockPhotos(items, hooks) {
  const todo = [];
  (items || []).forEach((item, i) => {
    const name = hooks.getName(item, i);
    if (name && !hooks.hasPhoto(item, i)) todo.push({ item, i, name });
  });
  if (!todo.length) {
    if (hooks.onProgress) hooks.onProgress(0, 0, 'Every item already has a photo.');
    return { filled: 0, total: 0 };
  }
  let filled = 0;
  for (let n = 0; n < todo.length; n++) {
    const row = todo[n];
    if (hooks.onProgress) hooks.onProgress(n + 1, todo.length, `Filling ${n + 1} of ${todo.length}…`);
    try {
      const found = await searchStockPhotos(row.name);
      const hit = found.results && found.results[0];
      if (!hit) continue;
      const picked = await importStockPhoto(hit.url);
      await hooks.setPhoto(row.item, row.i, picked);
      filled += 1;
    } catch {
      // skip this item and keep going
    }
  }
  if (hooks.onProgress) hooks.onProgress(todo.length, todo.length, filled ? `Added ${filled} photo${filled === 1 ? '' : 's'}.${filled < todo.length ? ' The rest stay blank.' : ''}` : 'No photos found. Those items stay blank.');
  return { filled, total: todo.length };
}

const STATUS_LABELS = {
  placed: 'Order placed', accepted: 'Accepted', preparing: 'Preparing',
  out_for_delivery: 'Out for delivery', delivered: 'Delivered', cancelled: 'Cancelled',
};

/**
 * Brand header shared by every page. Put this in the page:
 *   <header class="brand" data-back="/" data-back-label="Restaurants"></header>
 * and it is filled with "Skip the Line" (gold blackletter) + tagline + the "Flat $10 delivery" pill
 * (the amount comes from the server's DELIVERY_FEE setting).
 */
async function renderBrand() {
  const h = document.querySelector('header.brand');
  if (!h) return;
  const back = h.dataset.back ? `<a class="back" href="${esc(h.dataset.back)}">‹ ${esc(h.dataset.backLabel || 'Back')}</a>` : '';
  const tag = h.dataset.tagline ? '<div class="tagline">Festival food, brought to you</div>' : '';
  h.innerHTML = `${back}<a class="logo" href="/">Skip the <b>Line</b></a>${tag}
    <span class="pill" id="fee-pill">$10 ${document.body.classList.contains('cust') ? 'flat ' : ''}delivery</span>`;
  // (The old wood-plank divider was dropped for a cleaner look.)
  try {
    const cfg = await api('/api/config');
    const fee = cfg.delivery_fee_cents % 100 ? money(cfg.delivery_fee_cents) : '$' + cfg.delivery_fee_cents / 100;
    document.getElementById('fee-pill').textContent = `${fee} ${document.body.classList.contains('cust') ? 'flat ' : ''}delivery`;
  } catch {}
}
document.addEventListener('DOMContentLoaded', renderBrand);

/* ---------- Maps ----------
 * Leaflet 1.9.4 + OpenStreetMap tiles, loaded on demand. t188: Leaflet is served
 * from this app (/vendor/leaflet) so the driver map still opens offline; the map
 * tiles themselves need internet (saved tiles show grey). Pages work without the map.
 */
let leafletPromise;
function loadLeaflet() {
  if (window.L) return Promise.resolve(window.L);
  leafletPromise = leafletPromise || new Promise((resolve, reject) => {
    const css = document.createElement('link');
    css.rel = 'stylesheet';
    css.href = '/vendor/leaflet/leaflet.css';
    document.head.appendChild(css);
    const s = document.createElement('script');
    s.src = '/vendor/leaflet/leaflet.js';
    s.onload = () => resolve(window.L);
    s.onerror = () => reject(new Error('Map could not load (offline?)'));
    document.head.appendChild(s);
  });
  return leafletPromise;
}

/** Create a map in element #id centred on {lat,lng}. */
async function makeMap(id, center, zoom = 15) {
  const L = await loadLeaflet();
  const el = typeof id === 'string' ? document.getElementById(id) : id;
  const map = L.map(el).setView([center.lat, center.lng], zoom);
  // detectRetina loads sharper tiles on phones; the pale board hides any 1px gap between tiles.
  el.style.background = '#d4dadd';
  L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
    maxZoom: 19, detectRetina: true, attribution: '&copy; OpenStreetMap contributors',
  }).addTo(map);
  requestAnimationFrame(() => map.invalidateSize());
  return map;
}

/** Round gold marker with a label (stop number, emoji...). kind: '' | 'me' | 'driver' | 'rest' */
function pinIcon(label, kind = '') {
  return window.L.divIcon({ className: '', html: `<div class="pin ${kind}">${esc(label)}</div>`, iconSize: [28, 28], iconAnchor: [14, 14] });
}

/** "h:mm AM" in the app time zone (America/New_York by default), whatever zone the phone is in. */
function clock(iso) {
  if (!iso) return '';
  try { return new Date(iso).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', timeZone: APP_TZ }); }
  catch { return new Date(iso).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', timeZone: 'America/New_York' }); }
}

/** Whole minutes until iso, as plain words: "2 min", "1 h 5 min" (rounded up, so 2 seconds left reads "1 min"). */
function minutesText(ms) {
  const m = Math.max(1, Math.ceil(ms / 60000));
  return m >= 60 ? `${Math.floor(m / 60)} h${m % 60 ? ` ${m % 60} min` : ''}` : `${m} min`;
}

/** "12 min" countdown text until iso (or "now"). */
function countdown(iso) {
  const ms = Date.parse(iso) - Date.now();
  if (!(ms > 0)) return 'now';
  return minutesText(ms);
}

/** Ask the phone for GPS. Resolves {lat,lng,accuracy_m}. */
function getGps() {
  return new Promise((resolve, reject) => {
    if (!navigator.geolocation) return reject(Object.assign(new Error('This phone or browser can\'t share its location.'), { code: 'unsupported' }));
    navigator.geolocation.getCurrentPosition(
      (p) => resolve({ lat: p.coords.latitude, lng: p.coords.longitude, accuracy_m: Math.round(p.coords.accuracy) }),
      (e) => reject(Object.assign(new Error(e.code === 1 ? 'Location is turned off for this site.' : 'We couldn\'t get a GPS fix just now.'), { code: e.code === 1 ? 'denied' : 'unavailable' })),
      { enableHighAccuracy: true, timeout: 15000, maximumAge: 10000 }
    );
  });
}

/**
 * One plain sentence telling the customer which 1-hour window their order joins.
 * Missed a window? Orders go into the NEXT hour slot instead of being refused.
 *   "This order joins the 5:00-6:00 PM window, with pickup about 6:30 PM and delivery after that."
 */
function windowSentence(w) {
  if (!w) return '';
  const lead = w.reason === 'full' ? 'This hour is full, so this order joins the next window -'
    : w.status === 'upcoming' ? 'Ordering ahead: this order joins'
    : w.next_slot ? 'The last window closed, so this order joins the next one -'
    : 'This order joins';
  return `${lead} the ${clock(w.opens_at)}-${clock(w.closes_at)} window, with pickup about ${clock(w.pickup_at)} and delivery after that.`;
}

/** Short window line: "9:00-10:00 PM window · pickup ~10:30 PM" (next window when this one is full/closed). */
function windowShort(w) {
  if (!w) return '';
  const next = w.reason === 'full' || w.status === 'upcoming' || w.next_slot;
  return `${next ? 'Next window ' : 'Window '}${clock(w.opens_at)}-${clock(w.closes_at)} · pickup ~${clock(w.pickup_at)}`;
}

/* ---------- Time strip: Now · Cooking starts · Driver pickup ----------
 * A big, phone-friendly row of three boxes with live countdowns:
 *   Now            - the current time (ticks every second)
 *   Cooking starts - when the order window closes and the kitchen cooks every order
 *   Driver pickup  - when the driver picks the batch up (about 30 min later)
 * Usage: <div class="time-strip" id="ts"></div>  then  renderTimeStrip('ts', window)
 * where window = { closes_at, pickup_at } (ISO). Pass null to hide it.
 */
function renderTimeStrip(id, w, opts = {}) {
  const el = typeof id === 'string' ? document.getElementById(id) : id;
  if (!el) return;
  el.hidden = !w;
  if (!w) return;
  const box = (label, iso, done) => `<div class="ts-box">
      <div class="ts-label">${label}</div>
      <div class="ts-time">${clock(iso)}</div>
      <div class="ts-count" data-until="${esc(iso)}" data-done="${esc(done)}">${timeLeft(iso, done)}</div></div>`;
  el.innerHTML = `<div class="ts-box now"><div class="ts-label">Now</div><div class="ts-time" data-now>${nowClock()}</div>
      <div class="ts-count">${opts.nowNote || 'live'}</div></div>`
    + box('Cooking starts', w.closes_at, 'cooking now')
    + box('Driver pickup', w.pickup_at, 'picked up');
}

/** "in 12 min" / "in 1 h 5 min" until iso, or the `done` text once it has passed. */
function timeLeft(iso, done = 'now') {
  const ms = Date.parse(iso) - Date.now();
  if (!(ms > 0)) return done;
  return 'in ' + minutesText(ms);
}

// One ticker for every time strip on the page.
setInterval(() => {
  document.querySelectorAll('[data-now]').forEach((el) => { el.textContent = nowClock(); });
  document.querySelectorAll('.ts-count[data-until]').forEach((el) => { el.textContent = timeLeft(el.dataset.until, el.dataset.done); });
}, 1000);

/** Current time with seconds, e.g. "5:42:07 PM". */
function nowClock() {
  try { return new Date().toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', second: '2-digit', timeZone: APP_TZ }); }
  catch { return new Date().toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', second: '2-digit' }); }
}



/**
 * Paper receipts for a pickup: one receipt per order, printed with window.print()
 * on 80mm (or 58mm) thermal paper or a regular printer. Never includes the
 * customer's 4-digit delivery code.
 * @param {object[]} list orders (full totals, customer, items, window times)
 */
function formatReceiptWhen(iso) {
  if (!iso) return '';
  try {
    return new Date(iso).toLocaleString('en-US', {
      timeZone: APP_TZ,
      month: 'short', day: 'numeric', year: 'numeric',
      hour: 'numeric', minute: '2-digit',
    }) + (APP_TZ === 'America/New_York' ? ' ET' : '');
  } catch {
    return String(iso);
  }
}

function formatReceiptPhone(p) {
  const d = String(p || '').replace(/\D/g, '');
  if (d.length === 10) return `(${d.slice(0, 3)}) ${d.slice(3, 6)}-${d.slice(6)}`;
  if (d.length === 11 && d[0] === '1') return `(${d.slice(1, 4)}) ${d.slice(4, 7)}-${d.slice(7)}`;
  return String(p || '').trim();
}

function receiptAddress(o) {
  const parts = [o.address_line1, o.city, o.zip].map((s) => String(s || '').trim()).filter(Boolean);
  const lines = [];
  if (o.campsite) lines.push(String(o.campsite).trim());
  if (parts.length) lines.push(parts.join(', '));
  return lines;
}

function receiptPaymentLine(o) {
  const total = money(o.total_cents || 0);
  if (o.payment_method === 'stripe' && (o.payment_status === 'paid' || o.payment_status === 'succeeded')) {
    return `Paid online · ${total}`;
  }
  if (o.payment_method === 'square_card') {
    if (o.payment_status === 'refunded') return `Card in app · Refunded ${total}`;
    if (o.payment_status === 'paid') return `Card in app · Paid ${total}`;
  }
  if (o.payment_method === 'card_booth' && o.payment_status === 'paid') return `Card at booth (Square Tap to Pay) · Paid ${total}`;
  if (o.payment_status === 'collected_on_delivery') return `Cash on delivery · Paid ${total}`;
  return `Cash on delivery · Collect ${total}`;
}

// Short label used on tickets, cards and lists: Cash / Card in app / Card at booth.
function paymentLabel(o) {
  if (o.payment_label) return o.payment_label;
  if (o.payment_method === 'square_card' || o.payment_method === 'stripe') return 'Card in app';
  if (o.payment_method === 'card_booth') return 'Card at booth';
  return 'Cash';
}

// Square payment id (in app) or the receipt / reference typed in at the booth. Empty for cash.
function receiptPaymentRef(o) {
  if (o.square_payment_id) return `Square payment ${o.square_payment_id}`;
  if (o.square_reference) return `Square ref ${o.square_reference}`;
  return '';
}

function receiptWindowLine(o) {
  const opens = o.opens_at || (o.batch && o.batch.opens_at);
  const closes = o.closes_at || (o.batch && o.batch.closes_at);
  const pickup = o.pickup_at || (o.batch && o.batch.pickup_at);
  const bits = [];
  if (opens && closes) bits.push(`Pickup window ${clock(opens)}–${clock(closes)}`);
  else if (closes) bits.push(`Window closes ${clock(closes)}`);
  if (pickup) bits.push(`pickup ${clock(pickup)}`);
  return bits.join(' · ');
}

function receiptItemPrice(i) {
  // A $0 item reads "Free" here too (same as the customer menu).
  if (i.line_total_cents != null) return menuPrice(i.line_total_cents);
  if (i.unit_price_cents != null) return menuPrice(i.unit_price_cents * (i.qty || 1));
  if (i.price != null) return menuPrice(Math.round(Number(i.price) * (i.qty || 1) * 100));
  return '';
}

function receiptHtml(o) {
  const stop = o.route_seq ? ` · Stop ${o.route_seq}` : '';
  const addr = receiptAddress(o);
  const notes = [o.location_note, o.notes].map((s) => String(s || '').trim()).filter(Boolean);
  const items = (o.items || []).map((i) => {
    const opts = (i.options || []).map((x) => `<div class="stl-r-note">${esc(x.label || x.name)}</div>`).join('');
    const note = opts + (i.note ? `<div class="stl-r-note">${esc(i.note)}</div>` : '');
    return `<tr><td>${i.qty || 1}× ${esc(i.name || '')}${note}</td><td class="stl-r-amt">${receiptItemPrice(i)}</td></tr>`;
  }).join('');
  const tax = Number(o.tax_cents) ? `<tr><td>Tax${o.tax_rate_percent ? ` (${o.tax_rate_percent}%)` : ''}</td><td class="stl-r-amt">${money(o.tax_cents)}</td></tr>` : '';
  const win = receiptWindowLine(o);
  const placed = formatReceiptWhen(o.created_at);
  return `<article class="stl-receipt">
    <h1>SKIP THE LINE</h1>
    <p class="stl-r-id">Order #${esc(String(o.id))}${stop}</p>
    <p class="stl-r-who">${esc(o.customer_name || 'Customer')}</p>
    ${o.customer_phone ? `<p>${esc(formatReceiptPhone(o.customer_phone))}</p>` : ''}
    ${addr.map((l) => `<p>${esc(l)}</p>`).join('')}
    ${notes.map((n) => `<p class="stl-r-note">Notes: ${esc(n)}</p>`).join('')}
    <p class="stl-r-rest">From ${esc(o.restaurant_name || 'Restaurant')}</p>
    <table class="stl-r-items">${items}</table>
    <table class="stl-r-totals">
      <tr><td>Subtotal</td><td class="stl-r-amt">${money(o.subtotal_cents || 0)}</td></tr>
      ${tax}
      <tr><td>Delivery fee</td><td class="stl-r-amt">${money(o.delivery_fee_cents || 0)}</td></tr>
      <tr><td>Tip</td><td class="stl-r-amt">${money(o.tip_cents || 0)}</td></tr>
      <tr class="stl-r-grand"><td>Total</td><td class="stl-r-amt">${money(o.total_cents || 0)}</td></tr>
    </table>
    <p class="stl-r-pay">${esc(receiptPaymentLine(o))}</p>
    ${receiptPaymentRef(o) ? `<p class="stl-r-ref">${esc(receiptPaymentRef(o))}</p>` : ''}
    ${placed ? `<p>${esc(placed)}</p>` : ''}
    ${win ? `<p>${esc(win)}</p>` : ''}
  </article>`;
}

function printReceipts(list) {
  const orders = (list || []).filter((o) => o && o.status !== 'cancelled');
  if (!orders.length) {
    alert('No orders to print.');
    return;
  }
  let root = document.getElementById('stl-receipt-root');
  if (!root) {
    root = document.createElement('div');
    root.id = 'stl-receipt-root';
    root.className = 'stl-receipt-root';
    root.setAttribute('aria-hidden', 'true');
    document.body.appendChild(root);
  }
  root.innerHTML = orders.map(receiptHtml).join('');
  const cleanup = () => {
    document.body.classList.remove('stl-printing');
    window.removeEventListener('afterprint', cleanup);
  };
  window.addEventListener('afterprint', cleanup);
  document.body.classList.add('stl-printing');
  setTimeout(() => window.print(), 50);
}

// Let Chrome offer "Add to Home screen" / Install app (HTTPS + this worker + the manifest).
if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    // t180: when a NEW worker takes over a page that an older worker was controlling, reload once
    // so the phone shows the newest page/scripts (e.g. the "Get the app" card) without a manual refresh.
    const hadController = Boolean(navigator.serviceWorker.controller);
    let reloadedForUpdate = false;
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (!hadController || reloadedForUpdate) return;
      reloadedForUpdate = true;
      window.location.reload();
    });
    navigator.serviceWorker.register('/sw.js', { updateViaCache: 'none' })
      .then((reg) => {
        reg.update().catch(() => {}); // t188: offline, the update check fails; ignore it (no uncaught error on iPhone)
        // Check again when the customer comes back to the tab / installed app.
        document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') reg.update().catch(() => {}); });
      })
      .catch(() => {});
  });
}

function paintBuild() {
  if (document.querySelector('.app-build')) return;
  const el = document.createElement('div');
  el.className = 'app-build';
  el.textContent = 'Build ' + APP_BUILD;
  document.body.appendChild(el);
}
if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', paintBuild);
else paintBuild();


/* ---------- t170: light / dark switch, restaurant emoji tiles ---------- */
/** Light or dark follows the phone; the round button in the header overrides it (remembered in this browser). */
function themeIsDark() {
  const t = document.documentElement.dataset.theme;
  if (t) return t === 'dark';
  if (document.body && document.body.classList.contains('cust')) return true;   // customer pages are dark unless chosen otherwise
  return window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
}
function initThemeButton() {
  if (document.querySelector('.theme-btn')) return;
  const host = document.querySelector('.bar .wrap') || document.querySelector('header.brand') || document.querySelector('header') || document.body;
  const b = document.createElement('button');
  if (host === document.body) b.className = 'theme-btn float';
  b.type = 'button'; b.classList.add('theme-btn');
  const paint = () => { const d = themeIsDark(); b.textContent = d ? '☀' : '☾'; b.setAttribute('aria-label', d ? 'Switch to light mode' : 'Switch to dark mode'); b.title = b.getAttribute('aria-label'); };
  b.onclick = () => {
    const next = themeIsDark() ? 'light' : 'dark';
    document.documentElement.dataset.theme = next;
    try { localStorage.setItem('stl-theme', next); } catch {}
    paint();
  };
  paint();
  host.appendChild(b);
}
if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', initThemeButton);
else initThemeButton();

const FOOD_EMOJI = [[/burger/i, '🍔'], [/taco|mexic|burrito|quesad/i, '🌮'], [/pizza/i, '🍕'], [/bbq|barbecue|smok|ribs?\b/i, '🍖'],
  [/chicken|wings?\b/i, '🍗'], [/hot ?dog|corn ?dog/i, '🌭'], [/noodle|ramen|thai|chinese|pho\b|asian/i, '🍜'], [/sushi|japan/i, '🍣'],
  [/vegan|vegetarian|salad|health|bowl/i, '🥗'], [/coffee|cafe|espresso/i, '☕'], [/ice ?cream|dessert|sweet|treat|crepe|donut|bak(e|ery)/i, '🍦'],
  [/breakfast|pancake|waffle|brunch/i, '🥞'], [/sandwich|\bsubs?\b|deli|grilled cheese/i, '🥪'], [/fries|fry\b/i, '🍟'], [/curry|indian/i, '🍛'],
  [/gyro|greek|mediterr|falafel/i, '🥙'], [/seafood|fish|lobster|shrimp/i, '🦐'], [/drink|juice|lemonade|tea\b|boba|smoothie|bar\b/i, '🥤'],
  [/pasta|italian/i, '🍝'], [/pretzel/i, '🥨'], [/kettle|popcorn/i, '🍿']];
/** Tile content for a restaurant: its photo, else an emoji (one it chose, or one guessed from cuisine/name), else initials. */
function logoInner(r) {
  if (r.image) return `<img src="${esc(r.image)}" alt="" loading="lazy" />`;
  const own = /\p{Extended_Pictographic}/u.test(r.logo_text || '') ? r.logo_text : '';
  if (own) return esc(own);
  const hit = FOOD_EMOJI.find(([re]) => re.test(`${r.cuisine || ''} ${r.name || ''}`));
  if (hit) return hit[1];
  return esc((r.logo_text || String(r.name || '').split(/\s+/).map((w) => w[0]).join('').slice(0, 2)).toUpperCase());
}

/* ---------- t170: customer pages: monogram tiles, one restaurant per order ---------- */
/** The initials shown when a restaurant has no logo (or its logo link fails to load): "Demo Grill" -> "DG". */
function monoText(r) {
  const t = String(r.logo_text || '').replace(/\p{Extended_Pictographic}/gu, '').trim();
  return (t || String(r.name || '').split(/\s+/).map((w) => w[0]).join('')).slice(0, 2).toUpperCase() || '?';
}
/** Clean monogram (or the restaurant's own logo) for customer tiles: no emoji, never a food photo. */
function logoMono(r) {
  if (r.image) return `<img src="${esc(r.image)}" alt="" loading="lazy" data-mono="${esc(monoText(r))}" />`;
  return esc(monoText(r));
}
/** A logo link that can't load (dead URL, blocked host) falls back to the initials badge instead of a broken image. */
document.addEventListener('error', (e) => {
  const img = e.target;
  if (!img || img.tagName !== 'IMG' || !img.dataset || !img.dataset.mono) return;
  const badge = img.parentElement;
  if (badge) { badge.classList.add('mono'); badge.classList.remove('img'); badge.textContent = img.dataset.mono; }
}, true);

/** Small confirm dialog (replaces window.confirm). Resolves true / false. */
function stlConfirm({ title, body, yes, no }) {
  return new Promise((resolve) => {
    const wrap = document.createElement('div');
    wrap.className = 'stl-modal';
    wrap.innerHTML = `<div class="stl-modal-card" role="alertdialog" aria-modal="true" aria-labelledby="stl-m-t">
      <h2 id="stl-m-t">${esc(title)}</h2><p>${esc(body)}</p>
      <div class="stl-modal-btns"><button type="button" class="stl-no">${esc(no)}</button><button type="button" class="stl-yes">${esc(yes)}</button></div></div>`;
    const done = (v) => { document.removeEventListener('keydown', onKey); wrap.remove(); resolve(v); };
    const onKey = (e) => { if (e.key === 'Escape') done(false); };
    wrap.querySelector('.stl-no').onclick = () => done(false);
    wrap.querySelector('.stl-yes').onclick = () => done(true);
    wrap.addEventListener('click', (e) => { if (e.target === wrap) done(false); });
    document.addEventListener('keydown', onKey);
    document.body.appendChild(wrap);
    wrap.querySelector('.stl-yes').focus();
  });
}

/** Restaurants (other than rid) that already have items in this browser's cart. */
function otherCarts(rid, eventId) {
  const out = [];
  for (let i = 0; i < localStorage.length; i++) {
    const k = localStorage.key(i);
    if (!k || !k.startsWith('cart-') || k === Cart.key(rid)) continue;
    const id = k.slice(5);
    const n = Cart.count(Cart.load(id, eventId));
    if (n) out.push({ id, count: n });
  }
  return out;
}

/**
 * One restaurant per order. Call before adding to / opening a restaurant's cart. If another
 * restaurant already has items, ask; on yes those carts are emptied. Resolves true when it is fine to go on.
 */
async function ensureSingleRestaurant(rid, eventId, toName) {
  const others = otherCarts(rid, eventId);
  if (!others.length) return true;
  let names = {};
  try { (await api('/api/restaurants')).restaurants.forEach((r) => { names[r.id] = r.name; }); } catch {}
  const from = others.map((o) => names[o.id] || 'another restaurant').join(' and ');
  const n = others.reduce((t, o) => t + o.count, 0);
  const ok = await stlConfirm({
    title: `Switch to ${toName || 'this restaurant'}?`,
    body: `One order can come from one restaurant. Your cart from ${from} (${n} item${n === 1 ? '' : 's'}) will be cleared.`,
    yes: 'Clear cart and switch', no: 'Keep my cart',
  });
  if (ok) others.forEach((o) => Cart.clear(o.id));
  return ok;
}

/* t182: NO stock-photo fallback. An item (or restaurant) with no picture of its own shows a plain blank tile,
   never a guessed food photo (a drink must never show a burger). */
/** The item's own photo URL, or '' when it has none (callers then show a blank look-A tile / no image area). */
function photoOf(obj) {
  return obj && typeof obj.image === 'string' ? obj.image : '';
}
