// Insights on top of the sales reports (loaded after app.js and report.js; uses
// their helpers). Everything here is worked out in the browser from the nights
// the board already has (/api/history).
//
// ── Sales per open hour ──
// Sales ÷ hours the venue was open, so a venue open longer doesn't look better
// just for staying open. Venues have no reliable open/close times, so each night's
// hours are INFERRED from its sales (Doug's rule):
//   • open  = the first sale of the night;
//   • close = 9:00 pm if the last sale was at or before 9:00, else 10:00 pm
//             (a sale after 10 rounds up to the next hour);
//   • no sales = closed: no hours, left out of the per-hour figures.
// The sale times come from (best first):
//   1. the venue's first/last sale times for the night (days[] firstSale/lastSale,
//      venue-local "HH:MM", once venues send them; saved in the archive);
//   2. the hours the board recorded each sale in (saleHours.js, since v1.26.0):
//      open on the hour of the first sale, close by the hour of the last;
//   3. neither: assumed 6–9 pm (most venues open at 6), flagged "assumed".
// Venues flagged spanHours (server SPAN_HOURS, default AJ's Waltz Photo: Santa only,
// his own very different hours) skip the 9/10 pm rule: open = first sale, close =
// last sale. By recorded hour only, both are taken as the middle of their hour.
// Tonight counts up to now, or to the inferred close once that has passed
// (span venues: up to the last sale so far).
// At least half an hour per night, so one late sale can't read as $1,000s an hour.
// "Test Test" orders never count: the venue voids them the instant they're placed.
const ASSUMED_OPEN = [18, 21];
const MIN_OPEN_H = 0.5;
// The live night counts only the time gone by so far (venue-local clock).
function venueHourNow(v) {
  try {
    const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: (v.hours && v.hours.tz) || undefined, hour: 'numeric', minute: 'numeric', hourCycle: 'h23' })
      .formatToParts(new Date()).map(x => [x.type, x.value]));
    return (Number(p.hour) % 24) + Number(p.minute) / 60;
  } catch { const d = new Date(); return d.getHours() + d.getMinutes() / 60; }
}
const clockH = (t) => { const m = /^(\d{1,2}):(\d{2})/.exec(String(t || '')); return m ? Number(m[1]) + Number(m[2]) / 60 : null; };   // "18:42" → 18.7
const closeFor = (last) => (last <= 21 ? 21 : last <= 22 ? 22 : Math.ceil(last));
// First/last sale of a night as hours (18.5 = 6:30 pm), and how they're known.
function saleSpan(v, d) {
  const f = clockH(d.firstSale), l = clockH(d.lastSale);
  if (f != null && l != null && l >= f) return { first: f, last: l, how: 'times' };
  const hrs = hoursOfVenue(v).filter(h => h.date === d.date && h.orders > 0).map(h => h.hour);
  if (hrs.length) return { first: Math.min(...hrs), last: Math.max(...hrs), how: 'hours' };   // last = the hour the last sale fell in
  return null;
}
function openHours(v, d) {
  if (!(d.orders > 0)) return { open: 0, openKnown: true, closed: true };
  const live = !v.saved && d.date === liveDate(v);
  const sp = saleSpan(v, d);
  if (v.spanHours && sp) {   // first sale → last sale, nothing added
    const mid = sp.how === 'hours' ? 0.5 : 0;
    const from = sp.first + mid, to = sp.last + mid;
    return { open: Math.max(MIN_OPEN_H, to - from), openKnown: true, closed: false, openFrom: from, openTo: Math.max(to, from + MIN_OPEN_H), span: true };
  }
  const start = sp ? sp.first : ASSUMED_OPEN[0];
  // By hour only: a sale in the 8 pm hour closes at 9, one in the 9 pm hour at 10.
  let end = !sp ? ASSUMED_OPEN[1] : sp.how === 'times' ? closeFor(sp.last) : sp.last < 21 ? 21 : sp.last < 22 ? 22 : sp.last + 1;
  if (live) end = Math.min(end, Math.max(venueHourNow(v), sp ? sp.last : start));
  return { open: Math.max(MIN_OPEN_H, end - start), openKnown: !!sp, closed: false, openFrom: start, openTo: end };
}
const perHour = (net, hrs) => (hrs > 0 ? net / hrs : null);
const perHourText = (net, hrs) => { const x = perHour(net, hrs); return x == null ? '—' : '$' + Math.round(x).toLocaleString() + '/h'; };
const hrsText = (h) => (Math.round(h * 10) / 10).toLocaleString() + ' h';
function perHourSub(all) {
  const nights = all.filter(d => d.orders > 0);   // no sales = closed
  if (!nights.length) return 'closed (no sales)';
  const hrs = nights.reduce((s, d) => s + d.open, 0);
  const guessed = nights.filter(d => !d.openKnown).length;
  const one = nights.length === 1 && nights[0].openFrom != null ? ` · ${clockText(nights[0].openFrom)}–${clockText(nights[0].openTo)}` : '';
  const span = nights.some(d => d.span) ? ' · first → last sale' : '';
  return `${hrsText(hrs)} open${nights.length > 1 ? ` · ${plural(nights.length, 'night')}` : one}${span}` +
    (guessed ? ` · <span title="No sale times for ${guessed === nights.length ? 'these nights' : guessed + ' of these nights'} yet: assumed 6–9 pm. Hours are first sale → 9 pm (10 pm if any sale after 9)">${guessed === nights.length ? '6–9 pm assumed' : guessed + ' assumed 6–9 pm'}</span>` : '');
}
const clockText = (h) => { const H = Math.floor(h) % 24, M = Math.round((h % 1) * 60); return `${((H + 11) % 12) + 1}${M ? ':' + String(M).padStart(2, '0') : ''}${H < 12 ? 'am' : 'pm'}`; };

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
// Best nights ever (every saved night, every season), most nights in a row with a
// sale, best night of the week. A venue whose live night has passed its best shows
// "🏆 Best night ever" on its card; the fleet's on the Today's sales tile. A record
// needs at least MIN_RECORD_NIGHTS earlier nights with a sale, so a new venue's
// second night isn't a "record".
const MIN_RECORD_NIGHTS = 3;
const sold = (nights) => nights.filter(d => d.orders > 0);
const bestBy = (list, f) => list.reduce((b, d) => (f(d) != null && (!b || f(d) > f(b)) ? d : b), null);
function recordsOf(nights) {
  const s = sold(nights);
  // Most nights in a row with a sale: back-to-back calendar days (a night with no
  // sales counts as closed, so a missing day ends the run).
  let run = 0, best = 0, end = null, prev = null;
  for (const d of s) {   // oldest first
    run = prev && (dateObj(d.date) - dateObj(prev)) / 864e5 === 1 ? run + 1 : 1;
    prev = d.date;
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
// Best night, under Sales today: the venue's best other night (every saved night, every
// season) and how close tonight (or the night being viewed) is to it, as a bar.
// Blue below 75%, amber from 75% ("getting close"), gold once it's passed. Passing it
// counts as a record (🏆) only after MIN_RECORD_NIGHTS earlier nights with a sale.
function bestBar(v) {
  const nights = venueNights(v);
  const cur = viewDate || (v.fromSaved ? v.shownDate : liveDate(v));
  const night = nights.find(d => d.date === cur);
  return bestBarHtml(night ? night.net : 0, sold(nights.filter(d => d.date !== cur)));
}
// The fleet's best night (all counted venues added together per date) vs today's
// sales, on the left rail's "Today's sales" tile.
function fleetBestBar(s) {
  if (viewDate) return '';
  const cur = s.todayDate || nowDate();
  return bestBarHtml(Number(s.todayNet ?? s.todayRevenue) || 0, sold(fleetNights('all').nights.filter(d => d.date !== cur)));
}
// net = this night's sales (no tax); others = the other sold nights to beat.
function bestBarHtml(net, others) {
  const best = bestBy(others, d => d.net);
  if (!best || !(best.net > 0))   // keep the row so cards line up
    return '<div class="best best-none"><div class="best-row"><span>No best night yet</span><span class="best-v">—</span></div><div class="best-bar"></div></div>';
  const pct = Math.round((net / best.net) * 100);
  const when = shortDay(best.date);
  const tip = `Best other night: ${dayName(best.date)}, ${money(best.net)} (${plural(best.orders, 'order')})`;
  if (net > best.net) {
    const rec = others.length >= MIN_RECORD_NIGHTS;
    return `<div class="best best-beat" title="${esc(tip)}">
        <div class="best-row"><span>${rec ? '🏆 Best night ever' : 'Above best night'}</span><span class="best-v">beat ${esc(when)} · ${esc(dollars(best.net))}</span></div>
        <div class="best-bar"><span style="width:100%"></span></div>
      </div>`;
  }
  const cls = pct >= 75 ? 'best-close' : '';
  return `<div class="best ${cls}" title="${esc(tip)}">
        <div class="best-row"><span>Best night <b>${esc(dollars(best.net))}</b> · ${esc(when)}</span><span class="best-v">${pct}%${pct >= 75 ? ' · close' : ''}</span></div>
        <div class="best-bar"><span style="width:${Math.max(pct, net > 0 ? 2 : 0)}%"></span></div>
      </div>`;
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
      ${cell(plural(r.streak, 'night'), 'Most nights in a row', r.streakEnd ? 'ended ' + shortDay(r.streakEnd) : '')}
      ${r.weekday ? cell(r.weekday.name, 'Best night of the week', `avg ${dollars(Math.round(r.weekday.avg))} · ${r.weekday.n} nights`) : ''}
    </div>
    ${venues.length ? `<h4>Each venue's best night</h4><div class="vr-table-wrap"><table class="vr-table vr-venues"><thead><tr><th>Venue</th><th>Night</th><th>Sales</th><th>Orders</th></tr></thead><tbody>
      ${venues.map(x => `<tr data-venue="${esc(keyOf(x.v))}" tabindex="0" title="Open ${esc(x.v.venue)}'s report"><td>${esc(shortName(x.v))}</td><td class="nowrap">${esc(dayName(x.best.date))}${x.best.live ? ' <span class="vr-live">live</span>' : ''}</td><td class="nowrap">${money(x.best.net)}</td><td>${num(x.best.orders)}</td></tr>`).join('')}
    </tbody></table></div>` : ''}
  </section>`;
}

// ── What rough weather costs ──
// Each rough night (rain, snow, storms, freezing, strong wind during open hours,
// or heavy rain earlier: weather.js) is set against that venue's FINE nights on the
// same night of the week (else all its fine nights), so a rainy Tuesday isn't
// measured against Saturdays. Cost = what those fine nights averaged − what the
// rough night sold, added up. The live night is left out (not over yet), and so are
// nights without weather and nights with no sales (closed, Doug's rule).
// Needs 2+ fine nights to compare with.
const avgNet = (l) => l.reduce((s, d) => s + d.net, 0) / l.length;
const wdOf = (d) => dateObj(d.date).getDay();
function rainCost(nights) {
  const done = nights.filter(d => !d.live && d.wx && d.orders > 0);   // no sales = closed
  const fine = done.filter(d => !d.wx.rough), rough = done.filter(d => d.wx.rough);
  if (fine.length < 2 || !rough.length) return { fine: fine.length, rough: rough.length, cost: null, rows: [] };
  const rows = rough.map(d => {
    const same = fine.filter(f => wdOf(f) === wdOf(d));
    const usual = same.length ? avgNet(same) : avgNet(fine);
    return { d, usual, same: same.length, lost: usual - d.net };
  });
  return { fine: fine.length, rough: rough.length, fineAvg: avgNet(fine), roughAvg: avgNet(rough), cost: rows.reduce((s, r) => s + r.lost, 0), rows };
}
const signed = (n) => (n < 0 ? '+' : '−') + dollars(Math.abs(Math.round(n)));   // lost money shows as −$
function costLine(c) {
  if (c.cost == null) return c.rough ? `${plural(c.rough, 'rough night')}, but not enough fine nights to compare with yet` : 'No rough-weather nights';
  return c.cost >= 0 ? `about <b>${dollars(Math.round(c.cost))}</b> in sales lost over ${plural(c.rough, 'rough night')} (${dollars(Math.round(c.cost / c.rough))} a night)`
    : `no loss: ${plural(c.rough, 'rough night')} sold ${dollars(Math.round(-c.cost))} more than usual`;
}
function weatherSection(nights, per, scopeName) {
  if (per) {
    const rows = per.filter(x => counts(x.v)).map(x => ({ v: x.v, c: rainCost(x.nights) })).filter(x => x.c.rough || x.c.fine);
    if (!rows.length) return '';
    const total = rows.reduce((s, x) => s + (x.c.cost || 0), 0), nRough = rows.reduce((s, x) => s + (x.c.cost != null ? x.c.rough : 0), 0);
    return `<section class="vr-sec">
      <h3>What rough weather costs <span class="vr-sub">${esc(scopeName)} · each rough night vs that venue's fine nights on the same weekday</span></h3>
      <p class="vr-cost">${nRough ? costLine({ cost: total, rough: nRough }) : 'Not enough nights with weather yet'} across the fleet</p>
      <div class="vr-table-wrap"><table class="vr-table vr-venues"><thead><tr><th>Venue</th><th>Rough nights</th><th>Fine avg</th><th>Rough avg</th><th>Cost</th></tr></thead><tbody>
      ${rows.sort((a, b) => (b.c.cost ?? -1e9) - (a.c.cost ?? -1e9)).map(({ v, c }) => `<tr data-venue="${esc(keyOf(v))}" tabindex="0" title="Open ${esc(v.venue)}'s report">
        <td>${esc(shortName(v))}</td><td>${c.rough} of ${c.rough + c.fine}</td>
        <td class="nowrap">${c.fineAvg != null ? dollars(Math.round(c.fineAvg)) : '—'}</td><td class="nowrap">${c.roughAvg != null ? dollars(Math.round(c.roughAvg)) : '—'}</td>
        <td class="nowrap">${c.cost != null ? `<span class="${c.cost > 0 ? 'vr-lost' : 'vr-gain'}">${signed(c.cost)}</span>` : '<span class="muted">—</span>'}</td></tr>`).join('')}
      </tbody></table></div>
    </section>`;
  }
  const c = rainCost(nights);
  if (!c.rough && !c.fine) return '';
  return `<section class="vr-sec">
    <h3>What rough weather costs <span class="vr-sub">${esc(scopeName)} · each rough night vs this venue's fine nights on the same weekday</span></h3>
    <p class="vr-cost">${costLine(c)}${c.fineAvg != null ? ` · fine nights avg ${dollars(Math.round(c.fineAvg))}, rough nights ${dollars(Math.round(c.roughAvg))}` : ''}</p>
    ${c.rows.length ? `<div class="vr-table-wrap"><table class="vr-table"><thead><tr><th>Night</th><th>Weather (open hours)</th><th>Sales</th><th>Usual</th><th>Difference</th></tr></thead><tbody>
      ${c.rows.sort((a, b) => b.lost - a.lost).map(r => `<tr data-day="${r.d.date}" tabindex="0"><td class="nowrap">${esc(dayName(r.d.date))}</td><td class="vr-wxtd">${wxCell(r.d.wx)}</td>
        <td class="nowrap">${r.d.orders ? money(r.d.net) : '—'}</td>
        <td class="nowrap" title="${r.same ? `Average of ${plural(r.same, 'fine ' + dateObj(r.d.date).toLocaleDateString(undefined, { weekday: 'long' }))}` : 'No fine night on this weekday yet: average of all fine nights'}">${dollars(Math.round(r.usual))}${r.same ? '' : '*'}</td>
        <td class="nowrap"><span class="${r.lost > 0 ? 'vr-lost' : 'vr-gain'}">${signed(r.lost)}</span></td></tr>`).join('')}
    </tbody></table></div>` : ''}
  </section>`;
}
// One rough night picked in a venue report: how it did against a usual fine night like it.
function roughNightNote(nights, day) {
  const c = rainCost(nights);
  const r = c.rows.find(x => x.d.date === day);
  return r ? ` · ${signed(r.lost)} vs a usual fine ${dateObj(day).toLocaleDateString(undefined, { weekday: 'long' })} (${dollars(Math.round(r.usual))})` : '';
}

// ── Busiest hours ──
// When in the night sales happen. The server works out the hour of each sale from
// the heartbeats (saleHours.js; GET /api/hours, collected since that update) and
// keeps it for good. Report: a weekday × hour heatmap of orders for the period
// shown (tap a night: that night hour by hour). Money is shown before tax.
const HOURS_MS = 60000;
let saleHoursData = null;   // { venues: [{ venue, keys, hours: [{ date, hour, orders, revenue }] }], status }
function loadSaleHours() {
  fetch('/api/hours', { headers: { Accept: 'application/json' } })
    .then(r => r.ok ? r.json() : null)
    .then(j => { if (j) { saleHoursData = j; if (!RP.hidden) renderReport(); } })
    .catch(() => {});
}
loadSaleHours();
setInterval(loadSaleHours, HOURS_MS);

const nameKey = (s) => String(s || '').trim().toLowerCase();
function hoursOfVenue(v) {
  if (!saleHoursData) return [];
  const g = saleHoursData.venues.filter(x => x.keys.includes(keyOf(v)) || nameKey(x.venue) === nameKey(v.venue));
  const rate = Number(v.taxRate);
  const net = (r) => (v.taxRate != null && Number.isFinite(rate) && rate >= 0 ? r / (1 + rate / 100) : r);
  return g.flatMap(x => x.hours).map(h => ({ ...h, net: net(Number(h.revenue) || 0) }));
}
const hourName = (h) => `${hr12(h).replace(/am|pm/, '')}–${hr12((h + 1) % 24 || 24)}`;   // "8–9pm"
const WD_LONG = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const WD_SHORT = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

// venues: the venues in the report; dates: the nights in scope; day: one picked night.
function busiestSection(venues, dates, day) {
  const st = saleHoursData && saleHoursData.status;
  const rows = venues.flatMap(hoursOfVenue).filter(h => dates.has(h.date) && (!day || h.date === day));
  const head = `<h3>Busiest hours <span class="vr-sub">${day ? esc(dayName(day)) + ' hour by hour' : 'orders by night of the week and hour'}${st && st.since ? ' · sale times recorded since ' + esc(shortDay(st.since)) : ''}</span></h3>`;
  if (!rows.length) {
    return `<section class="vr-sec">${head}<p class="vr-none-txt">${!saleHoursData ? 'Loading…' : st && st.since ? 'No sale times recorded for ' + (day ? 'this night.' : 'these nights yet.') : 'Collecting: the board records the hour of every sale from now on. Check back after a few nights.'}</p></section>`;
  }
  const total = rows.reduce((s, h) => s + h.orders, 0);
  const hrs = rows.map(h => h.hour);
  const lo = Math.min(...hrs), hi = Math.max(...hrs);
  const cols = []; for (let h = lo; h <= hi; h++) cols.push(h);

  if (day) {   // one night: a bar per hour
    const by = new Map(cols.map(h => [h, { orders: 0, net: 0 }]));
    for (const r of rows) { const b = by.get(r.hour); b.orders += r.orders; b.net += r.net; }
    const max = Math.max(...[...by.values()].map(b => b.orders));
    return `<section class="vr-sec">${head}<div class="vr-wd vr-hbars" style="grid-template-columns:repeat(${cols.length},minmax(0,1fr))">${cols.map(h => {
      const b = by.get(h);
      return `<div class="vr-wdc" tabindex="0" data-tip="${esc(`<b>${hourName(h)}</b><br>${plural(b.orders, 'order')} · ${money(b.net)}${total ? ` · ${Math.round(b.orders / total * 100)}% of the night` : ''}`)}"><span class="vr-wdv">${b.orders || '—'}</span><span class="vr-wdt"><span class="vr-wdb" style="height:${max && b.orders ? Math.max(4, b.orders / max * 100) : 0}%"></span></span><span class="vr-wdn">${hr12(h)}</span></div>`;
    }).join('')}</div></section>`;
  }

  // Weekday × hour grid. Nights per weekday = nights with a recorded sale.
  const cell = new Map(), wdNights = Array.from({ length: 7 }, () => new Set()), wdOrders = Array(7).fill(0), hourOrders = new Map();
  for (const r of rows) {
    const wd = dateObj(r.date).getDay(), k = wd + '|' + r.hour;
    const c = cell.get(k) || { orders: 0, net: 0 };
    c.orders += r.orders; c.net += r.net; cell.set(k, c);
    wdNights[wd].add(r.date); wdOrders[wd] += r.orders;
    hourOrders.set(r.hour, (hourOrders.get(r.hour) || 0) + r.orders);
  }
  const max = Math.max(...[...cell.values()].map(c => c.orders));
  const level = (n) => (n <= 0 ? 0 : Math.max(1, Math.ceil(n / max * 4)));
  const [bk, bc] = [...cell].sort((a, b) => b[1].orders - a[1].orders)[0];
  const [bwd, bh] = bk.split('|').map(Number);
  const [topHour, topHourN] = [...hourOrders].sort((a, b) => b[1] - a[1])[0];
  const order = [1, 2, 3, 4, 5, 6, 0].filter(wd => wdNights[wd].size);
  return `<section class="vr-sec">${head}
    <p class="vr-cost">Busiest: <b>${WD_LONG[bwd]} ${hourName(bh)}</b> (${Math.round(bc.orders / total * 100)}% of all orders) · best hour of any night: <b>${hourName(topHour)}</b>, ${Math.round(topHourN / total * 100)}% of orders</p>
    <div class="vr-hm" style="grid-template-columns:2.6em repeat(${cols.length},minmax(0,1fr))">
      <span></span>${cols.map(h => `<span class="vr-hmh">${hr12(h)}</span>`).join('')}
      ${order.map(wd => `<span class="vr-hmd">${WD_SHORT[wd]}</span>${cols.map(h => {
        const c = cell.get(wd + '|' + h) || { orders: 0, net: 0 }, n = wdNights[wd].size;
        const tip = `<b>${WD_SHORT[wd]} ${hourName(h)}</b><br>${plural(c.orders, 'order')} · ${money(c.net)}${wdOrders[wd] ? ` · ${Math.round(c.orders / wdOrders[wd] * 100)}% of ${WD_LONG[wd]} orders` : ''}<br>avg ${(c.orders / n).toFixed(1)} a night (${plural(n, WD_LONG[wd])})`;
        return `<span class="vr-hmc vr-l${level(c.orders)}" tabindex="0" data-tip="${esc(tip)}">${c.orders || ''}</span>`;
      }).join('')}`).join('')}
    </div>
    <div class="vr-key"><span>Fewer orders</span><i class="vr-c vr-l1"></i><i class="vr-c vr-l2"></i><i class="vr-c vr-l3"></i><i class="vr-c vr-l4"></i><span>More</span></div>
  </section>`;
}
