#!/usr/bin/env node
/** Mocked-network tests for the menu stock-photo search (no live HTTP). */
const assert = require('assert');
const stock = require('../src/stockPhotos');

function jsonRes(obj, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => obj,
    headers: { get: () => 'application/json' },
  };
}
const JPEG = Buffer.from(
  '/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=',
  'base64'
);
function imgRes(buf) {
  return {
    ok: true,
    status: 200,
    headers: { get: (h) => (String(h).toLowerCase() === 'content-type' ? 'image/jpeg' : null) },
    arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength),
  };
}

const openverseHits = {
  results: [
    {
      id: 'nc',
      title: 'NC burger',
      url: 'https://api.openverse.org/static/img/nc.jpg',
      thumbnail: 'https://api.openverse.org/static/img/nc-t.jpg',
      creator: 'No Commercial',
      license: 'by-nc',
      license_version: '4.0',
      license_url: 'https://creativecommons.org/licenses/by-nc/4.0/',
      foreign_landing_url: 'https://openverse.org/image/nc',
    },
    ...Array.from({ length: 8 }, (_, i) => ({
      id: 'ov' + i,
      title: 'Cheeseburger ' + i,
      url: `https://api.openverse.org/static/img/${i}.jpg`,
      thumbnail: `https://api.openverse.org/static/img/${i}-t.jpg`,
      creator: 'Chef ' + i,
      license: 'by',
      license_version: '4.0',
      license_url: 'https://creativecommons.org/licenses/by/4.0/',
      foreign_landing_url: `https://openverse.org/image/${i}`,
    })),
  ],
};

let calls = [];
async function fake(url) {
  calls.push(String(url));
  const u = String(url);
  if (u.includes('api.openverse.org/v1/images')) return jsonRes(openverseHits);
  if (u.includes('commons.wikimedia.org')) {
    return jsonRes({
      query: {
        pages: {
          1: {
            title: 'File:Burger.jpg',
            imageinfo: [{
              url: 'https://upload.wikimedia.org/wikipedia/commons/b.jpg',
              thumburl: 'https://upload.wikimedia.org/wikipedia/commons/thumb/b.jpg',
              mime: 'image/jpeg',
              descriptionurl: 'https://commons.wikimedia.org/wiki/File:Burger.jpg',
              extmetadata: {
                LicenseShortName: { value: 'CC BY-SA 4.0' },
                Artist: { value: '<a>WikiChef</a>' },
                LicenseUrl: { value: 'https://creativecommons.org/licenses/by-sa/4.0/' },
              },
            }],
          },
        },
      },
    });
  }
  if (u.includes('api.unsplash.com')) {
    return jsonRes({
      results: [{
        alt_description: 'burger',
        urls: { small: 'https://images.unsplash.com/s.jpg', regular: 'https://images.unsplash.com/r.jpg' },
        user: { name: 'Ann' },
        links: { html: 'https://unsplash.com/photos/x' },
      }],
    });
  }
  if (u.includes('api.pexels.com')) {
    return jsonRes({
      photos: [{
        alt: 'burger',
        src: { medium: 'https://images.pexels.com/m.jpg', large: 'https://images.pexels.com/l.jpg' },
        photographer: 'Pat',
        url: 'https://www.pexels.com/photo/1',
      }],
    });
  }
  if (/\.jpg(\b|$)/.test(u) || u.includes('images.unsplash') || u.includes('upload.wikimedia') || u.includes('images.pexels')) {
    return imgRes(JPEG);
  }
  throw new Error('unexpected url ' + u);
}

(async () => {
  stock._resetAllowList();
  calls = [];
  const found = await stock.search('cheeseburger', { fetch: fake, unsplashKey: '', pexelsKey: '' });
  assert.strictEqual(found.query, 'cheeseburger food');
  assert.strictEqual(found.source, 'Openverse');
  assert.ok(found.results.length >= 1 && found.results.length <= 6);
  assert.ok(found.results.every((r) => r.credit && !/nc/i.test(r.credit.license)));
  assert.strictEqual(found.results[0].credit.required, true);
  assert.ok(calls.some((u) => u.includes('api.openverse.org')));
  assert.ok(!calls.some((u) => u.includes('unsplash') || u.includes('pexels')));

  const got = await stock.fetchImage(found.results[0].url, { fetch: fake });
  assert.ok(got.buffer.length > 0);
  assert.strictEqual(got.contentType, 'image/jpeg');
  assert.ok(got.credit && got.credit.photographer);

  let blocked = false;
  try {
    await stock.fetchImage('https://evil.example/secret.jpg', { fetch: fake });
  } catch (e) {
    blocked = e.status === 400;
  }
  assert.ok(blocked, 'unknown urls must be refused');

  stock._resetAllowList();
  calls = [];
  const fakeEmptyOv = async (url) => {
    if (String(url).includes('api.openverse.org/v1/images')) return jsonRes({ results: [] });
    return fake(url);
  };
  const fb = await stock.search('cheeseburger', { fetch: fakeEmptyOv, unsplashKey: '', pexelsKey: '' });
  assert.strictEqual(fb.source, 'Wikimedia Commons');
  assert.ok(fb.results.length >= 1);
  assert.match(fb.results[0].credit.photographer, /WikiChef/);

  stock._resetAllowList();
  calls = [];
  const withKey = await stock.search('cheeseburger', { fetch: fake, unsplashKey: 'test-key', pexelsKey: '' });
  assert.strictEqual(withKey.results[0].credit.source, 'Unsplash');
  assert.ok(calls.some((u) => u.includes('api.unsplash.com')));

  stock._resetAllowList();
  const px = await stock.search('fries', { fetch: fake, unsplashKey: '', pexelsKey: 'px' });
  assert.strictEqual(px.results[0].credit.source, 'Pexels');

  assert.strictEqual(stock.searchQuery('Smash Burger'), 'Smash Burger food');
  assert.strictEqual(stock.searchQuery('street food'), 'street food');
  assert.strictEqual(stock.licenseAllowsCommercial('CC BY-NC 4.0'), false);
  assert.strictEqual(stock.licenseAllowsCommercial('CC BY 4.0'), true);
  assert.strictEqual(stock.needsAttribution('CC0'), false);
  assert.strictEqual(stock.needsAttribution('CC BY 4.0'), true);

  // t182: a search that finds nothing leaves the item BLANK. No default / guessed photo anywhere in the client or server.
  const fs = require('fs'), path = require('path');
  const none = await stock.search('zzqq no such food', { fetch: async () => ({ ok: true, json: async () => ({ results: [], query: { search: [] } }) }), unsplashKey: '', pexelsKey: '' });
  assert.deepStrictEqual((none.results || []).length, 0, 'nothing found = no results, no default photo');
  const common = fs.readFileSync(path.join(__dirname, '../public/js/common.js'), 'utf8');
  assert.ok(!/STOCK_PHOTO\b|stockPhotoFor|burger\.jpg|lemonade\.jpg/.test(common), 'common.js has no stock-photo fallback table');
  assert.ok(/function photoOf\(obj\) \{\s*return obj && typeof obj\.image === 'string' \? obj\.image : '';/.test(common), 'photoOf returns only the item\'s own image');
  for (const f of ['src/stockPhotos.js', 'src/routes/stockPhotos.js', 'src/menuImport.js', 'src/events.js', 'src/demoSeed.js']) {
    assert.ok(!/img\/stock\//.test(fs.readFileSync(path.join(__dirname, '..', f), 'utf8')), f + ' never assigns a default image');
  }
  console.log('stock-photos-test: ok');
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
