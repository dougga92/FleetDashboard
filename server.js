// Fotomentum Fleet Dashboard — ingest API + live status board.
//
// Venues POST aggregate heartbeats to /api/heartbeat (see the EventPhotos
// telemetryService). We keep the latest per venue and serve a live board.
//
// Storage is IN-MEMORY on purpose: the board shows *live* status and every venue
// re-reports ~every 45s, so an App Service restart repopulates within a minute.
// To persist history, swap `fleet` for Azure Table Storage (see README).

const express = require('express');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const APP_VERSION = require('./package.json').version;
const notifier = require('./notifier');   // texts on-call for critical alerts + dark venues
const updater = require('./updater');           // remote "update now" over the heartbeat reply
const mailEvents = require('./mailEvents');     // per-email delivery log from venue heartbeats
const weather = require('./weather');           // weather for each reported night (Open-Meteo history)
const changelog = require('./changelog');       // product changelog.json from blob storage (cached)
const archive = require('./archive');           // every night saved for good (Azure Table Storage)
const lastSeen = require('./lastSeen');         // each venue's latest heartbeat, kept across restarts
const watch = require('./watch');               // missing (stolen/lost) venue laptops: sightings + IPs
const saleHours = require('./saleHours');       // which hour of the night each sale happened (busiest hours)
const settlements = require('./settlements');   // owner-only Settlements & Payouts (records + files)

const app = express();
app.set('trust proxy', true);
app.use(express.json({ limit: '512kb' }));   // room for the per-day history (days[])

// ── Config (all via env; sensible dev defaults) ──────────────────────────────
const INGEST_KEY  = process.env.INGEST_KEY || '';                 // shared venue key; '' = accept any (dev only)
const DASH_USER   = process.env.DASHBOARD_USER || 'admin';
const DASH_PASS   = process.env.DASHBOARD_PASSWORD || '';          // '' = board is open (dev only)
const OFFLINE_AFTER_MS = (Number(process.env.OFFLINE_AFTER_SEC) || 150) * 1000; // stale => "offline"
// The shared wildcard license every box started on; each venue is moving to its own.
const WILDCARD_LICENSE = (process.env.WILDCARD_LICENSE || 'Fotomentum Fleet').trim().toLowerCase();
// The "S" (server) dot on a venue card goes red once its last heartbeat is older
// than this. Measured from when THIS dashboard received the heartbeat, not the
// venue's own sentAt, so a venue PC with a drifting clock can't show a false red.
const SERVER_FRESH_MS = (Number(process.env.SERVER_FRESH_SEC) || 120) * 1000;
const PORT = process.env.PORT || 3000;
// Venues left out of the fleet money totals (their own card still shows their
// sales). Comma-separated, case-insensitive match on the venue name. Default:
// AJ's Waltz Photo, which gives prints/digitals away for toy donations.
const TOTALS_EXCLUDE = (process.env.TOTALS_EXCLUDE ?? 'Waltz Photo').split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
const inTotals = (v) => !TOTALS_EXCLUDE.some(x => String(v.venue || '').toLowerCase().includes(x));
// Venues whose open hours are just first sale → last sale (no 9/10 pm close rule):
// Santa-only venues with their own hours, unlike the ballpark venues where Santa is
// one of many attractions. Comma-separated name match. Default: AJ's Waltz Photo.
const SPAN_HOURS = (process.env.SPAN_HOURS ?? 'Waltz Photo').split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
const spanHours = (v) => SPAN_HOURS.some(x => String(v.venue || '').toLowerCase().includes(x));
// Digital-only venues (no printers at all). Their printer / print-agent alerts
// ("No active printers configured", "Print agent never started") are expected, so
// they're dropped at ingest: not shown on the board, never texted. Comma-separated,
// case-insensitive match on the venue name. Default: California.
const DIGITAL_ONLY = (process.env.DIGITAL_ONLY ?? 'California').split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
const PRINT_ALERT_KEYS = new Set(['printers', 'printAgent']);
const isDigitalOnly = (v) => DIGITAL_ONLY.some(x => String(v.venue || '').toLowerCase().includes(x));

// Sales tax. Venue prices INCLUDE tax (Doug), so `revenue` is what customers paid.
// A venue sends its own rate as top-level `taxRate` (percent, e.g. 7 or 8.25) and,
// when it can, the actual tax dollars as `tax` next to each `revenue` (today,
// eventTotals, days[]). Prefer `tax`; else back it out of the rate:
// tax = revenue − revenue ÷ (1 + rate/100). null = this venue doesn't report tax yet.
// Same rule as taxOf() in public/app.js.
function taxOf(rec, v) {
  if (!rec) return null;
  if (rec.tax != null && Number.isFinite(Number(rec.tax))) return Number(rec.tax);
  const rate = Number(v && v.taxRate);
  if (v && v.taxRate != null && Number.isFinite(rate) && rate >= 0) {
    const gross = Number(rec.revenue) || 0;
    return gross - gross / (1 + rate / 100);
  }
  return null;
}
const round2 = (n) => Math.round(n * 100) / 100;

// Latest heartbeat per venue, keyed by machineId (stable per box) then venue name.
const fleet = new Map();
const venueKey = (p) => p.machineId || p.venue || 'unknown';
lastSeen.restore(fleet);   // offline venues keep their cards after a restart

const countOf = (n) => Math.max(0, Math.floor(Number(n) || 0));

// The last sale's amount. Venues send only lastSaleAt, so the amount is worked out here:
// today's orders and total (incl. tax) went up since the previous heartbeat -> that jump
// is the last sale ({ orders, amount, at }; orders > 1 when several fell between two
// heartbeats). Kept until the next one, across nights and (via lastSeen) restarts.
function lastSaleOf(prev, p) {
  const was = prev && prev.today, now = p.today;
  if (was && now && was.date === now.date && countOf(now.orders) > countOf(was.orders)) {
    return { orders: countOf(now.orders) - countOf(was.orders),
             amount: round2((Number(now.revenue) || 0) - (Number(was.revenue) || 0)), at: Date.now() };
  }
  return prev ? prev.lastSale || null : null;
}

// ── Ingest: venues POST here ─────────────────────────────────────────────────
app.post('/api/heartbeat', (req, res) => {
  if (INGEST_KEY && req.get('x-venue-key') !== INGEST_KEY) {
    return res.status(401).json({ error: 'invalid venue key' });
  }
  const p = req.body || {};
  if (!p.machineId && !p.venue) return res.status(400).json({ error: 'missing venue identity' });
  const digitalOnly = isDigitalOnly(p);
  const alerts = digitalOnly && Array.isArray(p.alerts) ? p.alerts.filter(a => !(a && PRINT_ALERT_KEYS.has(a.key))) : p.alerts;
  const lastSale = lastSaleOf(fleet.get(venueKey(p)), p);
  fleet.set(venueKey(p), { ...p, alerts, digitalOnly, ...(lastSale ? { lastSale } : {}), receivedAt: Date.now() });
  lastSeen.save(venueKey(p), fleet.get(venueKey(p)));
  const update = updater.onHeartbeat(venueKey(p), p);   // only while an update is pending for this venue
  res.json(update ? { ok: true, update } : { ok: true });
  saveNights(p);
  saleHours.onHeartbeat(venueKey(p), p);
  const found = watch.onHeartbeat(p, watch.clientIp(req));   // a laptop marked missing just checked in
  if (found.length) notifier.sendText(found).catch(e => console.error('[watch] text failed:', e.message));
  notifier.check(fleet).catch(e => console.error('[alerts]', e));   // new critical alerts text right away
});

// ── Dashboard auth (HTTP Basic; open if no password set) ─────────────────────
function dashAuth(req, res, next) {
  if (!DASH_PASS) return next();
  const [, b64] = (req.get('authorization') || '').split(' ');
  const [u, pw] = Buffer.from(b64 || '', 'base64').toString().split(':');
  if (u === DASH_USER && pw === DASH_PASS) return next();
  res.set('WWW-Authenticate', 'Basic realm="Fotomentum Fleet"').status(401).send('Authentication required.');
}

// ── Fleet snapshot for the board ─────────────────────────────────────────────
app.get('/api/fleet', dashAuth, (_req, res) => {
  const now = Date.now();
  const venues = [...fleet.values()]
    .map(({ days, ...v }) => {           // days[] is served by /api/history, not every 10 s poll
      const ageSec = Math.round((now - v.receivedAt) / 1000);
      // Emails across every date the venue reports (days[]: up to its last 120 days).
      const dd = Array.isArray(days) ? days : [];
      const allEmails = dd.length ? dd.reduce((t, d) => t + countOf(d && d.emails), 0) : null;
      const emailsSince = dd.reduce((m, d) => (d && d.date && (!m || d.date < m) ? d.date : m), null);
      return { ...v, ageSec, inTotals: inTotals(v), spanHours: spanHours(v), allEmails, emailsSince, dayCount: dd.length, online: (now - v.receivedAt) < OFFLINE_AFTER_MS,
               serverFresh: (now - v.receivedAt) <= SERVER_FRESH_MS,
               remoteUpdate: updater.statusFor(venueKey(v), now), canUpdate: updater.eligible(v),
               hours: notifier.venueHours(v, now) };
    })
    .sort((a, b) => String(a.venue || '').localeCompare(String(b.venue || '')));

  const sum = (f, list = venues) => list.reduce((s, v) => s + (Number(f(v)) || 0), 0);
  // Running event totals come from each venue (eventTotals in the heartbeat).
  // Demo / test-print events are left out of the combined total.
  const isDemo = (v) => /\(DEMO\)/i.test(v.event || '');
  const counted = venues.filter(v => v.inTotals);
  const withEvent = counted.filter(v => v.eventTotals && !isDemo(v));

  // Emails sent today (`emails`, one per send-API call). Stale (offline) venues and
  // older builds that don't send the fields count as 0: a box that went quiet
  // keeps its last "today", which may be yesterday's by now. Each venue reports
  // its OWN local "today", so across US time zones the sum is an approximation.
  const reporting = venues.filter(v => v.online);
  const todayEmails    = sum(v => countOf(v.today && v.today.emails), reporting);
  // Emails for each venue's current event (all days, eventTotals.emails), every
  // venue: emails are real sends whatever the money totals leave out.
  const withEventAll = venues.filter(v => v.eventTotals);
  const eventEmails  = sum(v => countOf(v.eventTotals.emails), withEventAll);
  // Every date added together: each venue's days[] sum, but never less than its
  // current-event count (days[] only counts the email_sends log, which venues
  // started keeping after some event emails had already gone out).
  const allEmails = sum(v => Math.max(v.allEmails || 0, countOf(v.eventTotals && v.eventTotals.emails)));
  const allEmailsSince = venues.reduce((m, v) => (v.emailsSince && (!m || v.emailsSince < m) ? v.emailsSince : m), null);

  // Fleet tax: venues that don't report tax yet count with tax in (listed in taxMissing).
  const taxSum = (pick, list) => round2(list.reduce((t, v) => t + (taxOf(pick(v), v) || 0), 0));
  // "Today" = the fleet's newest venue date. A venue still reporting an older date
  // (offline since last night) is last night's numbers: left out of today's money.
  const dateOf = (v) => (v.today && /^\d{4}-\d{2}-\d{2}$/.test(v.today.date || '') ? v.today.date : null);
  const newest = venues.map(dateOf).filter(Boolean).sort().pop() || null;
  const countedToday = counted.filter(v => v.online || !newest || !dateOf(v) || dateOf(v) === newest);   // online out west late = its own today
  const todayTax = taxSum(v => v.today, countedToday);
  const todayRevenue = round2(sum(v => v.today && v.today.revenue, countedToday));
  // Venues that stopped reporting (off-season, a stolen or replaced PC) still count in
  // "All events to date": their last event, added up from the saved nights.
  const gone = savedEventTotals();
  const eventRevenue = round2(sum(v => v.eventTotals.revenue, withEvent) + sum(g => g.revenue, gone));
  const eventTax = round2(taxSum(v => v.eventTotals, withEvent) + gone.reduce((t, g) => t + g.tax, 0));
  // License + off-site backup health (heartbeat `license` / `backup`, EventPhotos 1.6.1+).
  // Both are optional and may be null on a venue error: anything missing counts as unknown.
  const lic = (v) => (v.license && typeof v.license === 'object' ? v.license : null);
  const bk  = (v) => (v.backup && typeof v.backup === 'object' ? v.backup : null);
  const daysLeft = (l) => (l && l.daysLeft != null && Number.isFinite(Number(l.daysLeft)) ? Number(l.daysLeft) : null);
  const licExpired = (l) => !!l && (l.state === 'invalid' || (daysLeft(l) !== null && daysLeft(l) < 0));
  const live = venues.filter(v => !v.saved);
  const health = {
    licensesExpiringSoon: live.filter(v => { const l = lic(v); return l && l.state === 'valid' && !licExpired(l) && daysLeft(l) !== null && daysLeft(l) <= 30; }).length,
    licensesExpired:      live.filter(v => licExpired(lic(v))).length,
    onWildcard:           live.filter(v => { const l = lic(v); return l && typeof l.venue === 'string' && l.venue.trim().toLowerCase() === WILDCARD_LICENSE; }).length,
    licensesUnknown:      live.filter(v => !lic(v)).length,
    backupsMissing:       reporting.filter(v => { const b = bk(v); return !b || b.configured !== true; }).length,
    backupsStale:         live.filter(v => { const b = bk(v); return b && b.configured === true && b.ok === true && Number(b.ageHours) >= 48; }).length,
    backupsFailed:        live.filter(v => { const b = bk(v); return b && b.configured === true && b.ok === false; }).length,
  };
  res.json({
    venues,
    summary: {
      total:        venues.length,
      online:       venues.filter(v => v.online).length,
      offline:      venues.filter(v => !v.online).length,
      todayRevenue,                                   // what customers paid (tax included)
      todayTax,
      todayNet:     round2(todayRevenue - todayTax),  // true revenue, before tax
      todayOrders:  sum(v => v.today && v.today.orders, countedToday),
      excluded:     venues.filter(v => !v.inTotals).map(v => v.venue),
      eventRevenue,
      eventTax,
      eventNet:      round2(eventRevenue - eventTax),
      taxMissing:    countedToday.filter(v => taxOf(v.today, v) === null).map(v => v.venue),
      todayDate:     newest,
      notToday:      counted.filter(v => !countedToday.includes(v)).map(v => v.venue),   // last report is an older date
      eventOrders:   sum(v => v.eventTotals.orders, withEvent) + sum(g => g.orders, gone),
      eventVenues:   withEvent.length + gone.length,
      notReporting:  gone.map(g => g.venue),                // saved venues counted in the event totals
      todayEmails,
      eventEmails,
      allEmails,
      allEmailsSince,
      eventEmailVenues: withEventAll.length,
      ...health,
    },
    offlineAfterSec: OFFLINE_AFTER_MS / 1000,
    generatedAt: new Date().toISOString(),
    dashboardVersion: APP_VERSION,
    remoteUpdateMin: updater.MIN_VERSION,
    notifier: notifier.status(),
    watch: watch.list(), watchStatus: watch.status(),
  });
});

// ── Past days ────────────────────────────────────────────────────────────────
// Venues send `days`: their own per-day totals (one row per local date with any
// activity, newest first, today included). The board fetches it about once a
// minute for the date picker and the night-by-night charts. Nothing is stored
// here beyond the latest heartbeat: the venue's database is the record, and it
// resends the list every heartbeat, so a restart loses nothing once venues report.
const MAX_DAYS = 120;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
app.get('/api/changelog', dashAuth, async (_req, res) => {
  const c = await changelog.get();
  res.status(c.ok ? 200 : 502).json(c);
});
app.get('/api/mail', dashAuth, (_req, res) => res.json(mailEvents.snapshot(Date.now(), [...fleet.values()])));

// The nights a venue sends now: days[] plus the fresher `today` (same date wins).
function sentNights(v) {
  const todayDate = v.today && DATE_RE.test(v.today.date || '') ? v.today.date : null;
  const days = (Array.isArray(v.days) ? v.days : []).filter(d => d && DATE_RE.test(d.date || '')).slice(0, MAX_DAYS);
  const rows = todayDate ? [{ ...(days.find(d => d.date === todayDate) || {}), ...v.today, date: todayDate }].concat(days.filter(d => d.date !== todayDate)) : days;
  return { todayDate, days, rows };
}
// Every heartbeat: save new/changed nights (with their weather) to the archive.
function saveNights(p) {
  const { rows } = sentNights(p);
  const wx = weather.nightsFor(p, rows.map(d => d.date));   // also keeps the weather fetched while nobody watches
  archive.saveVenue(venueKey(p), p, rows, wx || {});
}

// Saved nights and venue identity. A venue is matched to its saved nights by key
// (machineId) AND by name, so a replaced PC (new machineId, same venue name) still
// shows the old PC's nights. Saved venues that aren't reporting now (off-season,
// retired, or an old PC) come back as `saved` venues: one per venue name.
const nameOf = (s) => String(s || '').trim().toLowerCase();
const stripRec = ({ weather: _w, venueKey: _k, venue: _n, taxRate: _t, savedAt: _s, ...d }) => d;
function savedGroups() {
  const liveKeys = new Set([...fleet.keys()].map(String));
  const liveNames = new Set([...fleet.values()].map(v => nameOf(v.venue)));
  const byName = new Map();   // name -> saved keys not reporting now
  for (const sv of archive.venues()) {
    if (liveKeys.has(String(sv.key))) continue;
    const n = nameOf(sv.venue);
    if (!byName.has(n)) byName.set(n, []);
    byName.get(n).push(sv);
  }
  return { byName, liveNames };
}
// "All events to date" for saved venues not reporting now (and not excluded): each
// one's last event (newest night with an event name), summed from its saved nights.
function savedEventTotals() {
  const { byName, liveNames } = savedGroups();
  const out = [];
  for (const [n, list] of byName) {
    if (liveNames.has(n)) continue;
    const venue = list[0].venue;
    if (!inTotals({ venue })) continue;
    const nights = savedNights([...list].sort((a, b) => String(b.last).localeCompare(String(a.last))).map(x => x.key));
    const ev = (nights.find(r => r.event) || {}).event;
    if (!ev || /\(DEMO\)/i.test(ev)) continue;
    const rows = nights.filter(r => r.event === ev);
    const rate = { taxRate: list[0].taxRate };
    const t = { venue, event: ev, orders: 0, revenue: 0, tax: 0 };
    for (const r of rows) { t.orders += Number(r.orders) || 0; t.revenue += Number(r.revenue) || 0; t.tax += taxOf(r, rate) || 0; }
    if (t.orders || t.revenue) out.push(t);
  }
  return out;
}
// Saved nights for these keys, merged by date (first key wins), newest first.
function savedNights(keys) {
  const m = new Map();
  for (const k of keys) for (const r of archive.nightsOf(k)) if (!m.has(r.date)) m.set(r.date, r);
  return [...m.values()].sort((a, b) => b.date.localeCompare(a.date));
}

// Busiest hours: every venue's sales by hour of the night (see saleHours.js).
app.get('/api/hours', dashAuth, (_req, res) => res.json({ venues: saleHours.snapshot(), status: saleHours.status() }));

app.get('/api/history', dashAuth, (_req, res) => {
  const { byName, liveNames } = savedGroups();
  const venues = [...fleet.values()].map(v => {
    const { todayDate, days: sent } = sentNights(v);
    // Saved nights: this PC's, then any old PC's under the same venue name.
    const saved = savedNights([venueKey(v), ...(byName.get(nameOf(v.venue)) || []).map(x => x.key)]);
    // Add saved nights the venue no longer sends (older than its ~120-day window, or a replaced PC).
    const have = new Set(sent.map(d => d.date).concat(todayDate ? [todayDate] : []));
    // Venues send families (groups) for today only: past nights get theirs from the archive.
    const savedBy = new Map(saved.map(r => [r.date, r]));
    const withGroups = (d) => d.groups || !(savedBy.get(d.date) || {}).groups ? d : { ...d, groups: savedBy.get(d.date).groups };
    const days = sent.map(withGroups).concat(saved.filter(r => !have.has(r.date)).map(stripRec))
      .sort((a, b) => b.date.localeCompare(a.date));
    const dates = [...have];
    // weather: date -> open-hours summary (null = venue sends no weather place; {} = still loading);
    // saved weather fills nights older than the lookup window (92 days).
    const live = weather.nightsFor(v, dates);
    const wx = { ...Object.fromEntries(saved.filter(r => r.weather).map(r => [r.date, r.weather])), ...(live || {}) };
    return { key: venueKey(v), venue: v.venue, todayDate, days, savedNights: saved.length,
      weatherPlace: weather.placeOf(v), weather: live === null && !Object.keys(wx).length ? null : wx, weatherError: weather.errorFor(v) };
  });
  // Venues with saved nights that aren't reporting now: their nights only (no live card).
  const saved = [...byName].filter(([n]) => !liveNames.has(n)).map(([, list]) => {
    const nights = savedNights(list.sort((a, b) => String(b.last).localeCompare(String(a.last))).map(x => x.key));
    const venue = list[0].venue;
    return { key: 'saved:' + nameOf(venue), venue, saved: true, inTotals: inTotals({ venue }), spanHours: spanHours({ venue }), taxRate: list[0].taxRate,
      lastDate: nights[0] ? nights[0].date : null, event: (nights[0] || {}).event || '', todayDate: null,
      days: nights.map(stripRec), savedNights: nights.length,
      weather: Object.fromEntries(nights.filter(r => r.weather).map(r => [r.date, r.weather])) };
  }).filter(v => v.days.length);
  res.json({ venues, saved, archive: archive.status(), lastSeen: lastSeen.status(), generatedAt: new Date().toISOString() });
});

// Every night, every venue, as a spreadsheet (CSV): saved nights plus whatever venues
// are sending now (newest wins), so it's complete even before the archive has it.
app.get('/api/export.csv', dashAuth, (_req, res) => {
  const rows = new Map();   // venue name|date -> row
  const add = (venue, d, taxRate, wx) => rows.set(nameOf(venue) + '|' + d.date, { venue, d, taxRate, wx });
  for (const r of archive.all()) add(r.venue || r.venueKey, r, r.taxRate, r.weather);
  for (const v of fleet.values()) {
    const { rows: sent } = sentNights(v);
    const wx = weather.nightsFor(v, sent.map(d => d.date)) || {};
    for (const d of sent) { const old = rows.get(nameOf(v.venue) + '|' + d.date); add(v.venue, !d.groups && old && old.d.groups ? { ...d, groups: old.d.groups } : d, v.taxRate ?? (old && old.taxRate), wx[d.date] || (old && old.wx)); }
  }
  const cell = (x) => { const t = x == null ? '' : String(x); return /[",\n]/.test(t) ? '"' + t.replace(/"/g, '""') + '"' : t; };
  const head = ['Venue', 'Date', 'Weekday', 'Event', 'Orders', 'Sales (no tax)', 'Tax', 'Paid (incl. tax)', 'Photos', 'Emails',
    'Package orders', 'A la carte orders', 'Packages', 'Prints', 'Digitals', 'Upsell items', 'Upsell $',
    'Families (est.)', 'Families bought', 'Families bought %', 'Photos per family',
    'Weather', 'Low F', 'High F', 'Rain in', 'Wind mph', 'Rough night', 'Why'];
  const out = [head.join(',')];
  const sorted = [...rows.values()].sort((a, b) => a.d.date.localeCompare(b.d.date) || String(a.venue).localeCompare(String(b.venue)));
  for (const { venue, d, taxRate, wx } of sorted) {
    const paid = Number(d.revenue) || 0, tax = taxOf(d, { taxRate });
    const s = d.sales || d.salesMix || {}, o = s.orders || {};
    const list = (a, k) => Array.isArray(a) ? a.map(x => `${x.name || x.size} x${x[k]}`).join('; ') : '';
    const w = wx || {};
    out.push([venue, d.date, new Date(d.date + 'T12:00:00Z').toLocaleDateString('en-US', { weekday: 'short', timeZone: 'UTC' }), d.event || '',
      Number(d.orders) || 0, tax == null ? '' : round2(paid - tax), tax == null ? '' : round2(tax), round2(paid), Number(d.photos) || 0, Number(d.emails) || 0,
      o.packages ?? '', o.alaCarte ?? '', list(s.packages, 'count'), list(s.prints, 'qty'), s.digitals ?? '',
      s.addOns ? s.addOns.items ?? '' : '', s.addOns ? s.addOns.amount ?? '' : '',
      ...(g => g ? [Math.round(g.estimated), g.sold ?? '', g.soldPct != null ? Math.round(g.soldPct * 10) / 10 : '', g.photosPerGroup != null ? Math.round(g.photosPerGroup * 10) / 10 : ''] : ['', '', '', ''])(d.groups && Number(d.groups.estimated) > 0 ? d.groups : null),
      w.label || '', w.loF ?? '', w.hiF ?? '', w.precipIn ?? '', w.windMph ?? '', wx ? (w.rough ? 'yes' : 'no') : '', w.why || ''].map(cell).join(','));
  }
  const day = new Date().toISOString().slice(0, 10);
  res.set('Content-Type', 'text/csv; charset=utf-8').set('Content-Disposition', `attachment; filename="fleet-nights-${day}.csv"`);
  res.send('﻿' + out.join('\r\n') + '\r\n');   // BOM: Excel reads it as UTF-8
});

// ── Static board ─────────────────────────────────────────────────────────────
app.get('/', dashAuth, (_req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));
// Sale sounds: sounds/sale-small.mp3 (a sale under BIG_SALE, default $100) and
// sounds/sale-big.mp3 ($100 or more); a missing file falls back to the built-in
// chime. Licensed audio (Epidemic Sound), so gitignored (public repo), deployed
// with the zip, and only served behind the board password.
const SOUNDS = { small: 'sale-small.mp3', big: 'sale-big.mp3' };
const soundPath = (k) => path.join(__dirname, 'sounds', SOUNDS[k]);
const BIG_SALE = Number(process.env.BIG_SALE) > 0 ? Number(process.env.BIG_SALE) : 100;
app.get('/api/sale-sound', dashAuth, (_req, res) => {
  res.json({ small: fs.existsSync(soundPath('small')), big: fs.existsSync(soundPath('big')), bigSale: BIG_SALE });
});
app.get('/api/sale-sound/:kind.mp3', dashAuth, (req, res) => {
  if (!SOUNDS[req.params.kind] || !fs.existsSync(soundPath(req.params.kind))) return res.status(404).end();
  res.set('Cache-Control', 'private, max-age=3600').type('audio/mpeg').sendFile(soundPath(req.params.kind));
});
// RustDesk IDs per venue: private/rustdesk.json (gitignored, public repo;
// deployed in the zip like the sound), only behind the board password.
// [{ match: "<venue name substring>", note?, machines: [{ label, id, note? }] }]
const RUSTDESK_FILE = path.join(__dirname, 'private', 'rustdesk.json');
app.get('/api/rustdesk', dashAuth, (_req, res) => {
  res.set('Cache-Control', 'no-store');
  try { res.json(JSON.parse(fs.readFileSync(RUSTDESK_FILE, 'utf8'))); }
  catch { res.json([]); }
});
// ── Settlements & Payouts (owner-only: its own password, not the board's) ────
// The board password may be shared (venue staff, AJ); settlements are Doug's money.
// SETTLEMENTS_PASSWORD unset = page off (open only in dev, when the board is open too).
// Its own path (/settlements/) and realm, so the browser keeps the two logins apart.
const OWNER_USER = process.env.SETTLEMENTS_USER || 'owner';
const OWNER_PASS = process.env.SETTLEMENTS_PASSWORD || '';
const same = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); };
function ownerAuth(req, res, next) {
  res.set({ 'Cache-Control': 'private, no-store', 'X-Robots-Tag': 'noindex' });
  if (!OWNER_PASS) {
    if (!DASH_PASS) return next();
    return res.status(503).send('Settlements are off: set the SETTLEMENTS_PASSWORD app setting.');
  }
  const [, b64] = (req.get('authorization') || '').split(' ');
  const raw = Buffer.from(b64 || '', 'base64').toString();
  const i = raw.indexOf(':');
  if (i > 0 && same(raw.slice(0, i), OWNER_USER) && same(raw.slice(i + 1), OWNER_PASS)) return next();
  res.set('WWW-Authenticate', 'Basic realm="Fotomentum Settlements"').status(401).send('Authentication required.');
}
// Changes need this header: a cross-site form or image can't send it (no CSRF).
const ownerWrite = (req, res, next) => req.get('x-settlements') === '1' ? next() : res.status(403).json({ ok: false, error: 'missing x-settlements header' });
const fail = (res, e, code = 400) => { settlements.setError(e.message); res.status(code).json({ ok: false, error: e.message }); };

app.get('/settlements', (req, res, next) => (req.originalUrl.split('?')[0] === '/settlements' ? res.redirect(301, '/settlements/') : next()));
app.get('/settlements/', ownerAuth, (_req, res) => res.sendFile(path.join(__dirname, 'public', 'settlements.html')));
app.get('/settlements/api/list', ownerAuth, async (_req, res) => {
  try {
    const names = new Set([...fleet.values()].map(v => String(v.venue || '').split(' - ')[0].trim()).filter(Boolean));
    res.json({ ok: true, settlements: await settlements.list(), venues: [...names].sort(), storage: settlements.status() });
  } catch (e) { fail(res, e, 502); }
});
app.post('/settlements/api/settlements', ownerAuth, ownerWrite, async (req, res) => {
  try { res.json({ ok: true, settlement: await settlements.create(req.body) }); } catch (e) { fail(res, e); }
});
app.put('/settlements/api/settlements/:id', ownerAuth, ownerWrite, async (req, res) => {
  try {
    const r = await settlements.update(req.params.id, req.body);
    r ? res.json({ ok: true, settlement: r }) : res.status(404).json({ ok: false, error: 'not found' });
  } catch (e) { fail(res, e); }
});
app.delete('/settlements/api/settlements/:id', ownerAuth, ownerWrite, async (req, res) => {
  try { res.json({ ok: await settlements.remove(req.params.id) }); } catch (e) { fail(res, e, 502); }
});
// Upload one file: raw body, ?venue=&name=, Content-Type = the file's type.
app.post('/settlements/api/upload', ownerAuth, ownerWrite, express.raw({ type: () => true, limit: settlements.MAX_UPLOAD }), async (req, res) => {
  try {
    if (!Buffer.isBuffer(req.body) || !req.body.length) throw new Error('empty file');
    res.json({ ok: true, file: await settlements.upload(req.query.venue, req.query.name, req.body, String(req.get('content-type') || '').split(';')[0].trim()) });
  } catch (e) { fail(res, e, /storage|ECONN|fetch failed|token|credential/i.test(e.message) ? 502 : 400); }
});
app.get('/settlements/api/files', ownerAuth, async (req, res) => {
  try { res.json({ ok: true, files: await settlements.files(req.query.venue) }); } catch (e) { fail(res, e, 502); }
});
app.get('/settlements/api/file', ownerAuth, async (req, res) => {
  try { await settlements.send(String(req.query.path || ''), res, req.query.download === '1'); }
  catch (e) { settlements.setError(e.message); if (!res.headersSent) res.status(502).send('storage error: ' + e.message); }
});

app.use('/assets', express.static(path.join(__dirname, 'public')));
app.get('/healthz', (_req, res) => res.json({ ok: true, venues: fleet.size }));

// Dark venues send nothing, so check on a timer too. (On the Free plan the app
// stays awake only while venues keep posting; see README, Alerts.)
setInterval(() => notifier.check(fleet).catch(e => console.error('[alerts]', e)), 30e3).unref();
// Test text to the on-call numbers, from the board's Alerts tile.
app.post('/api/alerts/test', dashAuth, async (_req, res) => {
  if (!notifier.enabled()) return res.status(400).json({ ok: false, error: 'Twilio not set up: set TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, TWILIO_FROM and ALERT_TO.' });
  await notifier.sendText(['Fotomentum Fleet: test text. Alerts for critical trouble and offline venues will come to this number.']);
  const last = notifier.status().recent[0];
  res.status(last && last.ok ? 200 : 502).json({ ok: !!(last && last.ok), error: last && last.error });
});

// Missing laptops: mark a venue missing / stop watching it (JSON only, like updates).
// Venue name from the board's list; its known machineIds are added so a renamed
// venue on the same PC still matches.
app.post('/api/watch', dashAuth, async (req, res) => {
  if (!req.is('application/json')) return res.status(415).json({ ok: false, error: 'JSON only' });
  try {
    const venue = String((req.body && req.body.venue) || '').trim();
    const ids = [...fleet.entries()].filter(([, v]) => watch.matches({ match: nameOf(venue), machineIds: [] }, v)).map(([, v]) => v.machineId).filter(Boolean);
    const w = await watch.add(venue, ids, req.body && req.body.note);
    res.json({ ok: true, id: w.id, watch: watch.list() });
  } catch (e) { res.status(400).json({ ok: false, error: e.message }); }
});
app.delete('/api/watch/:id', dashAuth, async (req, res) => {
  if (!req.is('application/json')) return res.status(415).json({ ok: false, error: 'JSON only' });
  res.json({ ok: await watch.remove(req.params.id), watch: watch.list() });
});

// Remote update: the board's version pill → confirm. JSON body only (a cross-site
// form can't send JSON without a preflight, so the board password can't be ridden).
app.post('/api/update/:key', dashAuth, (req, res) => {
  if (!req.is('application/json')) return res.status(415).json({ ok: false, error: 'JSON only' });
  const v = fleet.get(req.params.key);
  if (!v) return res.status(404).json({ ok: false, error: 'Unknown venue' });
  if (Date.now() - v.receivedAt >= OFFLINE_AFTER_MS) return res.status(409).json({ ok: false, error: 'Venue is offline' });
  if (!updater.eligible(v)) return res.status(409).json({ ok: false, error: `Needs EventPhotos ${updater.MIN_VERSION}+ (Pull-Update it by hand once)` });
  try {
    const cmd = updater.issue(req.params.key, v, req.body && req.body.target);
    console.log(`[update] ${v.venue}: issued ${cmd.id} target ${cmd.target || 'main HEAD'} (from ${cmd.fromVersion} ${cmd.fromCommit || ''})`);
    res.json({ ok: true, update: updater.statusFor(req.params.key) });
  } catch (e) { res.status(400).json({ ok: false, error: e.message }); }
});
app.delete('/api/update/:key', dashAuth, (req, res) => {
  if (!req.is('application/json')) return res.status(415).json({ ok: false, error: 'JSON only' });
  res.json({ ok: updater.cancel(req.params.key) });
});

app.listen(PORT, () => console.log(`Fotomentum Fleet Dashboard listening on :${PORT}`));
