/**
 * Stock food photos for the restaurant menu editor.
 *
 *   GET /api/stock-photos?q=cheeseburger[&token=]
 *   GET /api/stock-photos/fetch?url=...[&token=]
 *
 * Restaurant QR token or admin sign-in required.
 */
const express = require('express');
const stock = require('../stockPhotos');

const router = express.Router();

router.get('/', async (req, res, next) => {
  try {
    const q = String(req.query.q || '').trim();
    if (!q) return res.status(400).json({ error: 'Type a menu item name first.' });
    const found = await stock.search(q);
    res.json({ query: found.query, results: found.results, source: found.source });
  } catch (e) {
    next(e);
  }
});

router.get('/fetch', async (req, res, next) => {
  try {
    const url = String(req.query.url || '').trim();
    const got = await stock.fetchImage(url);
    res.set('Content-Type', got.contentType || 'image/jpeg');
    res.set('Cache-Control', 'no-store');
    if (got.credit) res.set('X-Photo-Credit', encodeURIComponent(JSON.stringify(got.credit)));
    res.send(got.buffer);
  } catch (e) {
    if (e.status) return res.status(e.status).json({ error: e.message });
    next(e);
  }
});

module.exports = router;
