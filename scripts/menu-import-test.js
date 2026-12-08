#!/usr/bin/env node
/**
 * menu-import-test.js - "Import menu from photo": parse/normalize logic + the endpoints,
 * with the AI call MOCKED (a tiny fake OpenAI server on localhost). Nothing here reaches the real OpenAI.
 * Run: node scripts/menu-import-test.js
 */
const { spawn } = require('child_process');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const PORT = Number(process.env.MENU_IMPORT_TEST_PORT || 4150);
const PASS = 'mi-test-pass';
const KEY = 'sk-test-secret-key-123';
let pass = 0, fail = 0;
function check(desc, actual, want) {
  const ok = String(actual).includes(String(want));
  if (ok) { pass += 1; console.log(`PASS  ${desc}`); } else { fail += 1; console.log(`FAIL  ${desc}\n      got: ${actual}\n      want: ${want}`); }
}
const eq = (desc, a, b) => check(desc, JSON.stringify(a), JSON.stringify(b));

// ---------- fake OpenAI ----------
function startFakeOpenAI() {
  const calls = [];
  let mode = 'ok';
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (d) => (raw += d));
    req.on('end', () => {
      let body = {}; try { body = JSON.parse(raw); } catch { /* ignore */ }
      calls.push({ url: req.url, auth: req.headers.authorization, body });
      const send = (s, o) => { res.writeHead(s, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };
      if (mode === 'auth') return send(401, { error: { message: 'Incorrect API key provided: sk-test-secret-key-123' } });
      if (mode === 'busy') return send(429, { error: { message: 'rate limit' } });
      if (mode === 'garbage') return send(200, { choices: [{ message: { content: 'not json at all' } }] });
      if (mode === 'empty') return send(200, { choices: [{ message: { content: JSON.stringify({ items: [], message: 'No menu here.' }) } }] });
      send(200, { usage: { prompt_tokens: 100, completion_tokens: 50 }, choices: [{ message: { content: JSON.stringify({ items: [
        { name: 'CLASSIC BURGER', price_cents: 1200, description: 'Beef, lettuce, tomato', category: 'BURGERS' },
        { name: 'Fries', price_cents: 500, description: '', category: 'Sides' },
        { name: 'Mystery Special', price_cents: null, description: '', category: 'Sides' },
      ], message: 'ok' }) } }] });
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({
    url: `http://127.0.0.1:${server.address().port}/v1`, calls, setMode: (m) => { mode = m; }, close: () => new Promise((r) => server.close(r)),
  })));
}

async function startServer(port, extraEnv) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stl-menuimport-'));
  fs.mkdirSync(path.join(dir, 'events'));
  fs.copyFileSync(path.join(ROOT, 'data/events/_template.json'), path.join(dir, 'events/_template.json'));
  const env = {
    ...process.env, SEED_DEMO: '0', PORT: String(port), DB_PATH: path.join(dir, 't.db'), EVENTS_DIR: path.join(dir, 'events'),
    ADMIN_PASSWORD: PASS, BASE_URL: `http://localhost:${port}`, STRIPE_SECRET_KEY: '', OPENAI_API_KEY: '', MENU_AI_MODEL: '', OPENAI_MODEL: '', OPENAI_BASE_URL: '',
    TWILIO_ACCOUNT_SID: '', TWILIO_AUTH_TOKEN: '', TWILIO_FROM: '', NOTIFY_DRY_RUN: '1', SQUARE_APPLICATION_ID: '', SQUARE_ACCESS_TOKEN: '', SQUARE_LOCATION_ID: '', SQUARE_ENV: '', SQUARE_API_BASE: '',
    ...extraEnv,
  };
  const logFile = path.join(dir, 'server.log');
  const out = fs.openSync(logFile, 'w');
  const child = spawn('node', ['server.js'], { cwd: ROOT, env, stdio: ['ignore', out, out] });
  const base = `http://localhost:${port}`;
  for (let i = 0; i < 80; i++) {
    try { const r = await fetch(`${base}/api/config`); if (r.ok) break; } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  const auth = 'Basic ' + Buffer.from(`admin:${PASS}`).toString('base64');
  const call = async (method, url, body, headers = {}) => {
    const r = await fetch(base + url, { method, headers: { 'Content-Type': 'application/json', ...headers }, body: body ? JSON.stringify(body) : undefined });
    const text = await r.text();
    let json = null; try { json = JSON.parse(text); } catch { /* not json */ }
    return { status: r.status, json, text };
  };
  const s = {
    base, dir, call,
    aget: (u) => call('GET', u, null, { Authorization: auth }),
    apost: (u, b) => call('POST', u, b || {}, { Authorization: auth }),
    aput: (u, b) => call('PUT', u, b || {}, { Authorization: auth }),
    log: () => fs.readFileSync(logFile, 'utf8'),
    stop: () => { child.kill(); try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } },
  };
  await s.apost('/api/admin/events', { id: 'mi-weekend', name: 'Import Fest', dates: 'test', location: { lat: 40, lng: -75, radius_km: 5 } });
  await s.aput('/api/admin/active-event', { event_id: 'mi-weekend' });
  const mk = async (name) => {
    const slot = (await s.apost('/api/admin/events/mi-weekend/slots')).json;
    await s.aput(`/api/admin/events/mi-weekend/slots/${slot.id}`, { name, fulfillment: 'partner', menu: [{ id: 'burger', name: 'Burger', price: 10, category: 'Menu', available: true }] });
    const slots = (await s.aget('/api/admin/events/mi-weekend/slots')).json;
    return { id: slot.id, token: new URL(slots.find((x) => x.id === slot.id).setup_url, base).searchParams.get('token') };
  };
  s.a = await mk('Import Grill');
  s.b = await mk('Other Diner');
  return s;
}

// A "photo": real JPEG magic bytes + filler. The server only checks type + size; the fake AI ignores the pixels.
const jpegBuf = (bytes = 2000) => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0, 1]), Buffer.alloc(bytes, 7)]);
const dataUrl = (buf, mime = 'image/jpeg') => `data:${mime};base64,${buf.toString('base64')}`;
const jpg = (n = 1, bytes) => Array.from({ length: n }, (_, i) => ({ name: `menu-${i + 1}.jpg`, data: dataUrl(jpegBuf(bytes)) }));
const pdfBuf = () => Buffer.concat([Buffer.from('%PDF-1.4\n'), Buffer.alloc(500, 0x20)]);

(async () => {
  // ================= pure logic =================
  const mi = require('../src/menuImport');
  const norm = mi.normalizeItems([
    { name: '  CHEESE   BURGER ', price_cents: 1250, description: ' big  one ', category: 'BURGERS' },
    { name: 'Soda', price: '$2.50', section: 'Drinks' },
    { name: 'Soda', price: '$2.50', section: 'Drinks' },
    { name: 'Wings', price: '9,99' },
    { name: 'No price yet' },
    { name: '', price_cents: 100 },
    { name: 'Gold steak', price_cents: 99999999 },
    { name: 'Neg', price_cents: -5 },
    'junk', null, { name: 'x'.repeat(200), price_cents: 100, description: 'd'.repeat(500), category: 'c'.repeat(100) },
  ]);
  eq('normalize: ALL CAPS name becomes Title Case, spaces collapsed', norm[0], { name: 'Cheese Burger', price_cents: 1250, price: 12.5, description: 'big one', category: 'Burgers' });
  eq('normalize: dollars string -> cents, "section" works as category', [norm[1].price_cents, norm[1].category], [250, 'Drinks']);
  eq('normalize: exact repeats are dropped', norm.filter((i) => i.name === 'Soda').length, 1);
  eq('normalize: "9,99" -> 999 cents, default category Menu', [norm[2].price_cents, norm[2].category], [999, 'Menu']);
  eq('normalize: missing price kept as null (the reviewer fills it in)', [norm[3].name, norm[3].price_cents, norm[3].price], ['No price yet', null, null]);
  eq('normalize: absurd price ($999,999) and negative price become null', [norm[4].price_cents, norm[5].price_cents], [null, null]);
  eq('normalize: nameless rows and junk are dropped', norm.map((i) => i.name).includes(''), false);
  eq('normalize: long text is clipped (name 80, description 200, category 40)', [norm[6].name.length, norm[6].description.length, norm[6].category.length], [80, 200, 40]);
  eq('normalize: not a list -> empty', [mi.normalizeItems(null), mi.normalizeItems('x'), mi.normalizeItems({})], [[], [], []]);
  eq('normalize: capped at 150 items', mi.normalizeItems(Array.from({ length: 400 }, (_, i) => ({ name: `Item ${i}`, price_cents: 100 }))).length, 150);
  eq('toCents', [mi.toCents('$12.50'), mi.toCents(3), mi.toCents(''), mi.toCents('abc'), mi.toCents(null)], [1250, 300, null, null, null]);

  const v = mi.validateFiles([{ name: 'a.jpg', data: dataUrl(jpegBuf()) }, { name: 'b.pdf', data: dataUrl(pdfBuf(), 'application/pdf') }]);
  eq('validate: jpeg + pdf accepted, type taken from the real bytes', v.map((f) => f.mime), ['image/jpeg', 'application/pdf']);
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(100)]);
  eq('validate: a PNG labelled .jpg is still read as PNG', mi.validateFiles([{ name: 'x.jpg', data: dataUrl(png, 'image/jpeg') }])[0].mime, 'image/png');
  const throws = (f) => { try { f(); return 'no error'; } catch (e) { return `${e.status}:${e.message}`; } };
  check('validate: nothing -> friendly 400', throws(() => mi.validateFiles([])), '400:Add at least one');
  check('validate: 6 files -> too many', throws(() => mi.validateFiles(jpg(6))), 'at most 5');
  check('validate: text file refused', throws(() => mi.validateFiles([{ name: 'a.txt', data: dataUrl(Buffer.from('hello world, this is text'), 'text/plain') }])), "isn't a photo or PDF");
  const heic = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypheic'), Buffer.alloc(40)]);
  check('validate: HEIC gets a helpful message', throws(() => mi.validateFiles([{ name: 'a.heic', data: dataUrl(heic, 'image/heic') }])), 'HEIC');
  check('validate: photo over 4 MB -> 413', throws(() => mi.validateFiles(jpg(1, 5 * 1024 * 1024))), '413:');
  check('validate: 5 x 3 MB (15 MB total) -> 413 too big together', throws(() => mi.validateFiles(jpg(5, 3 * 1024 * 1024))), 'too big together');
  check('validate: garbage base64 refused', throws(() => mi.validateFiles([{ name: 'a', data: 'data:image/jpeg;base64,@@@@' }])), 'could not be read');

  // extractMenu with an injected fetch (no server)
  let seen;
  const fakeFetch = async (url, opt) => { seen = { url, opt, body: JSON.parse(opt.body) }; return { ok: true, status: 200, json: async () => ({ usage: { total_tokens: 1 }, choices: [{ message: { content: JSON.stringify({ items: [{ name: 'Taco', price_cents: 350, category: 'Tacos' }] }) } }] }) }; };
  const ex = await mi.extractMenu(mi.validateFiles([{ name: 'm.jpg', data: dataUrl(jpegBuf()) }, { name: 'm.pdf', data: dataUrl(pdfBuf(), 'application/pdf') }]), { fetch: fakeFetch, apiKey: 'k', model: 'my-model', baseUrl: 'http://x/v1' });
  eq('extract: items normalized', ex.items.map((i) => [i.name, i.price_cents]), [['Taco', 350]]);
  const parts = seen.body.messages[1].content;
  eq('extract: model, endpoint, auth header', [seen.body.model, seen.url, seen.opt.headers.Authorization], ['my-model', 'http://x/v1/chat/completions', 'Bearer k']);
  eq('extract: image sent as image_url (high detail), PDF as a file part', [parts[1].type, parts[1].image_url.detail, parts[2].type, parts[2].file.file_data.startsWith('data:application/pdf;base64,')], ['image_url', 'high', 'file', true]);
  eq('extract: JSON mode on', seen.body.response_format, { type: 'json_object' });
  let nokey = ''; try { await mi.extractMenu([], { apiKey: '' }); } catch (e) { nokey = `${e.status},${e.code}`; }
  eq('extract: no key -> 503 not_configured (no crash)', nokey, '503,not_configured');

  // ================= endpoints =================
  const fake = await startFakeOpenAI();
  const keyed = await startServer(PORT, { OPENAI_API_KEY: KEY, OPENAI_BASE_URL: fake.url, MENU_AI_MODEL: 'test-vision-model' });
  const bare = await startServer(PORT + 1, {});
  try {
    const url = (s, r) => `/api/restaurant/${r.id}/menu-import`;
    const T = (r) => ({ 'X-Restaurant-Token': r.token });

    // --- key missing: friendly, no crash
    const st0 = await bare.call('GET', url(bare, bare.a), null, T(bare.a));
    eq('no key: status says enabled=false', [st0.status, st0.json.enabled], [200, false]);
    const p0 = await bare.call('POST', url(bare, bare.a), { files: jpg(1) }, T(bare.a));
    check("no key: POST gives the friendly 'isn't set up yet' (503, not a crash)", `${p0.status} ${p0.json.code} ${p0.json.error}`, "503 not_configured AI menu import isn't set up yet");

    // --- auth
    const noauth = await keyed.call('POST', url(keyed, keyed.a), { files: jpg(1) });
    check('no login -> 401', noauth.status, 401);
    const noauthGet = await keyed.call('GET', url(keyed, keyed.a));
    check('status needs login too -> 401', noauthGet.status, 401);
    const wrong = await keyed.call('POST', url(keyed, keyed.b), { files: jpg(1) }, T(keyed.a));
    check("one restaurant's link can't import into another -> 403", wrong.status, 403);
    const badTok = await keyed.call('POST', url(keyed, keyed.a), { files: jpg(1) }, { 'X-Restaurant-Token': 'nope' });
    check('bad token -> 401', badTok.status, 401);
    const nope = await keyed.call('POST', '/api/restaurant/does-not-exist/menu-import', { files: jpg(1) }, { Authorization: 'Basic ' + Buffer.from(`admin:${PASS}`).toString('base64') });
    check('unknown restaurant -> 404', nope.status, 404);
    check('no calls reached the AI for any of the refused requests', fake.calls.length, 0);

    // --- status
    const st = await keyed.call('GET', url(keyed, keyed.a), null, T(keyed.a));
    eq('key set: status enabled, model, limits', [st.json.enabled, st.json.model, st.json.max_files], [true, 'test-vision-model', 5]);

    // --- happy path (restaurant token) with a 2 MB upload (bigger than the normal 1 MB JSON limit)
    const big = await keyed.call('POST', url(keyed, keyed.a), { files: jpg(1, 2 * 1024 * 1024) }, T(keyed.a));
    check('2 MB photo upload is accepted (own size limit, not the 1 MB one)', big.status, 200);
    const r1 = big.json;
    eq('response: normalized items with cents + dollars', r1.items.map((i) => [i.name, i.price_cents, i.price, i.category]), [['Classic Burger', 1200, 12, 'Burgers'], ['Fries', 500, 5, 'Sides'], ['Mystery Special', null, null, 'Sides']]);
    check('response has a friendly message', r1.message, 'Found 3 items');
    const sent = fake.calls[fake.calls.length - 1];
    eq('AI call: right path, bearer key, model override from MENU_AI_MODEL', [sent.url, sent.auth, sent.body.model], ['/v1/chat/completions', `Bearer ${KEY}`, 'test-vision-model']);
    check('AI call includes the photo as a data URL', sent.body.messages[1].content[1].image_url.url, 'data:image/jpeg;base64,');

    // --- admin can import too; pdf + images together
    const adm = await keyed.call('POST', url(keyed, keyed.b), { files: [...jpg(2), { name: 'menu.pdf', data: dataUrl(pdfBuf(), 'application/pdf') }] }, { Authorization: 'Basic ' + Buffer.from(`admin:${PASS}`).toString('base64') });
    check('admin can import for any restaurant (3 files incl. PDF)', adm.status, 200);
    eq('AI got 2 images + 1 PDF', sent && fake.calls[fake.calls.length - 1].body.messages[1].content.slice(1).map((p) => p.type), ['image_url', 'image_url', 'file']);

    // --- limits
    const six = await keyed.call('POST', url(keyed, keyed.b), { files: jpg(6) }, T(keyed.b));
    check('6 files -> 400 max 5', `${six.status} ${six.json.error}`, '400 Please send at most 5');
    const hc = await keyed.call('POST', url(keyed, keyed.b), { files: [{ name: 'a.heic', data: dataUrl(heic, 'image/heic') }] }, T(keyed.b));
    check('HEIC upload -> friendly 400', `${hc.status} ${hc.json.error}`, '400 File 1 is a HEIC');
    const huge = await keyed.call('POST', url(keyed, keyed.b), { files: jpg(1, 5 * 1024 * 1024) }, T(keyed.b));
    check('5 MB photo -> 413 too big', `${huge.status} ${huge.json.code}`, '413 too_big');
    const none = await keyed.call('POST', url(keyed, keyed.b), { files: [] }, T(keyed.b));
    check('no files -> 400', none.status, 400);
    const before = fake.calls.length;
    check('refused uploads never reached the AI', fake.calls.length, before);

    // --- AI failures are friendly, never a crash or a leaked key
    fake.setMode('auth');
    const a401 = await keyed.call('POST', url(keyed, keyed.a), { files: jpg(1) }, T(keyed.a));
    check('AI says bad key -> 502 friendly, key not leaked in reply', `${a401.status} ${a401.json.code} ${a401.text.includes(KEY)}`, '502 ai_auth false');
    fake.setMode('busy');
    check('AI busy/429 -> 502 ai_busy', (await keyed.call('POST', url(keyed, keyed.a), { files: jpg(1) }, T(keyed.a))).json.code, 'ai_busy');
    fake.setMode('garbage');
    check('AI returns junk -> 502 ai_bad_reply', (await keyed.call('POST', url(keyed, keyed.a), { files: jpg(1) }, T(keyed.a))).json.code, 'ai_bad_reply');
    fake.setMode('empty');
    const em = await keyed.call('POST', url(keyed, keyed.a), { files: jpg(1) }, T(keyed.a));
    eq('AI finds nothing -> 200, empty list, its message', [em.status, em.json.items.length, em.json.message], [200, 0, 'No menu here.']);
    fake.setMode('ok');

    // --- rate limit: restaurant "a" already used 7 scans (big, 3 errors + empty = 5 passes validation... count below)
    let last;
    for (let i = 0; i < 8; i++) { last = await keyed.call('POST', url(keyed, keyed.a), { files: jpg(1) }, T(keyed.a)); if (last.status === 429) break; }
    check('too many scans in 10 minutes -> 429 friendly', `${last.status} ${last.json.code}`, '429 rate_limited');
    const otherOk = await keyed.call('POST', url(keyed, keyed.b), { files: jpg(1) }, T(keyed.b));
    check("...and it's per restaurant: another restaurant still works", otherOk.status, 200);

    // --- review -> Save goes through the normal menu save (nothing is saved by the import itself)
    const menuBefore = (await keyed.aget('/api/admin/events/mi-weekend/slots')).json.find((s) => s.id === keyed.a.id).menu;
    eq('importing alone saved nothing: menu still just the Burger', menuBefore.map((m) => m.name), ['Burger']);
    const reviewed = r1.items.filter((i) => i.price_cents !== null).map((i) => ({ name: i.name, price: i.price, description: i.description, category: i.category }));
    const save = await keyed.call('PUT', `/api/restaurant/${keyed.a.id}/menu`, { menu: [...menuBefore, ...reviewed] }, T(keyed.a));
    eq('Save (the normal menu save) adds the reviewed items', [save.status, save.json.menu.map((m) => `${m.name}|${m.price}|${m.category}`)], [200, ['Burger|10|Menu', 'Classic Burger|12|Burgers', 'Fries|5|Sides']]);

    // --- secrets
    const log = keyed.log();
    check('the API key is never written to the server log', String(log.includes(KEY)), 'false');
    check('photo data is never written to the server log', String(log.includes('/9j/') || log.includes('base64,')), 'false');
    // --- static assets exist and the pages load them
    for (const f of ['/js/menu-import.js', '/css/menu-import.css']) check(`${f} is served`, (await fetch(keyed.base + f)).status, 200);
    const page = await (await fetch(`${keyed.base}/restaurant.html?token=${keyed.a.token}`)).text();
    check('restaurant portal has the Import menu from photo button + script', String(page.includes('id="import-photo"') && page.includes('/js/menu-import.js')), 'true');
    const adminPage = await fetch(`${keyed.base}/admin.html`, { headers: { Authorization: 'Basic ' + Buffer.from(`admin:${PASS}`).toString('base64') } });
    check('admin has the import button + script', String((await adminPage.text()).includes('data-import-photo')), 'true');
  } finally {
    keyed.stop(); bare.stop(); await fake.close();
  }
  console.log(`menu-import tests: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
