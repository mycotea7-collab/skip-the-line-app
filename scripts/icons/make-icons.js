// make-icons.js - renders the SKIP THE LINE app icons (look A: charcoal, white Kaushan Script
// wordmark, red #E3262F swoosh, faint sacred geometry) from icon-source.svg into public/img/.
// Usage: node scripts/icons/make-icons.js
const fs = require('fs');
const path = require('path');
const { chromium } = require('/workspace/review/node_modules/playwright');
const ROOT = path.resolve(__dirname, '../..');
const font = fs.readFileSync(path.join(ROOT, 'public/fonts/KaushanScript-Regular.ttf')).toString('base64');
const geo = fs.readFileSync(path.join(ROOT, 'public/img/sacred-geometry.svg'), 'utf8');
const geoInner = geo.replace(/^[\s\S]*?<svg[^>]*>/, '').replace(/<\/svg>\s*$/, '');

// scale = how big the artwork is relative to the 512 canvas (maskable keeps it in the 80% safe circle)
function svg(scale) {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="512" height="512" viewBox="0 0 512 512">
  <defs>
    <style>@font-face{font-family:"Kaushan Script";src:url(data:font/ttf;base64,${font}) format("truetype");}</style>
    <radialGradient id="bg" cx="50%" cy="38%" r="75%">
      <stop offset="0" stop-color="#1F1F1F"/><stop offset="0.55" stop-color="#1A1A1A"/><stop offset="1" stop-color="#121212"/>
    </radialGradient>
    <radialGradient id="glow" cx="50%" cy="50%" r="50%">
      <stop offset="0" stop-color="#E3262F" stop-opacity="0.22"/><stop offset="1" stop-color="#E3262F" stop-opacity="0"/>
    </radialGradient>
  </defs>
  <rect width="512" height="512" fill="url(#bg)"/>
  <g transform="translate(256 256) scale(${(scale * 1.15).toFixed(3)}) translate(-300 -300)" stroke="#E3262F" opacity="0.10">${geoInner}</g>
  <ellipse cx="256" cy="270" rx="210" ry="170" fill="url(#glow)"/>
  <g transform="translate(256 256) scale(${scale}) translate(-256 -256)">
    <text x="256" y="222" text-anchor="middle" font-family="Kaushan Script" font-size="118" fill="#FFFFFF">Skip the</text>
    <text x="256" y="352" text-anchor="middle" font-family="Kaushan Script" font-size="168" fill="#FFFFFF">Line</text>
    <path d="M118 392 C 200 414, 320 414, 398 384" fill="none" stroke="#E3262F" stroke-width="16" stroke-linecap="round"/>
  </g>
</svg>`;
}

(async () => {
  const src = svg(1);
  fs.writeFileSync(path.join(__dirname, 'icon-source.svg'), src);
  fs.writeFileSync(path.join(__dirname, 'icon-maskable-source.svg'), svg(0.78));
  const br = await chromium.launch({ executablePath: '/usr/bin/google-chrome', args: ['--no-sandbox'] });
  const render = async (source, size, out) => {
    const p = await br.newPage({ viewport: { width: size, height: size }, deviceScaleFactor: 1 });
    await p.setContent(`<html><body style="margin:0;background:transparent"><div style="width:${size}px;height:${size}px">${source.replace('width="512" height="512"', `width="${size}" height="${size}"`)}</div></body></html>`);
    await p.evaluate(() => document.fonts.ready);
    await p.screenshot({ path: path.join(ROOT, 'public/img', out), clip: { x: 0, y: 0, width: size, height: size } });
    await p.close();
  };
  await render(src, 512, 'icon-512.png');
  await render(src, 192, 'icon-192.png');
  await render(src, 180, 'icon-180.png');
  await render(svg(0.78), 512, 'icon-maskable-512.png');
  await render(svg(0.78), 192, 'icon-maskable-192.png');
  await br.close();
  console.log('icons written');
})();
