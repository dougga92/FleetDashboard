// Busiest hours: when in the night each sale happened, kept for good.
//
// Venues only send running totals (today.orders / today.revenue), so the board
// works out the timing itself: each heartbeat, the rise since the venue's last
// heartbeat is added to the hour it happened in, venue-local time. The hour comes
// from the venue's lastSaleAt (its own clock, UTC) when that falls on the same
// night, else from when the heartbeat arrived. A venue that drops off the network
// and comes back with several sales has them all land in the hour of its latest sale.
//
// Rules: a new venue date starts from 0 (everything so far tonight counts); a drop
// in orders (an order voided by hand) is taken back out of tonight's latest hours;
// the first heartbeat ever from a venue only sets the baseline (earlier sales tonight
// are not known by hour). Venue counts never include voided orders, and "Test Test"
// orders are voided the instant they're placed, so tests never land here.
//
// Storage: Azure Table (same account + managed identity as the night archive:
// ARCHIVE_TABLE_URL) in table HOURS_TABLE (default "salehours"), so collecting
// carries on across restarts. Rows: PartitionKey = venue key; RowKey "YYYY-MM-DDTHH"
// = one hour's { orders, revenue (paid, tax incl.) }; RowKey "last" = the counters
// at the last change (so a restart doesn't lose or double-count anything).
// HOURS_FILE=<path> = local JSON file instead (dev). Neither = memory only.
// Written only when a venue's counters change, so a few writes per sale.

const fs = require('fs');
const { localParts } = require('./notifier');

const URL = process.env.ARCHIVE_TABLE_URL || '';
const TABLE = process.env.HOURS_TABLE || 'salehours';
const FILE = process.env.HOURS_FILE || '';
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

const buckets = new Map();    // venueKey -> Map('YYYY-MM-DDTHH' -> { orders, revenue })
const names = new Map();      // venueKey -> venue name
const last = new Map();       // venueKey -> { date, orders, revenue }
let client = null, loaded = false, lastError = null, since = null;
let chain = Promise.resolve();

const pk = (k) => String(k).replace(/[\/\\#?\u0000-\u001f\u007f-\u009f]/g, '_').slice(0, 512);
const r2 = (n) => Math.round(n * 100) / 100;

async function init() {
  try {
    if (URL) {
      const { TableClient } = require('@azure/data-tables');
      const { DefaultAzureCredential } = require('@azure/identity');
      client = new TableClient(URL, TABLE, new DefaultAzureCredential());
      await client.createTable().catch(e => { if (e.statusCode !== 409) throw e; });
      for await (const e of client.listEntities()) load(e.venueKey || e.partitionKey, e.rowKey, e);
    } else if (FILE && fs.existsSync(FILE)) {
      for (const e of JSON.parse(fs.readFileSync(FILE, 'utf8'))) load(e.venueKey, e.rowKey, e);
    }
    loaded = true; lastError = null;
    if (URL || FILE) console.log(`[hours] ${[...buckets.values()].reduce((s, m) => s + m.size, 0)} sale hours loaded`);
  } catch (e) {
    lastError = e.message;
    console.error('[hours] load failed:', e.message);
    setTimeout(init, 5 * 60e3).unref();
  }
}
function load(key, rowKey, e) {
  if (e.venue) names.set(key, e.venue);
  if (rowKey === 'last') { last.set(key, { date: e.date, orders: Number(e.orders) || 0, revenue: Number(e.revenue) || 0 }); return; }
  if (!buckets.has(key)) buckets.set(key, new Map());
  buckets.get(key).set(rowKey, { orders: Number(e.orders) || 0, revenue: Number(e.revenue) || 0 });
  const d = rowKey.slice(0, 10);
  if (!since || d < since) since = d;
}

const rows = () => [...last].map(([k, l]) => ({ venueKey: String(k), rowKey: 'last', venue: names.get(k) || '', ...l }))
  .concat([...buckets].flatMap(([k, m]) => [...m].map(([rk, b]) => ({ venueKey: String(k), rowKey: rk, venue: names.get(k) || '', ...b }))));
function save(entities) {
  chain = chain.then(async () => {
    if (client) for (const { deleted, ...e } of entities) {
      if (deleted) await client.deleteEntity(pk(e.venueKey), e.rowKey).catch(x => { if (x.statusCode !== 404) throw x; });
      else await client.upsertEntity({ partitionKey: pk(e.venueKey), ...e }, 'Replace');
    }
    else if (FILE) fs.writeFileSync(FILE, JSON.stringify(rows(), null, 1));
    lastError = null;
  }).catch(e => { lastError = e.message; console.error('[hours] save failed:', e.message); });
}

// Venue-local "YYYY-MM-DD" + hour of the latest sale, if it's on this venue date.
function saleHour(p, date, now) {
  const s = p.lastSaleAt;
  if (s) {
    const t = Date.parse(String(s).replace(' ', 'T') + (/[zZ]|[+-]\d\d:?\d\d$/.test(s) ? '' : 'Z'));
    if (Number.isFinite(t) && t <= now + 5 * 60e3 && now - t < 18 * 3600e3) {
      const lp = localParts(p.venue, t);
      if (lp.date === date) return Math.floor(lp.hour);
    }
  }
  const lp = localParts(p.venue, now);
  return lp.date === date ? Math.floor(lp.hour) : 23;   // heartbeat after midnight still on last night's date
}

function onHeartbeat(key, p, now = Date.now()) {
  if (!loaded) return;   // wait for the saved counters, or a restart would double-count
  const t = p.today;
  if (!t || !DATE_RE.test(t.date || '')) return;
  const cur = { date: t.date, orders: Math.max(0, Math.floor(Number(t.orders) || 0)), revenue: r2(Math.max(0, Number(t.revenue) || 0)) };
  const old = last.get(key);
  if (old && old.date === cur.date && old.orders === cur.orders && old.revenue === cur.revenue) return;   // nothing new
  if (p.venue) names.set(key, p.venue);
  last.set(key, cur);
  const out = [{ venueKey: String(key), rowKey: 'last', venue: names.get(key) || '', ...cur }];
  if (old) {
    const newDay = old.date !== cur.date && cur.date > old.date;
    const dOrders = newDay ? cur.orders : cur.orders - old.orders;
    const dRev = newDay ? cur.revenue : r2(cur.revenue - old.revenue);
    if (old.date === cur.date && dOrders < 0) {
      // An order voided after it was placed (by hand: "Test Test" orders are voided
      // the instant they're placed and never show up). Take it back out of tonight's
      // latest hours, so it doesn't count as a sale or move the open/close times.
      let o = -dOrders, r = Math.max(0, -dRev);
      const m = buckets.get(key) || new Map();
      for (const rk of [...m.keys()].filter(k => k.startsWith(cur.date)).sort().reverse()) {
        if (o <= 0 && r <= 0) break;
        const b = m.get(rk), takeO = Math.min(o, b.orders), takeR = Math.min(r, b.revenue);
        b.orders -= takeO; b.revenue = r2(b.revenue - takeR); o -= takeO; r = r2(r - takeR);
        if (b.orders <= 0 && b.revenue <= 0) m.delete(rk);
        out.push(b.orders <= 0 && b.revenue <= 0 ? { venueKey: String(key), rowKey: rk, venue: names.get(key) || '', orders: 0, revenue: 0, deleted: true } : { venueKey: String(key), rowKey: rk, venue: names.get(key) || '', ...b });
      }
    } else if (old.date === cur.date || newDay) {
      if (dOrders > 0 || dRev > 0) {
        const rk = `${cur.date}T${String(saleHour(p, cur.date, now)).padStart(2, '0')}`;
        if (!buckets.has(key)) buckets.set(key, new Map());
        const b = buckets.get(key).get(rk) || { orders: 0, revenue: 0 };
        b.orders += Math.max(0, dOrders); b.revenue = r2(b.revenue + Math.max(0, dRev));
        buckets.get(key).set(rk, b);
        if (!since || cur.date < since) since = cur.date;
        out.push({ venueKey: String(key), rowKey: rk, venue: names.get(key) || '', ...b });
      }
    }
  }
  save(out);
}

// Every venue's sale hours, grouped by venue name (a replaced PC joins its old one):
// [{ venue, keys, hours: [{ date, hour, orders, revenue }] }]
function snapshot() {
  const byName = new Map();
  for (const [k, m] of buckets) {
    const venue = names.get(k) || String(k);
    const n = venue.trim().toLowerCase();
    const g = byName.get(n) || { venue, keys: [], hours: [] };
    g.keys.push(String(k));
    for (const [rk, b] of m) g.hours.push({ date: rk.slice(0, 10), hour: Number(rk.slice(11, 13)), orders: b.orders, revenue: b.revenue });
    byName.set(n, g);
  }
  return [...byName.values()];
}
const status = () => ({ loaded, lastError, since, store: client ? 'table ' + TABLE : FILE ? 'file' : 'memory' });

init();
module.exports = { onHeartbeat, snapshot, status };
