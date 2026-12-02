// Product changelog (EventPhotos releases), published as a JSON file in blob
// storage: { count, entries: [{ date, version, summary }] }, newest first.
// Fetched server-side (no browser CORS) and cached for CACHE_MS; a failed refresh
// keeps serving the last good copy. Updating it = re-upload the blob, no redeploy.
const URL_ = process.env.CHANGELOG_URL || 'https://eventphotostorage.blob.core.windows.net/downloads/changelog.json';
const CACHE_MS = 10 * 60 * 1000, RETRY_MS = 60 * 1000, MAX_BYTES = 1024 * 1024, MAX_ROWS = 500;

let cache = null;          // { entries, fetchedAt }
let lastTry = 0, lastError = null, inflight = null;

function clean(json) {
  const list = Array.isArray(json) ? json : json && Array.isArray(json.entries) ? json.entries : null;
  if (!list) throw new Error('no entries[] in changelog.json');
  const str = (x, n) => (x == null ? null : String(x).slice(0, n));
  return list.filter(r => r && typeof r === 'object' && (r.version || r.summary)).slice(0, MAX_ROWS)
    .map(r => ({ date: str(r.date, 40), version: str(r.version, 40), summary: str(r.summary, 2000) }));
}

async function refresh() {
  lastTry = Date.now();
  try {
    const r = await fetch(URL_, { signal: AbortSignal.timeout(10000), headers: { Accept: 'application/json' } });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const text = await r.text();
    if (text.length > MAX_BYTES) throw new Error('changelog.json too large');
    cache = { entries: clean(JSON.parse(text.replace(/^﻿/, ''))), fetchedAt: new Date().toISOString() };
    lastError = null;
  } catch (e) {
    lastError = e.message || String(e);
  }
}

// Returns { ok, entries, fetchedAt, stale?, error? }. Never throws.
async function get() {
  const age = cache ? Date.now() - Date.parse(cache.fetchedAt) : Infinity;
  const due = age > CACHE_MS && Date.now() - lastTry > RETRY_MS;   // failures retry at most once a minute
  if (due) { inflight = inflight || refresh().finally(() => { inflight = null; }); await inflight; }
  if (cache && cache.entries.length) return { ok: true, entries: cache.entries, fetchedAt: cache.fetchedAt, ...(lastError ? { stale: true, error: lastError } : {}) };
  return { ok: false, entries: [], error: lastError || 'changelog.json is empty' };
}

module.exports = { get };
