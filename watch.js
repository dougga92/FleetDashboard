// Missing laptops. A venue marked missing on the board (stolen, lost) is watched:
// the moment any heartbeat from it arrives, at ANY hour, we record when and from
// which public IP address, show a red banner on the board, and text on-call
// (when Twilio is set up). Every sighting (first one, a new IP, then at most one
// every SIGHT_EVERY_MIN) is kept for good, so the police / the internet provider
// can be given times + IPs.
//
// Matching: the venue NAME (case-insensitive, either name containing the other)
// or the PC's machineId. A thief who wipes Windows or removes EventPhotos also
// removes the dashboard address, so it can only be seen while EventPhotos runs.
//
// Storage: Azure Table (same account as the night archive: ARCHIVE_TABLE_URL,
// managed identity) in table WATCH_TABLE (default "watch"), so the watch list
// survives restarts. PartitionKey "venue" = watched venues, "seen" = sightings.
// WATCH_FILE=<path> = local JSON file instead (dev). Neither = memory only.

const fs = require('fs');

const URL = process.env.ARCHIVE_TABLE_URL || '';
const TABLE = process.env.WATCH_TABLE || 'watch';
const FILE = process.env.WATCH_FILE || '';
const SIGHT_EVERY_MS = (Number(process.env.SIGHT_EVERY_MIN) || 10) * 60e3;
const KEEP_SIGHTINGS = 200;   // per venue, in memory / on the board

const watched = new Map();    // id -> { id, venue, match, machineIds[], addedAt, note, sightings[] newest first }
let client = null, loaded = false, lastError = null;
let chain = Promise.resolve();

const norm = (s) => String(s || '').trim().toLowerCase();
const idOf = (venue) => norm(venue).replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 120) || 'venue';

// The caller's public IP. Azure's front end puts the client first in
// X-Forwarded-For, sometimes with a port ("1.2.3.4:51234", "[::1]:5000").
function clientIp(req) {
  const raw = String(req.get('x-forwarded-for') || '').split(',')[0].trim() || req.socket.remoteAddress || '';
  let ip = raw;
  const v6 = /^\[([^\]]+)\](?::\d+)?$/.exec(ip);
  if (v6) ip = v6[1];
  else if (/^\d+\.\d+\.\d+\.\d+:\d+$/.test(ip)) ip = ip.replace(/:\d+$/, '');
  return ip.replace(/^::ffff:/, '');
}

async function init() {
  try {
    if (URL) {
      const { TableClient } = require('@azure/data-tables');
      const { DefaultAzureCredential } = require('@azure/identity');
      client = new TableClient(URL, TABLE, new DefaultAzureCredential());
      await client.createTable().catch(e => { if (e.statusCode !== 409) throw e; });
      const seen = [];
      for await (const e of client.listEntities()) {
        if (e.partitionKey === 'venue') watched.set(e.rowKey, { id: e.rowKey, venue: e.venue, match: e.match || norm(e.venue),
          machineIds: json(e.machineIds) || [], addedAt: e.addedAt, note: e.note || '', sightings: [] });
        else if (e.partitionKey === 'seen') seen.push({ id: e.watchId, at: e.at, ip: e.ip, venue: e.venue, machineId: e.machineId,
          version: e.version || '', event: e.event || '', reason: e.reason || '' });
      }
      for (const s of seen.sort((a, b) => String(b.at).localeCompare(String(a.at)))) {
        const w = watched.get(s.id);
        if (w && w.sightings.length < KEEP_SIGHTINGS) w.sightings.push(strip(s));
      }
    } else if (FILE && fs.existsSync(FILE)) {
      for (const w of JSON.parse(fs.readFileSync(FILE, 'utf8'))) watched.set(w.id, w);
    }
    loaded = true; lastError = null;
    if (watched.size) console.log(`[watch] watching ${[...watched.values()].map(w => w.venue).join(', ')}`);
  } catch (e) {
    lastError = e.message;
    console.error('[watch] load failed:', e.message);
    setTimeout(init, 60e3).unref();
  }
}
const json = (s) => { try { return s ? JSON.parse(s) : null; } catch { return null; } };
const strip = ({ id: _i, ...s }) => s;

function save(op) {
  chain = chain.then(async () => {
    if (client) await op(client);
    else if (FILE) fs.writeFileSync(FILE, JSON.stringify([...watched.values()], null, 1));
    lastError = null;
  }).catch(e => { lastError = e.message; console.error('[watch] save failed:', e.message); });
  return chain;
}
const putVenue = (w) => save(c => c.upsertEntity({ partitionKey: 'venue', rowKey: w.id, venue: w.venue, match: w.match,
  machineIds: JSON.stringify(w.machineIds), addedAt: w.addedAt, note: w.note || '' }, 'Replace'));

function add(venue, machineIds = [], note = '') {
  venue = String(venue || '').trim().slice(0, 200);
  if (!venue) throw new Error('Pick a venue');
  const id = idOf(venue);
  const old = watched.get(id);
  const w = old || { id, venue, match: norm(venue), machineIds: [], addedAt: new Date().toISOString(), note: '', sightings: [] };
  for (const m of machineIds) if (m && !w.machineIds.includes(String(m))) w.machineIds.push(String(m));
  if (note) w.note = String(note).slice(0, 300);
  watched.set(id, w);
  console.log(`[watch] ${old ? 'updated' : 'now watching'} ${venue}${w.machineIds.length ? ' (' + w.machineIds.join(', ') + ')' : ''}`);
  return putVenue(w).then(() => w);
}

// Stop watching. Its sightings stay in the table (evidence), only the venue row goes.
function remove(id) {
  const w = watched.get(id);
  if (!w) return Promise.resolve(false);
  watched.delete(id);
  console.log(`[watch] stopped watching ${w.venue} (${w.sightings.length} sightings kept)`);
  return save(c => c.deleteEntity('venue', id).catch(e => { if (e.statusCode !== 404) throw e; })).then(() => true);
}

const matches = (w, p) => {
  if (p.machineId && w.machineIds.includes(String(p.machineId))) return true;
  const n = norm(p.venue);
  return !!n && (n.includes(w.match) || w.match.includes(n));
};

// Every heartbeat. Returns text lines to send now (empty if nothing new).
function onHeartbeat(p, ip, now = Date.now()) {
  const lines = [];
  for (const w of watched.values()) {
    if (!matches(w, p)) continue;
    const last = w.sightings[0];
    const first = !last || String(last.at) < String(w.addedAt);   // first since it was marked missing
    const newIp = last && last.ip !== ip;
    const reason = first ? 'back online' : newIp ? 'new IP address' : (now - Date.parse(last.at) >= SIGHT_EVERY_MS ? 'still online' : '');
    if (!reason) { w.lastBeatAt = new Date(now).toISOString(); w.lastIp = ip; continue; }
    const s = { at: new Date(now).toISOString(), ip, venue: p.venue || '', machineId: p.machineId || '', version: p.version || '', event: p.event || '', reason };
    w.sightings.unshift(s); w.sightings.length = Math.min(w.sightings.length, KEEP_SIGHTINGS);
    w.lastBeatAt = s.at; w.lastIp = ip;
    if (p.machineId && !w.machineIds.includes(String(p.machineId))) { w.machineIds.push(String(p.machineId)); putVenue(w); }
    console.log(`[watch] MISSING ${w.venue} seen: ${reason} · IP ${ip} · machine ${s.machineId} · EventPhotos ${s.version}`);
    save(c => c.upsertEntity({ partitionKey: 'seen', rowKey: `${w.id}|${s.at}`, watchId: w.id, ...s }, 'Replace'));
    if (reason !== 'still online') lines.push(`MISSING LAPTOP ${reason.toUpperCase()}: ${w.venue} checked in at ${new Date(now).toLocaleString('en-US', { timeZone: 'America/New_York' })} ET from IP ${ip}.`);
  }
  return lines;
}

function list() {
  return [...watched.values()].map(w => {
    const since = w.sightings.filter(s => String(s.at) >= String(w.addedAt));
    return { id: w.id, venue: w.venue, addedAt: w.addedAt, note: w.note, machineIds: w.machineIds,
      lastBeatAt: w.lastBeatAt || (since[0] && since[0].at) || null, lastIp: w.lastIp || (since[0] && since[0].ip) || null,
      found: since.length > 0, sightings: since.slice(0, 50), sightingCount: since.length };
  }).sort((a, b) => a.venue.localeCompare(b.venue));
}
const status = () => ({ loaded, lastError, store: client ? 'table ' + TABLE : FILE ? 'file' : 'memory' });

init();
module.exports = { add, remove, onHeartbeat, list, status, clientIp, matches };
