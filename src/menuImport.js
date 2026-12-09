/**
 * menuImport.js - "Import menu from photo": read photos / PDFs of a printed menu with an AI
 * vision model and turn them into menu items.
 *
 * The result is only a PROPOSAL. The restaurant (or admin) reviews and edits it in the app
 * and nothing is saved until they press Save (which uses the normal menu save).
 *
 * Pure helpers (validateFiles, normalizeItems) are unit-tested; extractMenu does the one
 * network call and takes an optional fetch so tests can mock the AI.
 */
const config = require('./config');

const MAX_FILES = 5;
const MAX_IMAGE_BYTES = 4 * 1024 * 1024; // per photo (the app shrinks photos to ~0.5 MB before sending)
const MAX_PDF_BYTES = 8 * 1024 * 1024;
const MAX_TOTAL_BYTES = 12 * 1024 * 1024; // all files together, after decoding
const MAX_ITEMS = 150;
const MAX_PRICE_CENTS = 100000; // $1,000 per item - anything higher is almost certainly a misread

const IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'];

const bad = (message, status = 400, code = 'bad_request') => Object.assign(new Error(message), { status, code });

/** What the file bytes really are (don't trust the browser's label). */
function sniff(buf) {
  if (buf.length < 12) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.slice(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (buf.slice(0, 4).toString('latin1') === 'RIFF' && buf.slice(8, 12).toString('latin1') === 'WEBP') return 'image/webp';
  if (buf.slice(0, 3).toString('latin1') === 'GIF') return 'image/gif';
  if (buf.slice(0, 5).toString('latin1') === '%PDF-') return 'application/pdf';
  if (buf.slice(4, 8).toString('latin1') === 'ftyp' && /^(heic|heix|hevc|hevx|mif1|msf1|heim|heis)/.test(buf.slice(8, 12).toString('latin1'))) return 'image/heic';
  return null;
}

/**
 * Check the uploaded files ([{ name, data }] where data is a base64 data URL or plain base64).
 * Returns [{ name, mime, base64, bytes }] or throws a 400 with a friendly message.
 */
function validateFiles(files) {
  if (!Array.isArray(files) || !files.length) throw bad('Add at least one photo or PDF of the menu.');
  if (files.length > MAX_FILES) throw bad(`Please send at most ${MAX_FILES} files at a time.`);
  let total = 0;
  return files.map((f, i) => {
    const label = `File ${i + 1}`;
    const raw = String((f && f.data) || '');
    const comma = raw.startsWith('data:') ? raw.indexOf(',') : -1;
    const b64 = (comma >= 0 ? raw.slice(comma + 1) : raw).replace(/\s+/g, '');
    if (!b64 || !/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) throw bad(`${label} could not be read. Try taking the photo again.`);
    const buf = Buffer.from(b64, 'base64');
    const mime = sniff(buf);
    if (mime === 'image/heic') throw bad(`${label} is a HEIC photo, which can't be read here. Take it with the camera button, or save it as a JPG first.`);
    if (!mime) throw bad(`${label} isn't a photo or PDF I can read. Use a JPG, PNG, or PDF.`);
    const limit = mime === 'application/pdf' ? MAX_PDF_BYTES : MAX_IMAGE_BYTES;
    if (buf.length > limit) throw bad(`${label} is too big (max ${limit / 1024 / 1024} MB). Try a smaller photo.`, 413, 'too_big');
    total += buf.length;
    if (total > MAX_TOTAL_BYTES) throw bad(`Those files are too big together (max ${MAX_TOTAL_BYTES / 1024 / 1024} MB). Send fewer or smaller photos.`, 413, 'too_big');
    return { name: String((f && f.name) || `menu-${i + 1}`).slice(0, 80), mime, base64: b64, bytes: buf.length };
  });
}

const titleCase = (s) => s.toLowerCase().replace(/(^|[\s(/&-])([a-z])/g, (_, a, b) => a + b.toUpperCase());
/** "BBQ PORK SANDWICH" -> "Bbq Pork Sandwich" (only when the whole name is shouting). */
const unshout = (s) => (/[a-z]/.test(s) || !/[A-Z]{3,}/.test(s) ? s : titleCase(s));

/** "$12.50", "12,50", 12.5 -> 1250 (cents), or null when there's no usable price. */
function toCents(dollars) {
  if (dollars === null || dollars === undefined || dollars === '') return null;
  if (typeof dollars !== 'number' && (!/\d/.test(String(dollars)) || /^\s*-/.test(String(dollars)))) return null;
  const n = typeof dollars === 'number' ? dollars : Number(String(dollars).replace(/[^0-9.,]/g, '').replace(/,(\d{1,2})$/, '.$1').replace(/,/g, ''));
  if (!Number.isFinite(n) || n < 0) return null;
  return Math.round(n * 100);
}

/**
 * Clean the AI's answer. Accepts price_cents (preferred) or price in dollars. Drops rows with no name,
 * keeps rows with no price (price_cents: null) so the reviewer can type it, drops absurd prices,
 * removes repeats and caps the list.
 */
function normalizeItems(list) {
  if (!Array.isArray(list)) return [];
  const seen = new Set();
  const out = [];
  for (const i of list) {
    if (!i || typeof i !== 'object') continue;
    const name = unshout(String(i.name || '').replace(/\s+/g, ' ').trim()).slice(0, 80);
    if (!name) continue;
    let cents = null;
    if (i.price_cents !== undefined && i.price_cents !== null && i.price_cents !== '') {
      const c = Number(i.price_cents);
      cents = Number.isFinite(c) && c >= 0 ? Math.round(c) : null;
    } else if (i.price !== undefined) {
      cents = toCents(i.price);
    }
    if (cents !== null && cents > MAX_PRICE_CENTS) cents = null; // misread: let the reviewer fix it
    const category = unshout(String(i.category || i.section || '').replace(/\s+/g, ' ').trim()).slice(0, 40) || 'Menu';
    const key = `${name.toLowerCase()}|${category.toLowerCase()}|${cents}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      name,
      price_cents: cents,
      price: cents === null ? null : cents / 100,
      description: String(i.description || '').replace(/\s+/g, ' ').trim().slice(0, 200),
      category,
    });
    if (out.length >= MAX_ITEMS) break;
  }
  return out;
}

const SYSTEM_PROMPT = [
  'You read photos or PDFs of a restaurant menu and list every item for sale.',
  'Reply with JSON only: {"items":[{"name":string,"price_cents":integer|null,"description":string,"category":string}],"message":string}.',
  'price_cents is the price in US cents as a whole number ($12.50 -> 1250). Use null if an item has no price. If an item has several sizes, make one item per size and put the size in the name ("Fries (large)").',
  'category is the section heading the item sits under (Burgers, Drinks, Sides...). Use "Menu" if there are no headings.',
  'description is the short text printed under the item, max 15 words; use "" if none. Never invent items, prices, or descriptions that are not on the menu.',
  'Skip things that are not items for sale (phone numbers, hours, slogans). message is one short friendly sentence about what you found, or why you found nothing.',
].join(' ');

/**
 * Send the files to the vision model and return normalized items.
 * @param {Array} files  output of validateFiles()
 * @param {{fetch?:Function, apiKey?:string, model?:string, baseUrl?:string, timeoutMs?:number}} [opt]
 * @returns {Promise<{items:Array, message:string, model:string, usage:object|null}>}
 */
async function extractMenu(files, opt = {}) {
  const apiKey = opt.apiKey !== undefined ? opt.apiKey : config.openaiApiKey;
  if (!apiKey) throw bad("AI menu import isn't set up yet.", 503, 'not_configured');
  const model = opt.model || config.menuAiModel;
  const doFetch = opt.fetch || fetch;
  const content = [{ type: 'text', text: files.length > 1 ? `These ${files.length} files are pages/photos of one menu. List every item.` : 'List every item on this menu.' }];
  for (const f of files) {
    if (f.mime === 'application/pdf') content.push({ type: 'file', file: { filename: f.name.replace(/[^\w.-]+/g, '_') || 'menu.pdf', file_data: `data:application/pdf;base64,${f.base64}` } });
    else content.push({ type: 'image_url', image_url: { url: `data:${f.mime};base64,${f.base64}`, detail: 'high' } });
  }
  let res;
  try {
    res = await doFetch(`${opt.baseUrl || config.openaiBaseUrl}/chat/completions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model,
        temperature: 0,
        max_tokens: 4096,
        response_format: { type: 'json_object' },
        messages: [{ role: 'system', content: SYSTEM_PROMPT }, { role: 'user', content }],
      }),
      signal: AbortSignal.timeout(opt.timeoutMs || 90000),
    });
  } catch (e) {
    throw bad(e && e.name === 'TimeoutError' ? 'Reading the menu took too long. Try again with fewer or smaller photos.' : "Couldn't reach the AI service. Try again in a minute.", 502, 'ai_unreachable');
  }
  if (!res.ok) {
    let detail = '';
    try { detail = (await res.json()).error.message || ''; } catch { /* ignore */ }
    // Never log the key (OpenAI's own error text can quote part of it) or the photos.
    const safe = detail.split(apiKey).join('[key]').replace(/sk-[A-Za-z0-9_*-]+/g, '[key]').slice(0, 300);
    console.error(`[menuImport] AI error ${res.status}: ${safe}`);
    if (res.status === 401) throw bad("The AI key isn't accepted. The owner needs to check OPENAI_API_KEY.", 502, 'ai_auth');
    if (res.status === 429) throw bad('The AI is busy or out of credit right now. Try again in a minute.', 502, 'ai_busy');
    throw bad("The AI couldn't read that file. Try a clearer photo.", 502, 'ai_error');
  }
  let out;
  let usage = null;
  try {
    const data = await res.json();
    usage = data.usage || null;
    out = JSON.parse(data.choices[0].message.content);
  } catch {
    throw bad('The AI sent back something unreadable. Try again.', 502, 'ai_bad_reply');
  }
  const items = normalizeItems(out && out.items);
  const message = items.length
    ? `Found ${items.length} item${items.length === 1 ? '' : 's'}. Check them, fix anything wrong, then save.`
    : String((out && out.message) || "I couldn't find any items. Try a closer, brighter photo of the whole menu.").slice(0, 200);
  return { items, message, model, usage };
}

module.exports = { MAX_FILES, MAX_IMAGE_BYTES, MAX_PDF_BYTES, MAX_TOTAL_BYTES, MAX_ITEMS, validateFiles, normalizeItems, toCents, extractMenu, sniff };
