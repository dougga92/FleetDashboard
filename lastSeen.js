// Last heartbeat per venue, kept across restarts (Azure Table "lastseen", same storage
// account as the night archive). The board keeps every venue's latest heartbeat in
// memory; the App Service (Free plan, no Always On) unloads when idle and restarts on
// every deploy, which used to drop the card of any venue that was offline at the time
// (until it reported again). Now the latest heartbeat of each venue is saved here and
// loaded back on start-up, so an offline venue keeps its card with its last numbers
// ("last seen 3h ago").
//
// Saved at most every SAVE_EVERY_MS per venue (plus the first heartbeat after start),
// without days[] (the night archive keeps those) and with its receivedAt, so a
// restored venue shows as offline with its true age. Venues not heard from in
// KEEP_DAYS are not restored (they still show as saved venues in the reports).
//
// Config: ARCHIVE_TABLE_URL (shared with archive.js) + optional LASTSEEN_TABLE
// (default "lastseen"). Managed identity, no keys. ARCHIVE_FILE set instead = a local
// JSON file next to it (dev). Neither = off.
// Table row: PartitionKey "venue", RowKey = venue key; the heartbeat JSON is split over
// properties j0, j1, … (a table property holds at most 64 KB).

const fs = require('fs');

const URL = process.env.ARCHIVE_TABLE_URL || '';
const TABLE = process.env.LASTSEEN_TABLE || 'lastseen';
const FILE = !URL && process.env.ARCHIVE_FILE ? process.env.ARCHIVE_FILE.replace(/(\.json)?$/, '.lastseen.json') : '';
const SAVE_EVERY_MS = 5 * 60e3;
const KEEP_DAYS = 30;
const CHUNK = 30000;          // characters per property (UTF-16: under the 64 KB limit)

let client = null, lastError = null, writes = 0, restored = 0;
const savedAt = new Map();    // venue key -> ms of its last save
const fileRows = new Map();
let chain = Promise.resolve();

const rk = (k) => String(k).replace(/[\/\\#?\u0000-\u001f\u007f-\u009f]/g, '_').slice(0, 512);

async function connect() {
  if (client || !URL) return client;
  const { TableClient } = require('@azure/data-tables');
  const { DefaultAzureCredential } = require('@azure/identity');
  client = new TableClient(URL, TABLE, new DefaultAzureCredential());
  await client.createTable().catch(e => { if (e.statusCode !== 409) throw e; });
  return client;
}

// Load saved venues into the fleet map (only keys not already reporting).
async function restore(fleet) {
  try {
    const rows = [];
    if (URL) {
      await connect();
      for await (const e of client.listEntities()) {
        let s = '';
        for (let i = 0; e['j' + i] != null; i++) s += e['j' + i];
        rows.push({ key: e.key || e.rowKey, s });
      }
    } else if (FILE && fs.existsSync(FILE)) {
      for (const [key, v] of Object.entries(JSON.parse(fs.readFileSync(FILE, 'utf8')))) { fileRows.set(key, v); rows.push({ key, s: JSON.stringify(v) }); }
    } else return;
    const cutoff = Date.now() - KEEP_DAYS * 864e5;
    for (const { key, s } of rows) {
      let v; try { v = JSON.parse(s); } catch { continue; }
      if (!v || !(v.receivedAt > cutoff) || fleet.has(key)) continue;
      fleet.set(key, { ...v, restored: true });
      savedAt.set(key, v.receivedAt);
      restored++;
    }
    console.log(`[lastseen] ${restored} venue${restored === 1 ? '' : 's'} restored from ${URL ? 'table ' + TABLE : FILE}`);
  } catch (e) {
    lastError = e.message;
    console.error('[lastseen] restore failed:', e.message);
  }
}

// After each heartbeat: save this venue's latest state (throttled).
function save(key, v) {
  if (!URL && !FILE) return;
  const now = Date.now();
  if (now - (savedAt.get(key) || 0) < SAVE_EVERY_MS) return;
  savedAt.set(key, now);
  const { days: _d, ...rest } = v;
  const s = JSON.stringify(rest);
  chain = chain.then(async () => {
    if (URL) {
      await connect();
      const e = { partitionKey: 'venue', rowKey: rk(key), key: String(key), venue: String(v.venue || ''), receivedAt: new Date(v.receivedAt).toISOString() };
      for (let i = 0; i * CHUNK < s.length; i++) e['j' + i] = s.slice(i * CHUNK, (i + 1) * CHUNK);
      await client.upsertEntity(e, 'Replace');
    } else {
      fileRows.set(String(key), rest);
      fs.writeFileSync(FILE, JSON.stringify(Object.fromEntries(fileRows)));
    }
    writes++; lastError = null;
  }).catch(e => {
    lastError = e.message;
    savedAt.delete(key);      // try again on the next heartbeat
    console.error('[lastseen] save failed:', key, e.message);
  });
}

const status = () => ({ enabled: !!(URL || FILE), restored, writes, lastError });
module.exports = { restore, save, status };
