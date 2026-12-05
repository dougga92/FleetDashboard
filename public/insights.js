// Insights on top of the sales reports (loaded after app.js and report.js; uses
// their helpers). Everything here is worked out in the browser from the nights
// the board already has (/api/history).
//
// ── Sales per open hour ──
// Sales ÷ hours the venue was open, so a venue open 4–11 pm doesn't look better
// than one open 5–9 just for staying open longer. A night's hours come from:
//   1. the venue schedule saved with that night (heartbeat `operating`, archived);
//   2. the hours its weather was summarised over (also from the schedule, at the time);
//   3. the venue's schedule today (the server's venueHours), else 5–10 pm.
// 2 and 3 are "assumed": the report says so.
const DEFAULT_OPEN = [17, 22];
const validOpen = (h) => Array.isArray(h) && h.length === 2 && Number.isFinite(Number(h[0])) && Number.isFinite(Number(h[1])) && Number(h[1]) > Number(h[0]);
// The live night counts only the hours gone by so far (venue-local clock).
function venueHourNow(v) {
  try {
    const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: (v.hours && v.hours.tz) || undefined, hour: 'numeric', minute: 'numeric', hourCycle: 'h23' })
      .formatToParts(new Date()).map(x => [x.type, x.value]));
    return (Number(p.hour) % 24) + Number(p.minute) / 60;
  } catch { const d = new Date(); return d.getHours() + d.getMinutes() / 60; }
}
function openHours(v, d) {
  let h, known = false;
  const w = wxOf(v, d.date);
  const live = !v.saved && d.date === liveDate(v);
  if (validOpen(d.hours)) { h = d.hours; known = true; }
  else if (live && v.hours && v.hours.source === 'venue' && validOpen(v.hours.today)) { h = v.hours.today; known = true; }
  else if (w && validOpen(w.hours)) h = w.hours;
  else h = v.hours && validOpen(v.hours.today) ? v.hours.today : DEFAULT_OPEN;
  h = h.map(Number);
  const full = h[1] - h[0];
  return { open: live ? Math.max(0, Math.min(full, venueHourNow(v) - h[0])) : full, openKnown: known, openFull: full };
}
const perHour = (net, hrs) => (hrs > 0 ? net / hrs : null);
const perHourText = (net, hrs) => { const x = perHour(net, hrs); return x == null ? '—' : '$' + Math.round(x).toLocaleString() + '/h'; };
const hrsText = (h) => (Math.round(h * 10) / 10).toLocaleString() + ' h';
function perHourSub(nights) {
  const hrs = nights.reduce((s, d) => s + d.open, 0);
  if (!nights.length) return 'no nights';
  const guessed = nights.filter(d => !d.openKnown).length;
  return `${hrsText(hrs)} open${nights.length > 1 ? ` · ${plural(nights.length, 'night')}` : ''}` +
    (guessed ? ` · <span title="No schedule saved for ${guessed === nights.length ? 'these nights' : guessed + ' of these nights'}: hours taken from the venue's current schedule (or 5–10 pm)">${guessed === nights.length ? 'hours assumed' : guessed + ' assumed'}</span>` : '');
}

// Compare venues: sales per open hour for the night shown (tonight: hours so far)
// or, live, for each venue's current event.
CHARTS.splice(3, 0, {
  title: () => 'Sales per open hour, ' + (viewDate ? dayName(viewDate) : 'this event'),
  val: v => {
    if (v.saved) return null;
    const n = venueNights(v).filter(d => viewDate ? d.date === viewDate : v.event && d.event === v.event);
    const hrs = n.reduce((s, d) => s + d.open, 0);
    return hrs > 0 && n.some(d => d.orders > 0) ? n.reduce((s, d) => s + d.net, 0) / hrs : null;
  },
  fmt: n => '$' + Math.round(n).toLocaleString() + '/h',
});

// ── Records ──
// Best nights ever (every saved night, every season), longest run of nights with a
// sale, best night of the week. A venue whose live night has passed its best shows
// "🏆 Best night ever" on its card; the fleet's on the Today's sales tile. A record
// needs at least MIN_RECORD_NIGHTS earlier nights with a sale, so a new venue's
// second night isn't a "record".
const MIN_RECORD_NIGHTS = 3;
const sold = (nights) => nights.filter(d => d.orders > 0);
const bestBy = (list, f) => list.reduce((b, d) => (f(d) != null && (!b || f(d) > f(b)) ? d : b), null);
function recordsOf(nights) {
  const s = sold(nights);
  let run = 0, best = 0, end = null;
  for (const d of nights) {   // oldest first; a night open with no sale ends the run
    run = d.orders > 0 ? run + 1 : 0;
    if (run > best) { best = run; end = d.date; }
  }
  const wd = Array.from({ length: 7 }, () => ({ net: 0, n: 0 }));
  for (const d of s) { if (d.live) continue; const i = dateObj(d.date).getDay(); wd[i].net += d.net; wd[i].n++; }
  const names = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
  const bestWd = wd.map((x, i) => ({ i, avg: x.n >= 2 ? x.net / x.n : null, n: x.n })).filter(x => x.avg != null).sort((a, b) => b.avg - a.avg)[0];
  return {
    sales: bestBy(s, d => d.net), orders: bestBy(s, d => d.orders),
    hour: bestBy(s.filter(d => !d.live), d => perHour(d.net, d.open)),
    streak: best, streakEnd: end, weekday: bestWd ? { name: names[bestWd.i], avg: bestWd.avg, n: bestWd.n } : null,
  };
}
// Is the live night a new record? → { prev } (the earlier best night) | null
function liveRecord(nights) {
  const live = nights.find(d => d.live);
  const before = sold(nights.filter(d => !d.live));
  if (!live || live.orders <= 0 || before.length < MIN_RECORD_NIGHTS) return null;
  const prev = bestBy(before, d => d.net);
  return live.net > prev.net ? { prev } : null;
}
function recordTag(v) {
  if (v.saved) return '';
  const nights = venueNights(v);
  if (viewDate) {   // a past night: was it (still) the best ever?
    const s = sold(nights);
    const best = bestBy(s, d => d.net);
    return best && best.date === viewDate && s.length > MIN_RECORD_NIGHTS ? '<div class="record-line">🏆 Best night ever</div>' : '';
  }
  const r = liveRecord(nights);
  return r ? `<div class="record-line" title="Best night before tonight: ${esc(dayName(r.prev.date))}, ${esc(money(r.prev.net))}">🏆 Best night ever · beat ${esc(shortDay(r.prev.date))} (${esc(dollars(r.prev.net))})</div>` : '';
}
function fleetRecordNote() {
  const r = liveRecord(fleetNights('all').nights);
  return r ? ` · 🏆 fleet record (beat ${shortDay(r.prev.date)}, ${dollars(r.prev.net)})` : '';
}
function recordsSection(nights, per) {
  const r = recordsOf(nights);
  if (!r.sales) return '';
  const night = (d, val, label) => d ? `<button type="button" class="vr-rec" data-day="${d.date}"><span class="tile-label">${label}</span><span class="vr-rec-val">${esc(val)}</span><span class="tile-sub">${esc(dayName(d.date))}${d.live ? ' · live' : ''}</span></button>` : '';
  const cell = (val, label, sub) => `<div class="vr-rec"><span class="tile-label">${label}</span><span class="vr-rec-val">${esc(val)}</span><span class="tile-sub">${esc(sub)}</span></div>`;
  const venues = per ? per.filter(x => counts(x.v)).map(x => ({ v: x.v, best: bestBy(sold(x.nights), d => d.net), n: sold(x.nights).length })).filter(x => x.best).sort((a, b) => b.best.net - a.best.net) : [];
  return `<section class="vr-sec">
    <h3>Records <span class="vr-sub">every night saved${per ? ' · whole fleet' : ''}</span></h3>
    <div class="vr-recs">
      ${night(r.sales, dollars(r.sales.net), 'Best night')}
      ${night(r.orders, plural(r.orders.orders, 'order'), 'Most orders')}
      ${r.hour ? night(r.hour, perHourText(r.hour.net, r.hour.open), 'Best per open hour') : ''}
      ${cell(plural(r.streak, 'night'), 'Longest run of sales', r.streakEnd ? 'ended ' + shortDay(r.streakEnd) : '')}
      ${r.weekday ? cell(r.weekday.name, 'Best night of the week', `avg ${dollars(Math.round(r.weekday.avg))} · ${r.weekday.n} nights`) : ''}
    </div>
    ${venues.length ? `<h4>Each venue's best night</h4><div class="vr-table-wrap"><table class="vr-table vr-venues"><thead><tr><th>Venue</th><th>Night</th><th>Sales</th><th>Orders</th></tr></thead><tbody>
      ${venues.map(x => `<tr data-venue="${esc(keyOf(x.v))}" tabindex="0" title="Open ${esc(x.v.venue)}'s report"><td>${esc(shortName(x.v))}</td><td class="nowrap">${esc(dayName(x.best.date))}${x.best.live ? ' <span class="vr-live">live</span>' : ''}</td><td class="nowrap">${money(x.best.net)}</td><td>${num(x.best.orders)}</td></tr>`).join('')}
    </tbody></table></div>` : ''}
  </section>`;
}

