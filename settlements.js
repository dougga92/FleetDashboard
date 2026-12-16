// Settlements & Payouts (owner-only): each venue's event settlements, typed in by
// hand from the venue's Square report, with the source files attached as evidence.
// The page (public/settlements.js) does all the payout math; nothing derived is stored.
//
// Records: Azure Table SETTLEMENTS_TABLE (default "settlements") in the archive's
// storage account (ARCHIVE_TABLE_URL, same managed identity, no keys). Dev:
// SETTLEMENTS_FILE=<path> keeps them in a local JSON file; neither = in memory only.
// Row: PartitionKey "settlement", RowKey = id, `json` = the record.
//
// Files: blob container SETTLEMENTS_BLOB_URL (default eventphotostorage/settlements),
// one folder per venue: <venue>/<file>. Signed with SETTLEMENTS_BLOB_SAS (a container
// SAS: read, write, list) if set, else the managed identity (needs Storage Blob Data
// Contributor on the container). Dev: SETTLEMENTS_BLOB_DIR=<folder> instead.
// Uploads never overwrite: a name already taken gets " (2)", " (3)", ...
//
// No figures live in this repo (it's public): seed data goes in through the page.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Readable } = require('stream');

const TABLE_URL = process.env.ARCHIVE_TABLE_URL || '';
const TABLE = process.env.SETTLEMENTS_TABLE || 'settlements';
const FILE = !TABLE_URL ? process.env.SETTLEMENTS_FILE || '' : '';
const BLOB_URL = (process.env.SETTLEMENTS_BLOB_URL || 'https://eventphotostorage.blob.core.windows.net/settlements').replace(/\/+$/, '');
const BLOB_SAS = (process.env.SETTLEMENTS_BLOB_SAS || '').trim().replace(/^\?/, '');
const BLOB_DIR = process.env.SETTLEMENTS_BLOB_DIR || '';
const MAX_UPLOAD = 25 * 1024 * 1024;

const recs = new Map();   // id -> record
let client = null, loaded = false, lastError = null;

// ── Records ──────────────────────────────────────────────────────────────────
async function table() {
  if (client) return client;
  const { TableClient } = require('@azure/data-tables');
  const { DefaultAzureCredential } = require('@azure/identity');
  client = new TableClient(TABLE_URL, TABLE, new DefaultAzureCredential());
  await client.createTable().catch(e => { if (e.statusCode !== 409) throw e; });
  return client;
}
async function load() {
  if (loaded) return;
  if (TABLE_URL) {
    const c = await table();
    for await (const e of c.listEntities()) { try { const r = JSON.parse(e.json); recs.set(r.id, r); } catch { /* skip a bad row */ } }
  } else if (FILE && fs.existsSync(FILE)) {
    for (const r of JSON.parse(fs.readFileSync(FILE, 'utf8'))) recs.set(r.id, r);
  }
  loaded = true;
}
async function persist(r, del) {
  if (TABLE_URL) {
    const c = await table();
    if (del) await c.deleteEntity('settlement', r.id).catch(e => { if (e.statusCode !== 404) throw e; });
    else await c.upsertEntity({ partitionKey: 'settlement', rowKey: r.id, venue: r.venue, json: JSON.stringify(r) }, 'Replace');
  } else if (FILE) {
    fs.writeFileSync(FILE, JSON.stringify([...recs.values()], null, 2));
  }
}

const str = (x, n) => String(x == null ? '' : x).trim().slice(0, n);
const money = (x, what) => {
  const n = Number(x);
  if (x === '' || x == null || !Number.isFinite(n) || Math.abs(n) > 1e9) throw new Error(`${what} must be a dollar amount`);
  return Math.round(n * 100) / 100;
};
const pct = (x, def, what) => {
  if (x === '' || x == null) return def;
  const n = Number(x);
  if (!Number.isFinite(n) || n < 0 || n > 100) throw new Error(`${what} must be 0–100`);
  return Math.round(n * 100) / 100;
};
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const date = (x, what) => { const s = str(x, 10); if (s && !DATE.test(s)) throw new Error(`${what} must be a date`); return s; };

// Venue folder: the venue's short name ("Texas - Sugar Land" -> "texas").
const slug = (venue) => String(venue || '').split(' - ')[0].toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'venue';
const PATH_RE = /^[a-z0-9][a-z0-9-]*\/[A-Za-z0-9 ._()&+,=@-]+$/;
const validPath = (p) => typeof p === 'string' && p.length <= 200 && PATH_RE.test(p) && !/(^|\/)\.+$/.test(p) && !p.split('/')[1].startsWith('.');

function clean(b, prev) {
  if (!b || typeof b !== 'object') throw new Error('missing settlement');
  const venue = str(b.venue, 80);
  if (!venue) throw new Error('Venue is required');
  const expenses = (Array.isArray(b.expenses) ? b.expenses : []).slice(0, 40)
    .filter(e => e && (str(e.label, 80) || (e.amount !== '' && e.amount != null)))
    .map((e, i) => ({ label: str(e.label, 80) || `Expense ${i + 1}`, amount: money(e.amount, `Expense "${str(e.label, 80) || i + 1}"`) }));
  const attachments = (Array.isArray(b.attachments) ? b.attachments : []).slice(0, 50).filter(a => a && validPath(a.path))
    .map(a => ({ path: a.path, name: str(a.name, 160) || a.path.split('/')[1], type: str(a.type, 100), size: Math.max(0, Math.floor(Number(a.size) || 0)) }));
  const now = new Date().toISOString();
  return {
    id: prev ? prev.id : crypto.randomUUID(),
    venue, label: str(b.label, 80),
    period_start: date(b.period_start, 'Start date'), period_end: date(b.period_end, 'End date'),
    raw_total: money(b.raw_total, 'Raw total'),
    expenses,
    split_pct: pct(b.split_pct, 50, 'AJ split %'), fee_pct: pct(b.fee_pct, 12, 'My fee %'),
    // Payment steps: the date each happened ('' = not yet).
    received_on: date(b.received_on, 'Money received date'),
    aj_paid_on: date(b.aj_paid_on, 'AJ paid date'),
    doug_paid_on: date(b.doug_paid_on, 'Doug paid date'),
    attachments, notes: str(b.notes, 4000),
    created_at: prev ? prev.created_at : now, updated_at: now,
  };
}

async function list() { await load(); return [...recs.values()]; }
async function create(b) { await load(); const r = clean(b); recs.set(r.id, r); await persist(r); return r; }
async function update(id, b) {
  await load();
  const prev = recs.get(id);
  if (!prev) return null;
  const r = clean(b, prev);
  recs.set(id, r);
  try { await persist(r); } catch (e) { recs.set(id, prev); throw e; }
  return r;
}
async function remove(id) {
  await load();
  const r = recs.get(id);
  if (!r) return false;
  await persist(r, true);   // the files stay in storage: they're the evidence
  recs.delete(id);
  return true;
}

// ── Files (blob) ─────────────────────────────────────────────────────────────
let cred = null;
async function authHeaders() {
  if (BLOB_SAS) return {};
  if (!cred) { const { DefaultAzureCredential } = require('@azure/identity'); cred = new DefaultAzureCredential(); }
  const t = await cred.getToken('https://storage.azure.com/.default');
  return { Authorization: 'Bearer ' + t.token };
}
const blobUrl = (p, q) => {
  const base = BLOB_URL + (p ? '/' + p.split('/').map(encodeURIComponent).join('/') : '');
  const qs = [q, BLOB_SAS].filter(Boolean).join('&');
  return qs ? base + '?' + qs : base;
};
async function blobFetch(p, q, init = {}) {
  const r = await fetch(blobUrl(p, q), { ...init, headers: { 'x-ms-version': '2023-11-03', ...(await authHeaders()), ...(init.headers || {}) }, signal: AbortSignal.timeout(60000) });
  return r;
}
const storageMode = () => BLOB_DIR ? 'local folder' : BLOB_SAS ? 'SAS' : 'managed identity';

function safeName(name) {
  let n = String(name || 'file').split(/[\\/]/).pop().replace(/[^A-Za-z0-9 ._()&+,=@-]/g, '_').replace(/^[.\s]+/, '').slice(-120);
  return n || 'file';
}
const withSuffix = (n, i) => { const m = n.match(/^(.*?)(\.[^.]*)?$/); return `${m[1]} (${i})${m[2] || ''}`; };

async function upload(venue, name, buf, type) {
  const folder = slug(venue), base = safeName(name);
  for (let i = 1; i <= 50; i++) {
    const file = i === 1 ? base : withSuffix(base, i);
    const p = `${folder}/${file}`;
    if (!validPath(p)) throw new Error('bad file name');
    if (BLOB_DIR) {
      const full = path.join(BLOB_DIR, folder, file);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      if (fs.existsSync(full)) continue;
      fs.writeFileSync(full, buf);
      fs.writeFileSync(full + '.type', type || '');
    } else {
      const r = await blobFetch(p, '', { method: 'PUT', body: buf,
        headers: { 'x-ms-blob-type': 'BlockBlob', 'Content-Type': type || 'application/octet-stream', 'If-None-Match': '*' } });
      if (r.status === 409 || r.status === 412) continue;   // name taken
      if (!r.ok) throw new Error(`storage said ${r.status} ${await r.text().then(t => (t.match(/<Code>([^<]+)/) || [])[1] || '').catch(() => '')}`.trim());
    }
    return { path: p, name: file, type: type || '', size: buf.length };
  }
  throw new Error('too many files with that name');
}

async function files(venue) {
  const folder = slug(venue) + '/';
  if (BLOB_DIR) {
    const dir = path.join(BLOB_DIR, folder);
    if (!fs.existsSync(dir)) return [];
    return fs.readdirSync(dir).filter(f => !f.endsWith('.type')).map(f => ({ path: folder + f, name: f, size: fs.statSync(path.join(dir, f)).size,
      type: fs.existsSync(path.join(dir, f + '.type')) ? fs.readFileSync(path.join(dir, f + '.type'), 'utf8') : '' }));
  }
  const r = await blobFetch('', `restype=container&comp=list&prefix=${encodeURIComponent(folder)}&maxresults=500`);
  if (!r.ok) throw new Error('storage said ' + r.status);
  const xml = await r.text();
  const tag = (b, t) => ((b.match(new RegExp(`<${t}>([^<]*)</${t}>`)) || [])[1] || '');
  const unx = (s) => s.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'");
  return (xml.match(/<Blob>[\s\S]*?<\/Blob>/g) || []).map(b => {
    const p = unx(tag(b, 'Name'));
    return { path: p, name: p.slice(folder.length), size: Number(tag(b, 'Content-Length')) || 0, type: unx(tag(b, 'Content-Type')) };
  }).filter(f => validPath(f.path));
}

// Stream one file to the response. Only images and PDFs show inline; anything else
// downloads, and nothing served here can run script on the dashboard's origin.
const INLINE = /^(image\/(png|jpeg|gif|webp)|application\/pdf)$/;
async function send(p, res, download) {
  if (!validPath(p)) return res.status(400).send('bad path');
  let type, body, size;
  if (BLOB_DIR) {
    const full = path.join(BLOB_DIR, p);
    if (!fs.existsSync(full)) return res.status(404).send('not found');
    type = fs.existsSync(full + '.type') ? fs.readFileSync(full + '.type', 'utf8') : '';
    body = fs.createReadStream(full); size = fs.statSync(full).size;
  } else {
    const r = await blobFetch(p);
    if (r.status === 404) return res.status(404).send('not found');
    if (!r.ok) return res.status(502).send('storage said ' + r.status);
    type = r.headers.get('content-type') || ''; size = r.headers.get('content-length');
    body = Readable.fromWeb(r.body);
  }
  if (!type || type === 'application/octet-stream') type = guessType(p);
  const inline = !download && INLINE.test(type);
  res.set({
    'Content-Type': inline ? type : 'application/octet-stream',
    'Content-Disposition': `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(p.split('/')[1])}`,
    'X-Content-Type-Options': 'nosniff',
    // (not on PDFs: a sandboxed PDF won't open in Chrome's viewer; PDFs can't run page script)
    ...(type === 'application/pdf' && inline ? {} : { 'Content-Security-Policy': "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; sandbox" }),
    'Cache-Control': 'private, no-store',
  });
  if (size) res.set('Content-Length', String(size));
  body.on('error', () => res.destroy());
  body.pipe(res);
}
function guessType(p) {
  const ext = (p.match(/\.([a-z0-9]+)$/i) || [])[1] || '';
  return ({ png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', pdf: 'application/pdf',
    csv: 'text/csv', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', numbers: 'application/x-iwork-numbers-sffnumbers' })[ext.toLowerCase()] || 'application/octet-stream';
}

const status = () => ({ records: TABLE_URL ? 'table ' + TABLE : FILE ? 'file' : 'memory (not saved)', files: storageMode(), lastError });
module.exports = { list, create, update, remove, upload, files, send, slug, status, MAX_UPLOAD, setError: (e) => { lastError = e; } };
