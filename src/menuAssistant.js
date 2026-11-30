/**
 * menuAssistant.js - Turns a restaurant's free-typed menu into structured items.
 *
 *   "burger 12, fries 5, add cheese +1"
 *     -> [{name:"Burger", price:12, category:"Mains"}, {name:"Fries", price:5, ...},
 *         {name:"Add cheese", price:1, category:"Extras"}]
 *
 * With OPENAI_API_KEY set, an AI model reads the text (it copes with messy
 * input, writes short descriptions and picks categories). Without a key - or
 * if the AI call fails - a deterministic parser handles "name price" lines.
 * Either way the result is only a PROPOSAL: the restaurant edits/confirms it
 * on setup.html before anything is saved.
 *
 * ASSUMPTION: add-ons ("add cheese +1") become separate items in an "Extras"
 * category; there are no per-item modifiers yet.
 */
const config = require('./config');

const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);

/** Deterministic parser. Returns { items, unparsed }. */
function parseMenuText(text) {
  const items = [];
  const unparsed = [];
  let category = '';
  const lines = String(text || '').split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    // "Drinks:" on its own line = category header for the lines below.
    const header = line.match(/^([A-Za-z][\w &'/-]{0,40}):$/);
    if (header) { category = cap(header[1].trim()); continue; }
    for (const seg of line.split(/[,;]|\s+\|\s+/)) {
      const s = seg.trim().replace(/^[-*\u2022]\s*/, '');
      if (!s) continue;
      // "Burger 12", "Burger - $12", "add cheese +1"  ->  [_, name, plus, price]
      let m = s.match(/^(.*?)[\s:=\u2013\u2014-]*(\+)?\s*\$?\s*(\d{1,4}(?:\.\d{1,2})?)\s*(?:\$|usd|dollars?)?$/i);
      // "$12 Burger" (price first)
      if (!m) {
        const pf = s.match(/^\$\s*(\d{1,4}(?:\.\d{1,2})?)\s+(.+)$/);
        if (pf) m = [s, pf[2], '', pf[1]];
      }
      if (!m || !String(m[1] || '').trim()) { unparsed.push(s); continue; }
      let name = String(m[1]).trim().replace(/[\s:=-]+$/, '');
      let description = '';
      const paren = name.match(/^(.*?)\s*\((.+)\)\s*$/);
      if (paren) { name = paren[1].trim(); description = paren[2].trim(); }
      const isExtra = Boolean(m[2]) || /^(add|extra)\b/i.test(name);
      items.push({
        name: cap(name).slice(0, 80),
        description: description.slice(0, 200),
        price: Math.round(Number(m[3]) * 100) / 100,
        category: isExtra ? 'Extras' : category || 'Menu',
      });
    }
  }
  return { items, unparsed };
}

/** Keep only well-formed items from the AI's answer. */
function cleanItems(list) {
  if (!Array.isArray(list)) return [];
  return list
    .filter((i) => i && typeof i.name === 'string' && i.name.trim() && Number.isFinite(Number(i.price)) && Number(i.price) >= 0 && Number(i.price) <= 10000)
    .slice(0, 100)
    .map((i) => ({
      name: i.name.trim().slice(0, 80),
      description: String(i.description || '').trim().slice(0, 200),
      price: Math.round(Number(i.price) * 100) / 100,
      category: String(i.category || 'Menu').trim().slice(0, 40) || 'Menu',
    }));
}

/**
 * Propose menu items from text.
 * @returns {Promise<{items, unparsed, source:'ai'|'parser', message}>}
 */
async function proposeItems(text) {
  const input = String(text || '').slice(0, 4000);
  if (config.openaiApiKey) {
    try {
      const res = await fetch('https://api.openai.com/v1/chat/completions', {
        method: 'POST',
        headers: { Authorization: `Bearer ${config.openaiApiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: config.openaiModel,
          temperature: 0.2,
          response_format: { type: 'json_object' },
          messages: [
            { role: 'system', content: 'You help a festival food vendor turn a typed or pasted menu into structured items. Prices are US dollars. Add-ons like "add cheese +1" become their own items in category "Extras". Never invent items or prices that are not in the text. Reply with JSON {"items":[{"name","description","price","category"}],"unparsed":[text you could not use],"message":"one friendly sentence"}. Keep descriptions short (max 12 words) and only if the text implies one.' },
            { role: 'user', content: input },
          ],
        }),
        signal: AbortSignal.timeout(20000),
      });
      if (res.ok) {
        const data = await res.json();
        const out = JSON.parse(data.choices[0].message.content);
        const items = cleanItems(out.items);
        if (items.length) {
          return { items, unparsed: Array.isArray(out.unparsed) ? out.unparsed.slice(0, 20).map(String) : [], source: 'ai', message: String(out.message || '').slice(0, 200) };
        }
      }
    } catch {
      /* fall through to the parser */
    }
  }
  const { items, unparsed } = parseMenuText(input);
  return {
    items,
    unparsed,
    source: 'parser',
    message: items.length
      ? `Found ${items.length} item${items.length === 1 ? '' : 's'}. Check them below, then save.`
      : 'I could not find any "name price" pairs. Try one item per line, like "Burger 12".',
  };
}

module.exports = { parseMenuText, proposeItems };
