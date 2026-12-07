#!/usr/bin/env node
/* portal-scope-check.js - every rule in public/css/portal.css must be scoped to body.portal
 * (so the driver and admin pages can never pick up the restaurant look). Prints "ok" or the bad selectors. */
const fs = require('fs'), path = require('path');
let css = fs.readFileSync(path.join(__dirname, '../public/css/portal.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
css = css.replace(/@font-face\s*\{[^}]*\}/g, '').replace(/@keyframes\s+[\w-]+\s*\{(?:[^{}]*\{[^}]*\})*\s*\}/g, '');
const bad = [];
for (const m of css.matchAll(/([^{}]+)\{[^{}]*\}/g)) {
  m[1].split(',').map((x) => x.trim()).filter(Boolean).forEach((sel) => { if (!/^(body\.portal|html:has\(body\.portal\))/.test(sel)) bad.push(sel); });
}
console.log(bad.length ? 'unscoped: ' + bad.join(' | ') : 'ok');
process.exit(bad.length ? 1 : 0);
