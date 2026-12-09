/* options-editor.js - "Options" editor for one menu item, shared by the restaurant portal and admin (t183).
 *
 *   OptionsEditor.open({ itemName, groups, onSave(groups) })
 *     groups  the item's option_groups: [{ id, name, required, min, max, options: [{ id, name, price, available }] }]
 *     onSave  gets the cleaned groups when the owner taps Save (an empty list = no options).
 *
 * Built for non-technical owners: quick templates (Add-ons, Remove ingredients, Size, Flavor),
 * Required / Optional, "Customer picks one" or "Customer picks several (up to N)", a price per choice
 * (blank or 0 = free), sold-out per choice, move up / down and delete. The server checks everything again.
 * Look A: charcoal, red, white, Inter. Styles in /css/options-editor.css (all prefixed .oe-).
 */
(function () {
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const toPrice = (v) => (String(v == null ? '' : v).trim() === '' ? 0 : (typeof window.parsePrice === 'function' ? window.parsePrice(v) : Number(v)));
  const fmt = (p) => (Number(p) > 0 ? Number(p).toFixed(2) : '');
  const TEMPLATES = {
    addons: () => ({ name: 'Add-ons', required: false, many: true, upTo: 0, options: [{ name: 'Extra cheese', price: '1.00' }, { name: 'Bacon', price: '1.50' }, { name: 'Avocado', price: '1.50' }] }),
    remove: () => ({ name: 'Remove ingredients', required: false, many: true, upTo: 0, options: [{ name: 'No onions', price: '' }, { name: 'No pickles', price: '' }, { name: 'No tomato', price: '' }, { name: 'No lettuce', price: '' }] }),
    size: () => ({ name: 'Size', required: true, many: false, upTo: 0, options: [{ name: 'Small', price: '' }, { name: 'Medium', price: '1.00' }, { name: 'Large', price: '2.00' }] }),
    flavor: () => ({ name: 'Choose a flavor', required: true, many: false, upTo: 0, options: [{ name: 'Coke', price: '' }, { name: 'Sprite', price: '' }, { name: 'Dr Pepper', price: '' }] }),
    blank: () => ({ name: '', required: false, many: true, upTo: 0, options: [{ name: '', price: '' }] }),
  };

  /** Server groups -> editable drafts. */
  function toDraft(groups) {
    return (Array.isArray(groups) ? groups : []).map((g) => ({
      id: g.id, name: g.name || '', required: g.required === true, many: !(g.max === 1),
      upTo: g.max > 1 && g.max < (g.options || []).length ? g.max : 0, // 0 = any number
      options: (g.options || []).map((o) => ({ id: o.id, name: o.name || '', price: fmt(o.price), available: o.available !== false })),
    }));
  }
  /** Drafts -> groups for the server, plus problems in plain words. */
  function fromDraft(draft) {
    const problems = [];
    const groups = draft.map((g, gi) => {
      const title = g.name.trim();
      const opts = g.options.filter((o) => o.name.trim() || String(o.price).trim());
      if (!title) problems.push({ gi, msg: `Group ${gi + 1} needs a title, like "Choose a size".` });
      if (!opts.length) problems.push({ gi, msg: `"${title || 'Group ' + (gi + 1)}" needs at least one choice.` });
      const options = opts.map((o) => {
        const price = toPrice(o.price);
        if (!o.name.trim()) problems.push({ gi, msg: `"${title || 'Group ' + (gi + 1)}": every choice needs a name.` });
        if (!(price >= 0 && price <= 1000)) problems.push({ gi, msg: `"${o.name.trim() || 'A choice'}": type an extra price like 1.50, or leave it blank for free.` });
        return { ...(o.id ? { id: o.id } : {}), name: o.name.trim(), price: price >= 0 ? Math.round(price * 100) / 100 : 0, available: o.available !== false };
      });
      const max = !g.many ? 1 : g.upTo > 0 ? Math.min(g.upTo, options.length || 1) : Math.max(1, options.length);
      return { ...(g.id ? { id: g.id } : {}), name: title, required: g.required, min: g.required ? 1 : 0, max, options };
    });
    return { groups, problems };
  }

  function open({ itemName, groups, onSave }) {
    let draft = toDraft(groups);
    const root = document.createElement('div');
    root.className = 'oe-sheet';
    root.setAttribute('role', 'dialog');
    root.setAttribute('aria-modal', 'true');
    root.setAttribute('aria-label', `Options for ${itemName || 'item'}`);
    document.body.appendChild(root);
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';

    const close = () => { root.remove(); document.body.style.overflow = prevOverflow; };
    const groupHtml = (g, gi) => {
      const n = g.options.length;
      const upToN = g.upTo > 0 && g.upTo < n ? g.upTo : 0; // a limit that covers every choice left is the same as "any"
      const upTo = g.many ? `<label class="oe-upto">Up to <select data-upto="${gi}" aria-label="How many can they pick">
          <option value="0" ${!upToN ? 'selected' : ''}>any</option>${Array.from({ length: Math.max(0, n - 1) }, (_, k) => k + 1).filter((k) => k >= 2).map((k) => `<option value="${k}" ${upToN === k ? 'selected' : ''}>${k}</option>`).join('')}</select></label>` : '';
      return `<section class="oe-group" data-gi="${gi}">
        <div class="oe-ghead">
          <input class="oe-title" data-gname="${gi}" value="${esc(g.name)}" placeholder="Title, e.g. Choose a size" maxlength="60" aria-label="Group title" />
          <div class="oe-move"><button type="button" data-gup="${gi}" aria-label="Move group up" ${gi ? '' : 'disabled'}>↑</button><button type="button" data-gdown="${gi}" aria-label="Move group down" ${gi < draft.length - 1 ? '' : 'disabled'}>↓</button><button type="button" class="oe-del" data-gdel="${gi}" aria-label="Delete group">✕</button></div>
        </div>
        <div class="oe-seg" role="group" aria-label="Required or optional">
          <button type="button" data-req="${gi}:1" class="${g.required ? 'on' : ''}" aria-pressed="${g.required}">Required</button>
          <button type="button" data-req="${gi}:0" class="${g.required ? '' : 'on'}" aria-pressed="${!g.required}">Optional</button>
        </div>
        <div class="oe-seg" role="group" aria-label="How many can they pick">
          <button type="button" data-many="${gi}:0" class="${g.many ? '' : 'on'}" aria-pressed="${!g.many}">Pick one</button>
          <button type="button" data-many="${gi}:1" class="${g.many ? 'on' : ''}" aria-pressed="${g.many}">Pick several</button>
        </div>
        ${upTo}
        <div class="oe-hint">${g.required ? 'Customers must choose' : 'Customers can skip this'}${g.many ? (upToN ? ` · up to ${upToN}` : ' · as many as they like') : ' · one choice'}</div>
        <div class="oe-opts">${g.options.map((o, oi) => `<div class="oe-opt ${o.available === false ? 'off' : ''}">
          <input class="oe-oname" data-oname="${gi}:${oi}" value="${esc(o.name)}" placeholder="Choice, e.g. Bacon" maxlength="60" aria-label="Choice name" />
          <label class="oe-price"><span>+$</span><input data-oprice="${gi}:${oi}" value="${esc(o.price)}" placeholder="0.00" inputmode="decimal" aria-label="Extra price (blank = free)" /></label>
          <button type="button" class="oe-stock ${o.available === false ? 'out' : ''}" data-ostock="${gi}:${oi}" aria-pressed="${o.available === false}">${o.available === false ? 'Sold out' : 'In stock'}</button>
          <div class="oe-move"><button type="button" data-oup="${gi}:${oi}" aria-label="Move choice up" ${oi ? '' : 'disabled'}>↑</button><button type="button" data-odown="${gi}:${oi}" aria-label="Move choice down" ${oi < n - 1 ? '' : 'disabled'}>↓</button><button type="button" class="oe-del" data-odel="${gi}:${oi}" aria-label="Delete choice">✕</button></div>
        </div>`).join('')}</div>
        <button type="button" class="oe-addopt" data-oadd="${gi}">+ Add choice</button>
      </section>`;
    };
    function render(msg) {
      const y = root.scrollTop;
      root.innerHTML = `<div class="oe-head"><button type="button" class="oe-x" data-oe-close aria-label="Close">✕</button><h2>Options · ${esc(itemName || 'Item')}</h2></div>
        <div class="oe-body">
          <p class="oe-lead">Let customers choose a size, add extras, or leave things off. Prices are added to the item.</p>
          <div class="oe-quick"><div class="oe-label">Quick add</div>
            <button type="button" data-tpl="addons">+ Add-ons <small>optional · choose any</small></button>
            <button type="button" data-tpl="remove">+ Remove ingredients <small>free · choose any</small></button>
            <button type="button" data-tpl="size">+ Size <small>required · pick 1</small></button>
            <button type="button" data-tpl="flavor">+ Choose a flavor <small>required · pick 1</small></button>
            <button type="button" data-tpl="blank">+ Blank group</button>
          </div>
          ${draft.length ? draft.map(groupHtml).join('') : '<p class="oe-empty">No options yet. This item is added to the cart as is.</p>'}
          <div class="oe-msg" role="alert">${msg ? esc(msg) : ''}</div>
        </div>
        <div class="oe-foot"><button type="button" class="oe-btn oe-secondary" data-oe-close>Cancel</button><button type="button" class="oe-btn" data-oe-save>Save options</button></div>`;
      root.scrollTop = y;
    }
    const pair = (v) => v.split(':').map(Number);
    const swap = (arr, i, j) => { if (j < 0 || j >= arr.length) return; [arr[i], arr[j]] = [arr[j], arr[i]]; };
    root.addEventListener('input', (e) => {
      const t = e.target;
      if (t.dataset.gname !== undefined) draft[+t.dataset.gname].name = t.value;
      if (t.dataset.oname !== undefined) { const [g, o] = pair(t.dataset.oname); draft[g].options[o].name = t.value; }
      if (t.dataset.oprice !== undefined) { const [g, o] = pair(t.dataset.oprice); draft[g].options[o].price = t.value; }
    });
    root.addEventListener('change', (e) => {
      const t = e.target;
      if (t.dataset.upto !== undefined) { draft[+t.dataset.upto].upTo = Number(t.value) || 0; render(); }
    });
    root.addEventListener('click', (e) => {
      const b = e.target.closest('button');
      if (!b) return;
      const d = b.dataset;
      if (d.oeClose !== undefined) {
        if (JSON.stringify(fromDraft(draft).groups) !== JSON.stringify(fromDraft(toDraft(groups)).groups) && !confirm('Close without saving your option changes?')) return;
        return close();
      }
      if (d.tpl) {
        draft.push(TEMPLATES[d.tpl]());
        render();
        const last = root.querySelector(`.oe-group[data-gi="${draft.length - 1}"]`);
        if (last) last.scrollIntoView({ block: 'center' });
        return;
      }
      if (d.gup) swap(draft, +d.gup, +d.gup - 1);
      if (d.gdown) swap(draft, +d.gdown, +d.gdown + 1);
      if (d.gdel && confirm(`Delete "${draft[+d.gdel].name || 'this group'}" and its choices?`)) draft.splice(+d.gdel, 1);
      if (d.req) { const [g, v] = pair(d.req); draft[g].required = v === 1; }
      if (d.many) { const [g, v] = pair(d.many); draft[g].many = v === 1; if (!draft[g].many) draft[g].upTo = 0; }
      if (d.oadd) { draft[+d.oadd].options.push({ name: '', price: '', available: true }); render(); const inp = root.querySelector(`[data-oname="${d.oadd}:${draft[+d.oadd].options.length - 1}"]`); if (inp) inp.focus(); return; }
      if (d.oup) { const [g, o] = pair(d.oup); swap(draft[g].options, o, o - 1); }
      if (d.odown) { const [g, o] = pair(d.odown); swap(draft[g].options, o, o + 1); }
      if (d.odel) { const [g, o] = pair(d.odel); draft[g].options.splice(o, 1); }
      if (d.ostock) { const [g, o] = pair(d.ostock); const op = draft[g].options[o]; op.available = op.available === false; }
      if (d.oeSave !== undefined) {
        const { groups: out, problems } = fromDraft(draft);
        if (problems.length) {
          render(problems[0].msg);
          const sec = root.querySelector(`.oe-group[data-gi="${problems[0].gi}"]`);
          if (sec) { sec.classList.add('oe-bad'); sec.scrollIntoView({ behavior: 'smooth', block: 'center' }); }
          return;
        }
        close();
        onSave(out);
        return;
      }
      render();
    });
    render();
    const first = root.querySelector('.oe-quick button');
    if (first) first.focus({ preventScroll: true });
  }

  window.OptionsEditor = { open, toDraft, fromDraft, TEMPLATES };
})();
