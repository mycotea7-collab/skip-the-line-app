/**
 * clearOnlinePhotos.js - ONE-TIME cleanup (t184): remove the online stock photos
 * (Openverse) from menu items so items without their own photo show blank.
 *
 * Michael, Dec 8: "Yes, clear the online photos so they show blank."
 *
 * - Runs once at server start, before the demo seed. A marker row in settings
 *   (cleared_online_photos_t184) stops it running again, so a stock photo the
 *   owner picks on purpose later is kept.
 * - Backs up first: app.db (VACUUM INTO, safe with WAL) and every event file,
 *   into <data dir>/backups/before-clear-online-photos-<timestamp>/.
 *   If a backup fails, nothing is changed, the partial backup folder is removed,
 *   and it tries again on the next start.
 * - Items whose image_credit.source is "Openverse" lose their photo and credit.
 *   An Openverse credit left on an item with no photo is removed too.
 *   Uploaded photos and restaurant logos are not touched. Names, prices,
 *   categories, sold-out flags and options are not touched.
 * - If any event file can't be read or parsed, or a changed file can't be
 *   written, the readable files are still cleaned but the marker is NOT set,
 *   so the next start tries the failed file again.
 * - Turn it off with CLEAR_ONLINE_PHOTOS=0.
 */
const fs = require('fs');
const path = require('path');
const config = require('./config');

const MARKER = 'cleared_online_photos_t184';

const isOpenverseCredit = (item) => Boolean(item && item.image_credit && /^openverse$/i.test(String(item.image_credit.source || '').trim()));
const isOnlinePhoto = (item) => Boolean(item && item.image && isOpenverseCredit(item));
/** An Openverse photo, or an Openverse credit with no photo behind it. */
const needsClearing = (item) => isOnlinePhoto(item) || Boolean(item && !item.image && isOpenverseCredit(item));

function enabled() {
  return !/^(0|false|off|no)$/i.test(String(process.env.CLEAR_ONLINE_PHOTOS ?? '1').trim());
}

function run() {
  if (!enabled()) return { skipped: 'disabled' };
  const { db } = require('./db');
  if (db.prepare('SELECT value FROM settings WHERE key = ?').get(MARKER)) return { skipped: 'already done' };

  const dbPath = path.resolve(config.dbPath);
  const eventsDir = path.resolve(config.eventsDir);
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backupDir = path.join(path.dirname(dbPath), 'backups', `before-clear-online-photos-${stamp}`);
  try {
    fs.mkdirSync(path.join(backupDir, 'events'), { recursive: true });
    db.prepare('VACUUM INTO ?').run(path.join(backupDir, 'app.db')); // consistent copy, safe with WAL
    for (const f of fs.readdirSync(eventsDir)) {
      if (f.endsWith('.json')) fs.copyFileSync(path.join(eventsDir, f), path.join(backupDir, 'events', f));
    }
  } catch (e) {
    try { fs.rmSync(backupDir, { recursive: true, force: true }); } catch { /* best effort */ }
    console.error('[clear online photos] backup failed, nothing changed, will retry on next start:', e.message);
    return { error: 'backup failed' };
  }

  const cleared = [];
  const failed = [];
  for (const f of fs.readdirSync(eventsDir)) {
    if (!f.endsWith('.json') || f.startsWith('_')) continue;
    const file = path.join(eventsDir, f);
    let ev;
    try {
      ev = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (!ev || typeof ev !== 'object') throw new Error('not an event object');
    } catch (e) {
      failed.push(`${f} (${e.message})`);
      continue;
    }
    let changed = false;
    for (const r of Array.isArray(ev.restaurants) ? ev.restaurants : []) {
      for (const m of r && Array.isArray(r.menu) ? r.menu : []) {
        if (!needsClearing(m)) continue;
        cleared.push(`${r.name || r.id}: ${m.name}${m.image ? '' : ' (credit only)'}`);
        delete m.image;
        delete m.image_credit;
        changed = true;
      }
    }
    if (changed) {
      const tmp = `${file}.tmp-clear`;
      try {
        fs.writeFileSync(tmp, JSON.stringify(ev, null, 2));
        fs.renameSync(tmp, file);
      } catch (e) {
        try { fs.rmSync(tmp, { force: true }); } catch { /* best effort */ }
        failed.push(`${f} (write failed: ${e.message})`);
      }
    }
  }
  const summary = `cleared ${cleared.length} online photo${cleared.length === 1 ? '' : 's'}${cleared.length ? ` (${cleared.join('; ')})` : ''}; backup in ${backupDir}`;
  if (failed.length) {
    console.error(`[clear online photos] ${summary}. Could not process ${failed.join(', ')}; not marking done, will retry on next start.`);
    return { cleared, backupDir, failed, done: false };
  }
  db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').run(MARKER, JSON.stringify({ at: new Date().toISOString(), backup: backupDir, cleared }));
  console.log(`[clear online photos] ${summary}`);
  return { cleared, backupDir, failed, done: true };
}

module.exports = { run, isOnlinePhoto, needsClearing, MARKER };
