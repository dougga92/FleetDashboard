// Settlements & Payouts page (/settlements/, password-protected).
//
// PAYOUT MATH (exact, in whole cents, half-up at each step):
//   net           = raw_total − sum(expenses)
//   aj_payout     = net × split_pct        (default 50%)
//   doug_payment  = aj_payout × fee_pct    (default 12%)  → 6% of net
// Guarantees and staffing are expense lines, taken out before the split.
// Nothing derived is stored: it's worked out here every time from the typed figures.

const cents = (x) => Math.round((Number(x) || 0) * 100);
// cents × percent (up to 2 decimals), rounded half-up (away from zero) to a cent.
function pctOf(c, pct) {
  const p = Math.round(Number(pct) * 100);
  const n = c * p;
  return Math.sign(n) * Math.floor((Math.abs(n) + 5000) / 10000);
}
function calc(s) {
  const raw = cents(s.raw_total);
  const exp = (s.expenses || []).reduce((t, e) => t + cents(e.amount), 0);
  const net = raw - exp;
  const split = s.split_pct === '' || s.split_pct == null ? 50 : Number(s.split_pct);
  const fee = s.fee_pct === '' || s.fee_pct == null ? 12 : Number(s.fee_pct);
  const aj = pctOf(net, split);
  const mine = pctOf(aj, fee);
  return { raw, exp, net, aj, mine, split, fee };   // money in cents
}
if (typeof module !== 'undefined') module.exports = { calc, pctOf };

if (typeof document !== 'undefined') (() => {
  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const usd = (c) => (c < 0 ? '−$' : '$') + (Math.abs(c) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const pctTxt = (p) => `${Number(p).toLocaleString('en-US', { maximumFractionDigits: 2 })}%`;
  const fmtDate = (d) => d ? new Date(d + 'T12:00:00Z').toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' }) : '';
  const period = (s) => s.period_start || s.period_end ? `${fmtDate(s.period_start) || '…'} – ${fmtDate(s.period_end) || '…'}` : '';
  const fileUrl = (p, dl) => `/settlements/api/file?path=${encodeURIComponent(p)}${dl ? '&download=1' : ''}`;
  const isImg = (f) => /^image\/(png|jpeg|gif|webp)$/.test(f.type) || /\.(png|jpe?g|gif|webp)$/i.test(f.path);
  const H = { 'x-settlements': '1' };

  let data = { settlements: [], venues: [] };
  let editing = null;          // settlement being edited (null = new)
  let attached = [];           // the form's attachments

  async function api(method, url, body, headers = {}) {
    const r = await fetch(url, { method, headers: { Accept: 'application/json', ...H, ...headers, ...(body && !(body instanceof Blob) ? { 'Content-Type': 'application/json' } : {}) },
      body: body instanceof Blob ? body : body ? JSON.stringify(body) : undefined });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || j.ok === false) throw new Error(j.error || `HTTP ${r.status}`);
    return j;
  }
  const msg = (t, bad) => { const m = $('st-msg'); m.hidden = !t; m.textContent = t || ''; m.classList.toggle('bad', !!bad); };

  async function load() {
    try {
      data = await api('GET', '/settlements/api/list');
      $('st-storage').textContent = `Saved in ${data.storage.records} · files via ${data.storage.files}`;
      msg('');
    } catch (e) { msg('Could not load settlements: ' + e.message, true); }
    render();
  }

  // ── Board ───────────────────────────────────────────────────────────────────
  const order = (a, b) => (a.period_start || a.created_at).localeCompare(b.period_start || b.created_at) || a.created_at.localeCompare(b.created_at);
  function totals(list) {
    return list.reduce((t, s) => {
      const c = calc(s);
      for (const k of ['raw', 'exp', 'net', 'aj', 'mine']) t[k] += c[k];
      if (s.received_on) t.netIn += c.net;
      if (s.aj_paid_on) t.ajPaid += c.aj;
      if (s.doug_paid_on) t.dougPaid += c.mine;
      return t;
    }, { raw: 0, exp: 0, net: 0, aj: 0, mine: 0, netIn: 0, ajPaid: 0, dougPaid: 0 });
  }
  // The three payment steps, in order.
  const STEPS = [
    { key: 'received_on', label: 'Money received', amt: (c) => c.net },
    { key: 'aj_paid_on', label: 'AJ paid', amt: (c) => c.aj },
    { key: 'doug_paid_on', label: 'Doug paid', amt: (c) => c.mine },
  ];
  const settled = (s) => STEPS.every(st => s[st.key]);
  const today = () => new Date().toLocaleDateString('en-CA');   // YYYY-MM-DD, this computer's date
  const owed = (total, paid, word) => total - paid ? `${usd(paid)} ${word} · <span class="st-owed">${usd(total - paid)} to go</span>` : (total ? `all ${word}` : '');
  // Every venue: the fleet's (zero until it has a settlement) plus any typed on a settlement.
  function byVenue() {
    const m = new Map();
    for (const v of data.venues) m.set(v.toLowerCase(), [v, []]);
    for (const s of [...data.settlements].sort(order)) {
      const k = s.venue.toLowerCase();
      if (!m.has(k) || !m.get(k)[1].length) m.set(k, [s.venue, m.get(k)?.[1] || []]);
      m.get(k)[1].push(s);
    }
    return [...m.values()].sort((a, b) => a[0].localeCompare(b[0]));
  }
  // Which venues are open, per browser. New venues start open if they have settlements.
  const OPEN_KEY = 'settlements.open';
  const openState = () => { try { return JSON.parse(localStorage.getItem(OPEN_KEY)) || {}; } catch { return {}; } };
  const isOpen = (venue, n) => { const o = openState()[venue.toLowerCase()]; return o === undefined ? n > 0 : o; };
  function render() {
    const t = totals(data.settlements);
    const n = data.settlements.length;
    const nv = new Set(data.settlements.map(x => x.venue.toLowerCase())).size, done = data.settlements.filter(settled).length;
    $('st-summary').innerHTML = [
      ['Raw', t.raw, `${n} settlement${n === 1 ? '' : 's'} · ${nv} venue${nv === 1 ? '' : 's'}${n ? ` · ${done} settled` : ''}`],
      ['Expenses', -t.exp, ''],
      ['Net', t.net, owed(t.net, t.netIn, 'received')],
      ['AJ total', t.aj, owed(t.aj, t.ajPaid, 'paid')],
      ['Doug total', t.mine, owed(t.mine, t.dougPaid, 'paid')],
    ].map(([l, v, sub]) => `<div class="tile"><div class="tile-label">${l}</div><div class="tile-value">${usd(v)}</div>${sub ? `<div class="tile-sub">${sub}</div>` : ''}</div>`).join('');

    const venues = byVenue();
    $('st-venues').innerHTML = venues.length ? venues.map(([venue, list]) => {
      const vt = totals(list);
      return `<details class="st-venue" data-venue="${esc(venue.toLowerCase())}"${isOpen(venue, list.length) ? ' open' : ''}>
        <summary class="st-vhead"><h2>${esc(venue)}</h2>
          <span class="muted st-vcount">${list.length ? `${list.length} settlement${list.length === 1 ? '' : 's'}` : 'No settlements yet'}</span>
          <div class="st-vsum">Net ${usd(vt.net)} · AJ ${usd(vt.aj)} · Doug ${usd(vt.mine)}</div></summary>
        ${list.length ? `<div class="st-cards">${list.map(card).join('')}</div>` : '<p class="muted st-vempty">Nothing recorded for this venue yet.</p>'}
        ${list.length > 1 ? `<div class="st-vtotal"><span>${esc(venue)} subtotal (${list.length})</span>
          <span>Raw ${usd(vt.raw)}</span><span>Expenses ${usd(-vt.exp)}</span><span>Net ${usd(vt.net)}</span><span>AJ ${usd(vt.aj)}</span><span>Doug ${usd(vt.mine)}</span></div>` : ''}
      </details>`;
    }).join('') : '<p class="st-empty">No settlements yet. <b>+ Add settlement</b> to record the first one.</p>';
  }
  // Remember each venue's open/closed state (toggle doesn't bubble: listen in capture).
  $('st-venues').addEventListener('toggle', (e) => {
    const d = e.target; if (!d.matches?.('details.st-venue') || printing) return;
    const o = openState(); o[d.dataset.venue] = d.open;
    try { localStorage.setItem(OPEN_KEY, JSON.stringify(o)); } catch {}
  }, true);
  // Print everything, then put the page back the way it was.
  let printing = null;
  addEventListener('beforeprint', () => { printing = [...document.querySelectorAll('details.st-venue')].map(d => [d, d.open]); printing.forEach(([d]) => { d.open = true; }); });
  addEventListener('afterprint', () => { (printing || []).forEach(([d, o]) => { d.open = o; }); setTimeout(() => { printing = null; }); });
  function card(s) {
    const c = calc(s);
    const files = s.attachments || [];
    return `<article class="st-card" data-id="${esc(s.id)}">
      <div class="st-chead"><div><div class="st-label">${esc(s.label || 'Settlement')}${settled(s) ? ' <span class="st-settled">Settled</span>' : ''}</div><div class="muted">${esc(period(s))}</div></div>
        <button type="button" class="st-btn st-small" data-edit="${esc(s.id)}">Edit</button></div>
      <table class="st-lines"><tbody>
        <tr><td>Raw total</td><td>${usd(c.raw)}</td></tr>
        ${(s.expenses || []).map(e => `<tr class="st-exp-line"><td>Less: ${esc(e.label)}</td><td>${usd(-cents(e.amount))}</td></tr>`).join('')}
        <tr class="st-net"><td>Net</td><td>${usd(c.net)}</td></tr>
        <tr><td>AJ payout (${pctTxt(c.split)})</td><td>${usd(c.aj)}</td></tr>
        <tr><td>Doug payment (${pctTxt(c.fee)} of AJ's)</td><td>${usd(c.mine)}</td></tr>
      </tbody></table>
      <div class="st-steps">${STEPS.map(st => s[st.key]
        ? `<div class="st-step done"><span class="st-tick" aria-hidden="true">✓</span><span>${st.label}</span><span class="muted">${esc(fmtDate(s[st.key]))}</span></div>`
        : `<div class="st-step"><span class="st-tick" aria-hidden="true"></span><span>${st.label}</span><span class="muted st-due">${usd(st.amt(c))} due</span>
           <button type="button" class="st-btn st-small" data-mark="${st.key}" data-id="${esc(s.id)}">Mark ${st.key === 'received_on' ? 'received' : 'paid'}</button></div>`).join('')}</div>
      ${files.length ? `<button type="button" class="st-btn st-small st-view" data-viewall="${esc(s.id)}">📎 View attachment${files.length === 1 ? '' : 's'} (${files.length})</button>` : ''}
      ${s.notes ? `<p class="st-notes">${esc(s.notes)}</p>` : ''}
    </article>`;
  }
  function thumb(f, i, _a, removable) {
    const body = isImg(f)
      ? `<button type="button" class="st-thumb" data-view="${esc(f.path)}" title="${esc(f.name)}"><img src="${fileUrl(f.path)}" alt="${esc(f.name)}" loading="lazy" /></button>`
      : `<a class="st-thumb st-doc" href="${fileUrl(f.path, true)}" title="Download ${esc(f.name)}"><span>⬇</span><small>${esc(f.name)}</small></a>`;
    return `<span class="st-tw">${body}${removable ? `<button type="button" class="st-unlink" data-unlink="${i}" aria-label="Remove ${esc(f.name)}">×</button>` : ''}</span>`;
  }

  // ── Form ────────────────────────────────────────────────────────────────────
  const F = () => $('st-f').elements;
  function expRow(e = { label: '', amount: '' }) {
    const d = document.createElement('div');
    d.className = 'st-exp-row';
    d.innerHTML = `<input class="st-exp-label" placeholder="Label (e.g. Taxes 8.25%)" value="${esc(e.label)}" />
      <input class="st-exp-amt" inputmode="decimal" placeholder="0.00" value="${esc(e.amount)}" />
      <button type="button" class="st-unlink" data-rmexp aria-label="Remove expense">×</button>`;
    $('st-exp-rows').append(d);
  }
  function readForm() {
    const f = F();
    return {
      venue: f.venue.value.trim(), label: f.label.value.trim(),
      period_start: f.period_start.value, period_end: f.period_end.value,
      raw_total: f.raw_total.value.replace(/[$,\s]/g, ''),
      expenses: [...document.querySelectorAll('.st-exp-row')].map(r => ({
        label: r.querySelector('.st-exp-label').value.trim(), amount: r.querySelector('.st-exp-amt').value.replace(/[$,\s]/g, ''),
      })).filter(e => e.label || e.amount),
      split_pct: f.split_pct.value.trim(), fee_pct: f.fee_pct.value.trim(),
      received_on: f.received_on.value, aj_paid_on: f.aj_paid_on.value, doug_paid_on: f.doug_paid_on.value,
      attachments: attached, notes: f.notes.value,
    };
  }
  function preview() {
    const s = readForm();
    const bad = [s.raw_total, ...s.expenses.map(e => e.amount)].some(x => x !== '' && !Number.isFinite(Number(x)));
    if (bad) { $('st-preview').innerHTML = '<span class="st-err-inline">Amounts must be numbers.</span>'; return; }
    const c = calc(s);
    $('st-preview').innerHTML = `<span>Raw <b>${usd(c.raw)}</b></span><span>− Expenses <b>${usd(c.exp)}</b></span>
      <span>= Net <b>${usd(c.net)}</b></span><span>AJ ${pctTxt(c.split)} <b>${usd(c.aj)}</b></span>
      <span>Doug ${pctTxt(c.fee)} of AJ's <b>${usd(c.mine)}</b></span>`;
  }
  function renderAttached() {
    $('st-attached').innerHTML = attached.length ? attached.map((f, i) => thumb(f, i, null, true)).join('') : '<span class="muted">No files attached.</span>';
  }
  function openForm(s) {
    editing = s || null;
    const f = F();
    $('st-f').reset();
    $('st-form-title').textContent = s ? 'Edit settlement' : 'Add settlement';
    $('st-delete').hidden = !s;
    $('st-err').hidden = true;
    $('st-up-status').textContent = '';
    $('st-venue-list').innerHTML = [...new Set([...data.venues, ...data.settlements.map(x => x.venue)])].sort().map(v => `<option value="${esc(v)}">`).join('');
    f.venue.value = s ? s.venue : ''; f.label.value = s ? s.label : '';
    f.period_start.value = s ? s.period_start : ''; f.period_end.value = s ? s.period_end : '';
    f.raw_total.value = s ? s.raw_total.toFixed(2) : '';
    f.split_pct.value = s ? s.split_pct : 50; f.fee_pct.value = s ? s.fee_pct : 12;
    f.notes.value = s ? s.notes : '';
    for (const st of STEPS) f[st.key].value = s ? s[st.key] || '' : '';
    $('st-exp-rows').innerHTML = '';
    (s && s.expenses.length ? s.expenses.map(e => ({ label: e.label, amount: e.amount.toFixed(2) })) : [{ label: '', amount: '' }]).forEach(expRow);
    attached = s ? [...s.attachments] : [];
    renderAttached();
    $('st-stored').open = false;
    preview();
    $('st-form').showModal();
  }
  async function loadStored() {
    const venue = F().venue.value.trim(), box = $('st-stored-list');
    if (!venue) { box.innerHTML = '<p class="muted">Pick a venue first.</p>'; return; }
    box.innerHTML = '<p class="muted">Loading…</p>';
    try {
      const { files } = await api('GET', `/settlements/api/files?venue=${encodeURIComponent(venue)}`);
      const have = new Set(attached.map(a => a.path));
      box.innerHTML = files.length ? files.map((f, i) => `<label class="st-pick"><input type="checkbox" data-pick="${i}" ${have.has(f.path) ? 'checked' : ''} /> ${esc(f.path)} <span class="muted">${Math.round(f.size / 1024)} KB</span></label>`).join('')
        : '<p class="muted">No files in this venue\'s folder yet.</p>';
      box.onchange = (e) => {
        const f = files[Number(e.target.dataset.pick)];
        if (!f) return;
        attached = e.target.checked ? attached.concat(attached.some(a => a.path === f.path) ? [] : [f]) : attached.filter(a => a.path !== f.path);
        renderAttached();
      };
    } catch (e) { box.innerHTML = `<p class="st-err-inline">Could not list files: ${esc(e.message)}</p>`; }
  }
  async function uploadFiles(list) {
    const venue = F().venue.value.trim();
    if (!venue) { $('st-up-status').textContent = 'Pick a venue first (files go in its folder).'; return; }
    for (const file of list) {
      $('st-up-status').textContent = `Uploading ${file.name}…`;
      try {
        const { file: f } = await api('POST', `/settlements/api/upload?venue=${encodeURIComponent(venue)}&name=${encodeURIComponent(file.name)}`, file, { 'Content-Type': file.type || 'application/octet-stream' });
        attached.push(f);
        renderAttached();
      } catch (e) { $('st-up-status').textContent = `${file.name}: ${e.message}`; return; }
    }
    $('st-up-status').textContent = `Uploaded ${list.length} file${list.length === 1 ? '' : 's'}. Save to keep them on this settlement.`;
  }

  $('st-add').addEventListener('click', () => openForm(null));
  $('st-venues').addEventListener('click', async (e) => {
    const ed = e.target.closest('[data-edit]');
    if (ed) openForm(data.settlements.find(s => s.id === ed.dataset.edit));
    // Mark a payment step done today (change or undo the date in Edit).
    const mk = e.target.closest('[data-mark]');
    if (mk) {
      const s = data.settlements.find(x => x.id === mk.dataset.id);
      if (!s) return;
      mk.disabled = true;
      try { await api('PUT', `/settlements/api/settlements/${encodeURIComponent(s.id)}`, { ...s, [mk.dataset.mark]: today() }); await load(); }
      catch (err) { mk.disabled = false; msg('Not saved: ' + err.message, true); }
    }
  });
  $('st-exp-add').addEventListener('click', () => { expRow(); preview(); });
  $('st-f').addEventListener('input', preview);
  $('st-f').addEventListener('click', (e) => {
    if (e.target.closest('[data-rmexp]')) { e.target.closest('.st-exp-row').remove(); preview(); }
    const un = e.target.closest('[data-unlink]');
    if (un) { attached.splice(Number(un.dataset.unlink), 1); renderAttached(); if ($('st-stored').open) loadStored(); }
  });
  $('st-stored').addEventListener('toggle', () => { if ($('st-stored').open) loadStored(); });
  $('st-upload').addEventListener('change', (e) => { uploadFiles([...e.target.files]); e.target.value = ''; });
  document.querySelectorAll('dialog [data-close]').forEach(b => b.addEventListener('click', () => b.closest('dialog').close()));
  $('st-f').addEventListener('submit', async (e) => {
    e.preventDefault();
    const s = readForm();
    const err = !s.venue ? 'Venue is required.' : s.raw_total === '' || !Number.isFinite(Number(s.raw_total)) ? 'Raw total must be a dollar amount.'
      : s.expenses.some(x => x.amount === '' || !Number.isFinite(Number(x.amount))) ? 'Every expense needs a dollar amount.' : '';
    if (err) { $('st-err').textContent = err; $('st-err').hidden = false; return; }
    $('st-save').disabled = true;
    try {
      await (editing ? api('PUT', `/settlements/api/settlements/${encodeURIComponent(editing.id)}`, s) : api('POST', '/settlements/api/settlements', s));
      $('st-form').close();
      await load();
    } catch (e2) { $('st-err').textContent = 'Not saved: ' + e2.message; $('st-err').hidden = false; }
    finally { $('st-save').disabled = false; }
  });
  $('st-delete').addEventListener('click', async () => {
    if (!editing) return;
    const btn = $('st-delete');
    if (btn.dataset.armed !== '1') {   // two-step delete (no browser confirm() dialog)
      btn.dataset.armed = '1'; btn.textContent = 'Click again to delete';
      setTimeout(() => { btn.dataset.armed = ''; btn.textContent = 'Delete'; }, 4000);
      return;
    }
    btn.dataset.armed = ''; btn.textContent = 'Delete';
    try {
      await api('DELETE', `/settlements/api/settlements/${encodeURIComponent(editing.id)}`);
      $('st-form').close();
      await load();
    } catch (e) { $('st-err').textContent = 'Not deleted: ' + e.message; $('st-err').hidden = false; }
  });

  // Attachment viewer: a settlement's files, one at a time (‹ › or arrow keys).
  // Images and PDFs show here; anything else (spreadsheets) is a download.
  let vList = [], vAt = 0;
  const isPdf = (f) => f.type === 'application/pdf' || /\.pdf$/i.test(f.path);
  function showFile() {
    const f = vList[vAt];
    $('st-v-count').textContent = `${vAt + 1} of ${vList.length}`;
    $('st-v-prev').hidden = $('st-v-next').hidden = $('st-v-count').hidden = vList.length < 2;
    $('st-v-name').textContent = f.name;
    $('st-v-dl').href = fileUrl(f.path, true);
    $('st-v-body').innerHTML = isImg(f) ? `<img src="${fileUrl(f.path)}" alt="${esc(f.name)}" />`
      : isPdf(f) ? `<iframe src="${fileUrl(f.path)}" title="${esc(f.name)}"></iframe>`
      : `<div class="st-vnone"><p>${esc(f.name)} can't be shown in the browser.</p><a class="st-btn st-primary" href="${fileUrl(f.path, true)}">Download</a></div>`;
  }
  function openViewer(list, at = 0) {
    if (!list.length) return;
    vList = list; vAt = at;
    showFile();
    if (!$('st-viewer').open) $('st-viewer').showModal();
  }
  const step = (d) => { if (vList.length > 1) { vAt = (vAt + d + vList.length) % vList.length; showFile(); } };
  $('st-v-prev').addEventListener('click', () => step(-1));
  $('st-v-next').addEventListener('click', () => step(1));
  $('st-viewer').addEventListener('keydown', (e) => { if (e.key === 'ArrowLeft') step(-1); if (e.key === 'ArrowRight') step(1); });
  $('st-viewer').addEventListener('close', () => { if (!$('st-viewer').open) $('st-v-body').innerHTML = ''; });   // (the close event is async: not after a quick reopen)
  document.addEventListener('click', (e) => {
    const all = e.target.closest('[data-viewall]');
    if (all) { const s = data.settlements.find(x => x.id === all.dataset.viewall); if (s) openViewer(s.attachments); return; }
    const one = e.target.closest('[data-view]');   // a thumbnail in the edit form
    if (one) openViewer(attached, Math.max(0, attached.findIndex(a => a.path === one.dataset.view)));
  });

  // CSV + print
  $('st-csv').addEventListener('click', () => {
    const cell = (x) => { const t = x == null ? '' : String(x); return /[",\n]/.test(t) ? '"' + t.replace(/"/g, '""') + '"' : t; };
    const d2 = (c) => (c / 100).toFixed(2);
    const rows = [['Venue', 'Label', 'Period start', 'Period end', 'Raw total', 'Expenses', 'Expense lines', 'Net', 'AJ split %', 'AJ payout', 'Doug fee %', 'Doug payment', 'Money received', 'AJ paid', 'Doug paid', 'Files', 'Notes']];
    for (const [, list] of byVenue()) for (const s of list) {
      const c = calc(s);
      rows.push([s.venue, s.label, s.period_start, s.period_end, d2(c.raw), d2(c.exp), s.expenses.map(e => `${e.label}: ${e.amount.toFixed(2)}`).join('; '),
        d2(c.net), c.split, d2(c.aj), c.fee, d2(c.mine), s.received_on || '', s.aj_paid_on || '', s.doug_paid_on || '', s.attachments.map(a => a.path).join('; '), s.notes]);
    }
    const t = totals(data.settlements);
    rows.push(['TOTAL', '', '', '', d2(t.raw), d2(t.exp), '', d2(t.net), '', d2(t.aj), '', d2(t.mine), '', '', '', '', '']);
    const blob = new Blob(['﻿' + rows.map(r => r.map(cell).join(',')).join('\r\n') + '\r\n'], { type: 'text/csv' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `settlements-${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  });
  $('st-print').addEventListener('click', () => window.print());

  load();
})();
