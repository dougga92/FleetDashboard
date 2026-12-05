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
