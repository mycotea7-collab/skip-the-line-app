/* menu-import.js - "Import menu from photo" sheet, shared by the restaurant portal and admin.
 *
 *   MenuImport.open({ url, headers, existing: ['Burger', ...], onSave(items) })
 *     url      /api/restaurant/<id>/menu-import
 *     headers  e.g. { 'X-Restaurant-Token': token } (admin uses its cookie, so {})
 *     onSave   gets [{ name, price (dollars), description, category }] AFTER the person reviewed them.
 *
 * Steps: 1) pick photos / take a photo / choose a PDF  2) the server reads them with AI
 *        3) review + edit every row  4) Save. Nothing is saved before step 4.
 * Look A: charcoal, red, white, Inter. Styles live in /css/menu-import.css (all prefixed .mi-).
 */
(function () {
  const MAX_FILES = 5;
  const MAX_EDGE = 1600; // px - big enough to read small menu print, small enough to upload fast on LTE
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  function readAsDataURL(file) {
    return new Promise((resolve, reject) => {
      const r = new FileReader();
      r.onload = () => resolve(r.result);
      r.onerror = () => reject(new Error('Could not read that file.'));
      r.readAsDataURL(file);
    });
  }

  /** Shrink a photo to a JPEG no bigger than MAX_EDGE px. PDFs pass through untouched. */
  async function prepare(file) {
    const isPdf = file.type === 'application/pdf' || /\.pdf$/i.test(file.name);
    if (isPdf) {
      if (file.size > 8 * 1024 * 1024) throw new Error('That PDF is over 8 MB. Try a smaller one, or take photos instead.');
      return { name: file.name || 'menu.pdf', data: await readAsDataURL(file), preview: '', pdf: true };
    }
    // HEIC: Safari can open it (canvas path below); other browsers can't and get a friendly message.
    const url = URL.createObjectURL(file);
    try {
      const img = await new Promise((resolve, reject) => {
        const i = new Image();
        i.onload = () => resolve(i);
        i.onerror = () => reject(new Error(/hei[cf]/i.test(file.type + file.name) ? 'This phone photo format (HEIC) can’t be opened here. Use the camera button, or save it as a JPG.' : 'That file isn’t a photo I can open. Use a JPG, PNG or PDF.'));
        i.src = url;
      });
      const scale = Math.min(1, MAX_EDGE / Math.max(img.naturalWidth, img.naturalHeight));
      const w = Math.max(1, Math.round(img.naturalWidth * scale)), h = Math.max(1, Math.round(img.naturalHeight * scale));
      const c = document.createElement('canvas');
      c.width = w; c.height = h;
      const ctx = c.getContext('2d');
      ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, w, h);
      ctx.drawImage(img, 0, 0, w, h);
      const data = c.toDataURL('image/jpeg', 0.85);
      return { name: (file.name || 'menu').replace(/\.[^.]+$/, '') + '.jpg', data, preview: data };
    } finally { URL.revokeObjectURL(url); }
  }

  function open(opt) {
    const headers = opt.headers || {};
    const existing = new Set((opt.existing || []).map((n) => String(n).trim().toLowerCase()));
    let files = []; // [{ name, data, preview, pdf }]
    let rows = []; // [{ name, price (string), description, category }]
    let step = 'upload', busy = false, info = '', error = '', status = null, notice = '';

    const prevFocus = document.activeElement;
    const root = document.createElement('div');
    root.className = 'mi-sheet';
    root.setAttribute('role', 'dialog');
    root.setAttribute('aria-modal', 'true');
    root.setAttribute('aria-label', 'Import menu from photo');
    document.body.appendChild(root);
    document.body.classList.add('mi-open');

    function close() {
      root.remove();
      document.body.classList.remove('mi-open');
      if (prevFocus && prevFocus.focus) prevFocus.focus();
    }

    async function loadStatus() {
      try {
        const r = await fetch(opt.url, { headers });
        status = r.ok ? await r.json() : { enabled: false, error: (await r.json().catch(() => ({}))).error };
      } catch { status = { enabled: false, offline: true }; }
      render();
    }

    function head(title) {
      return `<header class="mi-head"><button type="button" class="mi-x" data-mi="close" aria-label="Close">✕</button><h2>${esc(title)}</h2></header>`;
    }

    function render() {
      if (status === null) { root.innerHTML = head('Import menu from photo') + '<div class="mi-body"><p class="mi-muted">Loading…</p></div>'; return; }
      if (!status.enabled) {
        root.innerHTML = head('Import menu from photo') + `<div class="mi-body">
          <div class="mi-card mi-center" id="mi-nokey">
            <div class="mi-icon" aria-hidden="true">✨</div>
            <h3>AI menu import isn’t set up yet</h3>
            <p class="mi-muted">${status.offline ? 'You look offline. Check your connection and try again.' : 'Once the owner turns it on, you’ll be able to snap a photo of your menu and we’ll type it in for you.'}</p>
            <p class="mi-muted">For now you can add items by hand with “+ Add”.</p>
          </div>
          <button type="button" class="mi-btn mi-secondary" data-mi="close">Close</button></div>`;
        return;
      }
      if (step === 'upload') return renderUpload();
      return renderReview();
    }

    function renderUpload() {
      const thumbs = files.map((f, i) => `<li class="mi-thumb">${f.pdf ? '<span class="mi-pdf">PDF</span>' : `<img src="${esc(f.preview)}" alt="Menu photo ${i + 1}">`}<span class="mi-fname">${esc(f.name)}</span><button type="button" class="mi-rm" data-mi="rmfile" data-i="${i}" aria-label="Remove ${esc(f.name)}">✕</button></li>`).join('');
      root.innerHTML = head('Import menu from photo') + `<div class="mi-body">
        <p class="mi-lead">Snap or upload your menu. We’ll read it and fill in the items — you check everything before it’s saved.</p>
        <div class="mi-pick">
          <button type="button" class="mi-btn" data-mi="camera"${files.length >= MAX_FILES || busy ? ' disabled' : ''}><span aria-hidden="true">📷</span> Take a photo</button>
          <button type="button" class="mi-btn mi-secondary" data-mi="choose"${files.length >= MAX_FILES || busy ? ' disabled' : ''}><span aria-hidden="true">🖼️</span> Choose photos or PDF</button>
        </div>
        <input type="file" id="mi-cam" accept="image/*" capture="environment" hidden>
        <input type="file" id="mi-files" accept="image/jpeg,image/png,image/webp,application/pdf,image/*" multiple hidden>
        ${files.length ? `<ul class="mi-thumbs">${thumbs}</ul><p class="mi-muted mi-count">${files.length} of ${MAX_FILES} added</p>` : `<ul class="mi-tips"><li>Lay the menu flat, with good light</li><li>Get every item and price in the shot</li><li>Several pages? Add up to ${MAX_FILES} photos</li></ul>`}
        <p class="mi-msg ${error ? 'mi-err' : ''}" role="status" aria-live="polite">${esc(error || notice)}</p>
        <div class="mi-foot"><button type="button" class="mi-btn mi-big" data-mi="read"${!files.length || busy ? ' disabled' : ''}>${busy ? '<span class="mi-spin" aria-hidden="true"></span> Reading your menu…' : 'Read my menu'}</button>
        ${busy ? '<p class="mi-muted mi-center">This takes about 10–30 seconds.</p>' : ''}</div>
      </div>`;
    }

    function dupe(r) { return existing.has(String(r.name).trim().toLowerCase()); }

    function renderReview() {
      const list = rows.map((r, i) => `<div class="mi-row${dupe(r) ? ' mi-dupe' : ''}${r.bad || (String(r.price).trim() && isNaN(toPrice(r.price))) ? ' mi-bad' : ''}" data-i="${i}">
          <div class="mi-r1"><input class="mi-in mi-name" data-f="name" value="${esc(r.name)}" placeholder="Item name" maxlength="80" aria-label="Item name" autocomplete="off">
            <button type="button" class="mi-del" data-mi="del" data-i="${i}" aria-label="Delete ${esc(r.name || 'item')}">🗑</button></div>
          <div class="mi-r2"><label class="mi-price"><span>$</span><input class="mi-in" data-f="price" value="${esc(r.price)}" inputmode="decimal" placeholder="0.00" aria-label="Price in dollars" autocomplete="off"></label>
            <input class="mi-in" data-f="category" value="${esc(r.category)}" placeholder="Section" maxlength="40" aria-label="Section" autocomplete="off"></div>
          <input class="mi-in mi-desc" data-f="description" value="${esc(r.description)}" placeholder="Description (optional)" maxlength="200" aria-label="Description" autocomplete="off">
          ${dupe(r) ? '<p class="mi-warn">Already on your menu — it will be added again.</p>' : ''}
        </div>`).join('');
      const n = rows.length;
      root.innerHTML = head('Check your menu') + `<div class="mi-body mi-review">
        <p class="mi-lead">${esc(info)}</p>
        <p class="mi-muted">Nothing is saved yet. Fix anything that looks wrong, delete what you don’t want, then tap Save.</p>
        <div id="mi-rows">${list || '<p class="mi-muted mi-center">No items. Add one below, or go back and try another photo.</p>'}</div>
        <button type="button" class="mi-btn mi-secondary" data-mi="add">+ Add a row</button>
        <p class="mi-msg ${error ? 'mi-err' : ''}" role="status" aria-live="polite">${esc(error)}</p>
        <div class="mi-foot mi-sticky"><button type="button" class="mi-btn mi-big" data-mi="save"${n ? '' : ' disabled'}>Save ${n} item${n === 1 ? '' : 's'} to my menu</button>
          <button type="button" class="mi-link" data-mi="back">← Start over with other photos</button></div>
      </div>`;
    }

    async function addFiles(list) {
      error = ''; notice = '';
      const picked = [...list];
      for (const f of picked) {
        if (files.length >= MAX_FILES) { notice = `Only ${MAX_FILES} files at a time, so I kept the first ${MAX_FILES}.`; break; }
        try { files.push(await prepare(f)); } catch (e) { error = e.message; }
      }
      render();
    }

    async function read() {
      if (busy || !files.length) return;
      busy = true; error = ''; notice = ''; render();
      try {
        const r = await fetch(opt.url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify({ files: files.map((f) => ({ name: f.name, data: f.data })) }) });
        const j = await r.json().catch(() => ({}));
        if (!r.ok) {
          if (j.code === 'not_configured') { status = { enabled: false }; return; }
          throw new Error(j.error || 'Something went wrong. Try again.');
        }
        rows = (j.items || []).map((i) => ({ name: i.name || '', price: i.price_cents == null ? '' : (i.price_cents / 100).toFixed(2), description: i.description || '', category: i.category || 'Menu' }));
        info = j.message || '';
        step = 'review';
      } catch (e) { error = e.message === 'Failed to fetch' ? 'Couldn’t reach the server. Check your connection and try again.' : e.message; }
      finally { busy = false; render(); }
    }

    // Same price rules as the portal and the server (parsePrice in common.js): 1,25 is $1.25, abc and -3 are invalid.
    const toPrice = (v) => window.parsePrice(v);

    function save() {
      const probs = [];
      rows.forEach((r, i) => {
        r.bad = false;
        if (!String(r.name).trim()) { r.bad = true; probs.push(`Row ${i + 1} needs a name.`); }
        else if (isNaN(toPrice(r.price))) { r.bad = true; probs.push(`“${r.name}” needs a price, like 12.50 (numbers only).`); }
      });
      if (probs.length) {
        error = probs.length === 1 ? probs[0] : `${probs.length} items need fixing (marked in red). ${probs[0]}`;
        render();
        const at = rows.findIndex((r) => r.bad);
        const el = root.querySelector(`.mi-row[data-i="${at}"] input`); if (el) el.focus();
        return;
      }
      const items = rows.map((r) => ({ name: r.name.trim(), price: toPrice(r.price), description: r.description.trim(), category: r.category.trim() || 'Menu' }));
      close();
      opt.onSave(items);
    }

    root.addEventListener('click', (e) => {
      const b = e.target.closest('[data-mi]');
      if (!b) return;
      const a = b.dataset.mi, i = Number(b.dataset.i);
      if (a === 'close') close();
      else if (a === 'camera') root.querySelector('#mi-cam').click();
      else if (a === 'choose') root.querySelector('#mi-files').click();
      else if (a === 'rmfile') { files.splice(i, 1); error = ''; render(); }
      else if (a === 'read') read();
      else if (a === 'del') { rows.splice(i, 1); render(); }
      else if (a === 'add') { rows.push({ name: '', price: '', description: '', category: (rows[rows.length - 1] || {}).category || 'Menu' }); error = ''; render(); const last = root.querySelector('.mi-row:last-child .mi-name'); if (last) last.focus(); }
      else if (a === 'back') { step = 'upload'; error = ''; render(); }
      else if (a === 'save') save();
    });
    root.addEventListener('input', (e) => {
      const f = e.target.dataset.f, row = e.target.closest('.mi-row');
      if (f && row) { rows[Number(row.dataset.i)][f] = e.target.value; if (f === 'price') { const rw = rows[Number(row.dataset.i)]; row.classList.toggle('mi-bad', Boolean(String(rw.price).trim()) && isNaN(toPrice(rw.price))); rw.bad = false; } if (f === 'name') row.classList.toggle('mi-dupe', dupe(rows[Number(row.dataset.i)])); }
    });
    root.addEventListener('change', (e) => {
      if (e.target.id === 'mi-cam' || e.target.id === 'mi-files') { const l = e.target.files; if (l && l.length) addFiles(l); e.target.value = ''; }
    });
    document.addEventListener('keydown', function esc_(e) { if (!document.body.contains(root)) { document.removeEventListener('keydown', esc_); return; } if (e.key === 'Escape') close(); });

    render();
    loadStatus();
    return { close };
  }

  window.MenuImport = { open };
})();
