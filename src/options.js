/**
 * options.js - per-item option groups ("modifiers"), the way the big delivery apps do it.
 *
 * A menu item may have option_groups:
 *   [{ id, name, required, min, max, options: [{ id, name, price, available }] }]
 *   - required: the customer must pick at least `min` (>= 1) options; optional groups have min 0
 *   - max: how many options can be picked; max 1 = single choice (radio buttons), else checkboxes
 *   - price: the extra charge for that option in dollars (0 or more), added to the item price
 *
 * A cart line picks options with keys "groupId:optionId". The server re-checks every pick
 * (exists, not sold out, min/max per group) and recomputes the price - client totals are never trusted.
 */
const LIMITS = { groups: 10, options: 30, name: 60, price: 1000 };

const fail = (msg) => Object.assign(new Error(msg), { status: 400 });
const slug = (x) => String(x || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 30) || 'opt';
const clean = (s, n) => String(s == null ? '' : s).replace(/[\u0000-\u001f\u007f\u200b-\u200f\u2028\u2029\ufeff]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n);

function priceOf(v, parsePrice) {
  if (v === undefined || v === null || v === '') return 0;
  const n = parsePrice(v);
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : NaN;
}

/** Tidy option groups typed in an editor. Keeps ids stable, fills missing ones, clamps min/max. Bad prices stay NaN for validate(). */
function normaliseGroups(raw, parsePrice) {
  if (!Array.isArray(raw)) return [];
  const gUsed = new Set();
  return raw.slice(0, LIMITS.groups + 5).filter((g) => g && typeof g === 'object').map((g) => {
    let gid = typeof g.id === 'string' && g.id.trim() ? slug(g.id) : slug(g.name);
    while (gUsed.has(gid)) gid += '-2';
    gUsed.add(gid);
    const oUsed = new Set();
    const options = (Array.isArray(g.options) ? g.options : []).filter((o) => o && typeof o === 'object').map((o) => {
      let oid = typeof o.id === 'string' && o.id.trim() ? slug(o.id) : slug(o.name);
      while (oUsed.has(oid)) oid += '-2';
      oUsed.add(oid);
      return { id: oid, name: clean(o.name, LIMITS.name), price: priceOf(o.price, parsePrice), available: o.available !== false };
    });
    const required = g.required === true;
    let max = Math.round(Number(g.max));
    if (!Number.isFinite(max) || max < 1) max = 1;
    max = Math.min(max, Math.max(1, options.length));
    let min = required ? Math.max(1, Math.round(Number(g.min)) || 1) : 0;
    if (min > max) min = max;
    return { id: gid, name: clean(g.name, LIMITS.name), required, min, max, options };
  });
}

/** Plain-language problems for an item's groups (pushed onto errors). */
function validateGroups(groups, who, errors) {
  if (groups === undefined) return;
  if (!Array.isArray(groups)) { errors.push(`${who}: options must be a list.`); return; }
  if (groups.length > LIMITS.groups) errors.push(`${who} has more than ${LIMITS.groups} option groups.`);
  groups.forEach((g, i) => {
    const gw = g && g.name ? `${who}, "${g.name}"` : `${who}, option group ${i + 1}`;
    if (!g || !g.name) errors.push(`${gw} needs a title, like "Choose a size".`);
    if (!g || !Array.isArray(g.options) || !g.options.length) { errors.push(`${gw} needs at least one choice.`); return; }
    if (g.options.length > LIMITS.options) errors.push(`${gw} has more than ${LIMITS.options} choices.`);
    g.options.forEach((o, j) => {
      if (!o.name) errors.push(`${gw}: choice ${j + 1} needs a name.`);
      if (!(Number.isFinite(o.price) && o.price >= 0 && o.price <= LIMITS.price)) errors.push(`${gw}: "${o.name || 'choice ' + (j + 1)}" needs an extra price like 1.50 (or 0 for free).`);
    });
    if (!(Number.isInteger(g.max) && g.max >= 1 && g.max <= g.options.length)) errors.push(`${gw}: "choose up to" must be between 1 and ${g.options.length}.`);
    if (!(Number.isInteger(g.min) && g.min >= 0 && g.min <= g.max)) errors.push(`${gw}: the minimum can't be more than the maximum.`);
    if (g.required && g.min < 1) errors.push(`${gw} is required, so customers must pick at least 1.`);
  });
}

/** How a picked option reads on tickets, the cart and receipts, short like the big delivery apps: "Large", "Coke", "No onions", "+ Bacon". */
function labelFor(group, option) {
  if (group.max === 1) return option.name;
  if (/^(no|without|hold|light|easy|extra)\b/i.test(option.name)) return option.name;
  return `+ ${option.name}`;
}

/**
 * Check a cart line's picks against the item and price them.
 * @returns {{ options: Array<{group, name, price_cents, label}>, keys: string[], delta_cents: number }}
 */
function resolve(item, picks) {
  const groups = Array.isArray(item.option_groups) ? item.option_groups : [];
  // A required group whose choices are all sold out: nobody can satisfy it, so the item is unavailable.
  if (groups.some((g) => (g.min || 0) > 0 && g.options.filter((o) => o.available !== false).length < g.min)) throw fail(`"${item.name}" is unavailable right now.`);
  const list = picks === undefined || picks === null ? [] : picks;
  if (!Array.isArray(list)) throw fail(`Options for "${item.name}" must be a list.`);
  if (list.length > 200) throw fail(`Too many options for "${item.name}".`);
  const chosen = new Map(groups.map((g) => [g.id, new Set()]));
  for (const k of list) {
    const [gid, oid] = String(k).split(':');
    const g = groups.find((x) => x.id === gid);
    const o = g && g.options.find((x) => x.id === oid);
    if (!g || !o) throw fail(`"${item.name}" has no option "${String(k).slice(0, 60)}". Refresh the menu and try again.`);
    if (o.available === false) throw fail(`"${o.name}" for ${item.name} is sold out.`);
    chosen.get(gid).add(oid); // duplicates count once (and are charged once)
  }
  const options = [], keys = [];
  let delta = 0;
  for (const g of groups) {
    const set = chosen.get(g.id);
    if (set.size < g.min) throw fail(g.min === 1 ? `Pick ${g.max === 1 ? 'one' : 'at least one'} for "${g.name}" (${item.name}).` : `Pick at least ${g.min} for "${g.name}" (${item.name}).`);
    if (set.size > g.max) throw fail(`"${g.name}" for ${item.name}: choose up to ${g.max}.`);
    for (const o of g.options) {
      if (!set.has(o.id)) continue;
      const cents = Math.round(o.price * 100);
      delta += cents;
      keys.push(`${g.id}:${o.id}`);
      options.push({ group: g.name, name: o.name, price_cents: cents, label: labelFor(g, o) });
    }
  }
  return { options, keys, delta_cents: delta };
}

module.exports = { LIMITS, normaliseGroups, validateGroups, labelFor, resolve };
