#!/usr/bin/env node
/**
 * t184: one-time cleanup of online (Openverse) stock photos.
 * Starts the real server on throwaway data folders and checks:
 *  - clears Openverse photos + credits, and an Openverse credit with no photo
 *  - keeps uploaded photos, other credits, logos, names, prices
 *  - backs up app.db and event files first
 *  - a cut-off / unreadable event file: no marker, retried on the next start
 *  - a failed backup: nothing changed, no marker, partial backup folder removed
 *  - runs only once; CLEAR_ONLINE_PHOTOS=0 skips it
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const { spawn } = require('child_process');

const ROOT = path.join(__dirname, '..');
let pass = 0, fail = 0;
function check(name, got, want) {
  const g = JSON.stringify(got), w = JSON.stringify(want);
  if (g === w) { pass++; console.log('PASS ', name); } else { fail++; console.log('FAIL ', name, '\n      got: ', g, '\n      want:', w); }
}

const IMG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAABoAAAAASUVORK5CYII=';
const OV = { photographer: 'vauvau', source: 'Openverse', license: 'CC BY 2.0' };

function fixture() {
  return {
    id: 'this-weekend', name: '', dates: '', location: null,
    restaurants: [
      { id: 'restaurant-1', name: 'Gilligans', logo_text: 'GI', image: IMG, window_starts: [], menu: [
        { id: 'smash-burger', name: 'Steak Burger', price: 12, category: 'Mains', available: true, image: IMG, image_credit: OV },
        { id: 'fries', name: 'Fries', price: 5, category: 'Sides', available: false, image: IMG, image_credit: OV },
        { id: 'own', name: 'Own photo', price: 3, category: 'Sides', available: true, image: IMG },
        { id: 'credit-only', name: 'Credit only', price: 4, category: 'Sides', available: true, image_credit: OV },
      ] },
      { id: 'restaurant-2', name: 'Disco pizza', logo_text: 'D', window_starts: [], menu: [
        { id: 'burrito', name: 'Cheese pizza', price: 25, category: 'Mains', available: true, image: IMG, image_credit: OV,
          option_groups: [{ id: 'size', name: 'Size', required: true, min: 1, max: 1, options: [{ id: 'a', name: 'Whole', price: 0 }] }] },
        { id: 'unsplash', name: 'Other credit', price: 6, category: 'Mains', available: true, image: IMG, image_credit: { photographer: 'Openverse', source: 'Unsplash' } },
      ] },
    ],
  };
}

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clear-photos-'));
  fs.mkdirSync(path.join(dir, 'events'));
  fs.writeFileSync(path.join(dir, 'events', 'this-weekend.json'), JSON.stringify(fixture(), null, 2));
  fs.writeFileSync(path.join(dir, 'events', '_template.json'), '{"id":"t","restaurants":[]}');
  return dir;
}
const evFile = (dir, id = 'this-weekend') => path.join(dir, 'events', `${id}.json`);
const readEv = (dir, id) => JSON.parse(fs.readFileSync(evFile(dir, id), 'utf8'));
const item = (ev, rid, mid) => ev.restaurants.find((r) => r.id === rid).menu.find((m) => m.id === mid);
const backups = (dir) => (fs.existsSync(path.join(dir, 'backups')) ? fs.readdirSync(path.join(dir, 'backups')) : []);

function freePort() {
  return new Promise((res) => { const s = net.createServer(); s.listen(0, () => { const p = s.address().port; s.close(() => res(p)); }); });
}
async function marker(dir) {
  const Database = require('better-sqlite3');
  const db = new Database(path.join(dir, 'app.db'), { readonly: true });
  const row = db.prepare("SELECT value FROM settings WHERE key = 'cleared_online_photos_t184'").get();
  db.close();
  return row ? JSON.parse(row.value) : null;
}
async function start(dir, extra = {}) {
  const port = await freePort();
  const child = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(port), DB_PATH: path.join(dir, 'app.db'), EVENTS_DIR: path.join(dir, 'events'), SEED_DEMO: '0', ADMIN_PASSWORD: 'test-only', BASE_URL: `http://localhost:${port}`, ...extra },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  child.stdout.on('data', (d) => { log += d; });
  child.stderr.on('data', (d) => { log += d; });
  const t0 = Date.now();
  while (!/running at/.test(log) && Date.now() - t0 < 15000) {
    if (child.exitCode !== null) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  return { child, log: () => log, port, ok: /running at/.test(log) };
}
async function stop(s) {
  if (s.child.exitCode !== null) return;
  s.child.kill();
  await new Promise((r) => s.child.once('exit', r));
}

(async () => {
  // 1. Normal run
  {
    const dir = setup();
    const s = await start(dir);
    check('server starts', s.ok, true);
    const ev = readEv(dir);
    check('clears the Openverse photos and credits', ['smash-burger', 'fries'].map((id) => [Boolean(item(ev, 'restaurant-1', id).image), Boolean(item(ev, 'restaurant-1', id).image_credit)]).concat([[Boolean(item(ev, 'restaurant-2', 'burrito').image), Boolean(item(ev, 'restaurant-2', 'burrito').image_credit)]]), [[false, false], [false, false], [false, false]]);
    check('clears an Openverse credit left on an item with no photo', Boolean(item(ev, 'restaurant-1', 'credit-only').image_credit), false);
    check('keeps an uploaded photo and a photo with a non-Openverse credit', [item(ev, 'restaurant-1', 'own').image === IMG, item(ev, 'restaurant-2', 'unsplash').image === IMG, item(ev, 'restaurant-2', 'unsplash').image_credit.source], [true, true, 'Unsplash']);
    check('keeps logo, names, prices, sold-out flag and options', [ev.restaurants[0].image === IMG, item(ev, 'restaurant-1', 'smash-burger').price, item(ev, 'restaurant-1', 'fries').available, item(ev, 'restaurant-2', 'burrito').option_groups[0].options[0].name], [true, 12, false, 'Whole']);
    const b = backups(dir);
    const bdir = b.length === 1 ? path.join(dir, 'backups', b[0]) : null;
    check('one backup folder with app.db and the event file', [b.length, Boolean(bdir && fs.existsSync(path.join(bdir, 'app.db'))), Boolean(bdir && fs.existsSync(path.join(bdir, 'events', 'this-weekend.json')))], [1, true, true]);
    check('backup event file still has the photos', Boolean(bdir && item(JSON.parse(fs.readFileSync(path.join(bdir, 'events', 'this-weekend.json'), 'utf8')), 'restaurant-1', 'smash-burger').image), true);
    check('marker set', Boolean(await marker(dir)), true);
    check('log lists what was cleared', /cleared 4 online photos/.test(s.log()), true);
    await stop(s);

    // Runs only once: a re-added Openverse photo survives a restart.
    const ev2 = readEv(dir);
    item(ev2, 'restaurant-1', 'smash-burger').image = IMG;
    item(ev2, 'restaurant-1', 'smash-burger').image_credit = OV;
    fs.writeFileSync(evFile(dir), JSON.stringify(ev2, null, 2));
    const s2 = await start(dir);
    check('restart does not run it again (re-added stock photo kept)', Boolean(item(readEv(dir), 'restaurant-1', 'smash-burger').image), true);
    check('restart makes no new backup', backups(dir).length, 1);
    await stop(s2);
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // 2. Cut-off event file at first start
  {
    const dir = setup();
    const other = { ...fixture(), id: 'other-event' };
    fs.writeFileSync(evFile(dir, 'other-event'), JSON.stringify(other, null, 2));
    const good = fs.readFileSync(evFile(dir), 'utf8');
    fs.writeFileSync(evFile(dir), good.slice(0, Math.floor(good.length / 2)));
    let s = await start(dir);
    check('cut-off file: server still starts', s.ok, true);
    check('cut-off file: no marker, so it retries later', await marker(dir), null);
    check('cut-off file: log says it will retry', /Could not process this-weekend\.json.*retry on next start/.test(s.log()), true);
    check('cut-off file: the other readable event is still cleaned', Boolean(item(readEv(dir, 'other-event'), 'restaurant-1', 'smash-burger').image), false);
    await stop(s);

    fs.writeFileSync(evFile(dir), good); // file restored
    s = await start(dir);
    check('after restore: next start clears the restored file', [Boolean(item(readEv(dir), 'restaurant-1', 'smash-burger').image), Boolean(item(readEv(dir), 'restaurant-2', 'burrito').image)], [false, false]);
    check('after restore: marker set', Boolean(await marker(dir)), true);
    await stop(s);
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // 3. Failed backup (a file where the backups folder should be)
  if (process.getuid && process.getuid() === 0) {
    console.log('SKIP  backup failure test (running as root)');
  } else {
    const dir = setup();
    fs.writeFileSync(path.join(dir, 'backups'), 'not a folder');
    let s = await start(dir);
    check('failed backup: server still starts', s.ok, true);
    check('failed backup: nothing changed', Boolean(item(readEv(dir), 'restaurant-1', 'smash-burger').image), true);
    check('failed backup: no marker', await marker(dir), null);
    await stop(s);
    fs.rmSync(path.join(dir, 'backups'));

    // Partial backup folder: event file unreadable while copying.
    fs.chmodSync(evFile(dir), 0o000);
    s = await start(dir);
    fs.chmodSync(evFile(dir), 0o644);
    check('unreadable event file during backup: nothing changed, no marker', [Boolean(item(readEv(dir), 'restaurant-1', 'smash-burger').image), await marker(dir)], [true, null]);
    check('failed backup leaves no partial backup folder', backups(dir), []);
    await stop(s);

    s = await start(dir);
    check('next start after the failure clears the photos', Boolean(item(readEv(dir), 'restaurant-1', 'smash-burger').image), false);
    await stop(s);
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // 4. Turned off
  {
    const dir = setup();
    const s = await start(dir, { CLEAR_ONLINE_PHOTOS: '0' });
    check('CLEAR_ONLINE_PHOTOS=0 skips it: photos kept, no marker, no backup', [Boolean(item(readEv(dir), 'restaurant-1', 'smash-burger').image), await marker(dir), backups(dir).length], [true, null, 0]);
    await stop(s);
    fs.rmSync(dir, { recursive: true, force: true });
  }

  console.log(`\nclear-online-photos tests: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
