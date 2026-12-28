'use strict';
// Read-side queries for the dashboard + API. All read raw events (90-day window),
// which keeps today's data live and gives one source of truth. daily_* rollups
// remain the long-term store; surfacing ranges older than the raw window is a
// later concern.
// ponytail: raw-events only; ceiling is the 90-day retention. Union daily_* if
// the dashboard ever needs longer ranges.
const { cleanTag } = require('./collect');

function today() {
  return new Date().toISOString().slice(0, 10);
}

// Inclusive 'YYYY-MM-DD' range; defaults to last 7 days.
function range(opts) {
  const to = opts.to || today();
  const from = opts.from || new Date(Date.parse(to + 'T00:00:00Z') - 6 * 86400000).toISOString().slice(0, 10);
  return { from, to };
}

// Equal-length window that ends the day before opts.from ("this week" -> last week).
function previousRange(opts) {
  const { from, to } = range(opts);
  const f = Date.parse(from + 'T00:00:00Z');
  const days = Math.round((Date.parse(to + 'T00:00:00Z') - f) / 86400000) + 1;
  const iso = (ms) => new Date(ms).toISOString().slice(0, 10);
  return { from: iso(f - days * 86400000), to: iso(f - 86400000) };
}

const DAY = "date(ts/1000,'unixepoch')";

// Optional tag filter shared by every range read. Missing/'' -> no filter (all
// traffic), 'none' -> untagged rows only, anything else -> exact match on @tag.
// Built per case rather than one OR'd predicate so a real filter can use
// idx_events_site_tag_ts, and @tag is only referenced when it is bound.
function tagWhere(tag) {
  if (!tag) return '1=1';
  return tag === 'none' ? 'tag IS NULL' : 'tag=@tag';
}

// Reused range predicate: site + type='pageview' + day between from/to (+ tag).
function pvWhere(tag) {
  return `site_id=@siteId AND type='pageview' AND date(ts/1000,'unixepoch') BETWEEN @from AND @to AND ${tagWhere(tag)}`;
}

// viewport_w -> bucket predicate
function vwClause(bucket) {
  if (bucket === 'mobile') return 'viewport_w < 768';
  if (bucket === 'tablet') return 'viewport_w >= 768 AND viewport_w < 1200';
  if (bucket === 'desktop') return 'viewport_w >= 1200';
  return '1=1';
}

// Excluded paths (owner-set, e.g. internal stats pages) are still recorded;
// queries report numbers both with and without them. Stored normalized with no
// trailing slash, so the event side is compared the same way. Bound as one JSON
// param via json_each.
const NOT_EXCLUDED = "rtrim(COALESCE(path,''),'/') NOT IN (SELECT value FROM json_each(@ex))";

// Anything -> deduped list of pathnames (full URLs accepted), trailing slash stripped.
function normalizeExcludes(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const v of list) {
    if (typeof v !== 'string' || !v.trim()) continue;
    let p;
    try {
      p = new URL(v.trim(), 'http://x').pathname.replace(/\/+$/, '').slice(0, 512);
    } catch {
      continue;
    }
    if (!out.includes(p)) out.push(p);
  }
  return out.slice(0, 50);
}

// Purchase = a view of a checkout/billing/donation success page (zero site code).
// Matched on the trailing-slash-trimmed path, last segments only, so locale copies
// (/ja/billing-success.html) count and the download /thank-you.html does not.
const PURCHASE_RE = /(?:^|\/)(?:(?:purchase|billing|checkout|order|payment)[-_/](?:success|complete|completed|confirmed|confirmation|thanks)|donate[-_/]thanks)(?:\.html?)?$/i;

// Distinct pageview paths (all retained data) that count as purchase pages.
// list: owner override (Settings, normalized like excludes), exact or suffix
// match; empty -> PURCHASE_RE. Resolved here so SQL only compares exact paths
// (PURCHASED, bound as @pp), the one definition overview/funnels/compare share.
function purchasePaths(db, { siteId, list }) {
  const own = (list || []).filter(Boolean);
  return db
    .prepare("SELECT DISTINCT path FROM events WHERE site_id=? AND type='pageview' AND path IS NOT NULL ORDER BY path")
    .all(siteId)
    .map((r) => r.path)
    .filter((p) => {
      const t = p.replace(/\/+$/, '');
      return own.length ? own.some((e) => t === e || t.endsWith(e)) : PURCHASE_RE.test(t);
    });
}
const PURCHASED = 'path IN (SELECT value FROM json_each(@pp))';
const ppJson = (db, opts) => JSON.stringify(purchasePaths(db, { siteId: opts.siteId, list: opts.purchaseList }));

// Visible time (sum of duration events, ms) that makes a one-page session engaged.
const ENGAGED_MS = 10000;

function overview(db, opts) {
  const { from, to } = range(opts);
  const paths = purchasePaths(db, { siteId: opts.siteId, list: opts.purchaseList });
  const pp = JSON.stringify(paths);
  const o = overviewFor(db, opts, from, to, pp);
  o.purchasePaths = paths;
  // opts.compare: same stats over the previous period. Ranges reaching past the
  // 90-day raw window come back as zeros (see the ponytail note up top).
  if (opts.compare) {
    const prev = previousRange({ from, to });
    o.previous = { ...prev, ...overviewFor(db, opts, prev.from, prev.to, pp) };
  }
  return o;
}

// Days of from..to the site has data for: not before its first retained event, not
// after today. Quiet days in between count, so a per-day average includes them.
function trackedDays(db, siteId, from, to) {
  const { ts } = db.prepare('SELECT MIN(ts) ts FROM events WHERE site_id=?').get(siteId);
  if (ts == null) return 0;
  const start = Math.max(Date.parse(from), Date.parse(new Date(ts).toISOString().slice(0, 10)));
  const end = Math.min(Date.parse(to), Date.parse(today()));
  return Math.max(0, Math.round((end - start) / 86400000) + 1);
}

function overviewFor(db, opts, from, to, pp) {
  const p = { siteId: opts.siteId, from, to, ex: '[]', tag: opts.tag, pp };
  const tw = tagWhere(opts.tag);
  const days = trackedDays(db, opts.siteId, from, to);
  const perDay = (s) => ({ ...s, visitorsPerDay: days && s.visitors / days, pageviewsPerDay: days && s.pageviews / days });
  const o = perDay(overviewStats(db, p, tw));
  const exclude = opts.exclude || [];
  if (exclude.length) {
    o.filtered = perDay(overviewStats(db, { ...p, ex: JSON.stringify(exclude) }, `${NOT_EXCLUDED} AND ${tw}`));
    o.excluded = exclude;
  }
  return o;
}

// extra: SQL predicate ANDed onto every event scan (pageviews, durations, sessions).
// p.pp: purchase paths JSON; purchases = visitor-days on them (per-day distinct
// visitors, so a refreshed success page counts once).
function overviewStats(db, p, extra) {

  const tot = db
    .prepare(`SELECT COUNT(*) pageviews, COUNT(DISTINCT visitor) visitors FROM events WHERE ${pvWhere()} AND ${extra}`)
    .get(p);
  const dur = db
    .prepare(
      `SELECT COALESCE(SUM(value_int),0) d FROM events
       WHERE site_id=@siteId AND type='duration' AND date(ts/1000,'unixepoch') BETWEEN @from AND @to AND ${extra}`
    )
    .get(p);
  const sess = db
    .prepare(
      `SELECT COUNT(*) c FROM (
         SELECT session_id, COUNT(*) pv FROM events WHERE ${pvWhere()} AND ${extra} GROUP BY session_id
       )`
    )
    .get(p).c;
  const bounces = db
    .prepare(
      `SELECT COUNT(*) c FROM (
         SELECT session_id, COUNT(*) pv FROM events WHERE ${pvWhere()} AND ${extra} GROUP BY session_id HAVING pv=1
       )`
    )
    .get(p).c;
  // Engaged = of the sessions counted above (>= 1 pageview), those with 2+
  // pageviews, or >= ENGAGED_MS of visible time, or a goal-type event. Clicks,
  // scrolls and mouse samples are noise and do not count. Same site/range/extra
  // predicate as sess, so the denominator is identical to bounceRate's.
  const engaged = db
    .prepare(
      `SELECT COUNT(*) c FROM (
         SELECT session_id,
           SUM(type='pageview') pv,
           SUM(CASE WHEN type='duration' THEN MAX(COALESCE(value_int,0),0) ELSE 0 END) dur,
           SUM(type IN ('outbound','download','custom','submit')) act
         FROM events
         WHERE site_id=@siteId AND type IN ('pageview','duration','outbound','download','custom','submit')
           AND date(ts/1000,'unixepoch') BETWEEN @from AND @to AND ${extra}
         GROUP BY session_id HAVING pv>=1 AND (pv>=2 OR dur>=${ENGAGED_MS} OR act>0)
       )`
    )
    .get(p).c;
  const timeseries = db
    .prepare(
      `SELECT ${DAY} date, COUNT(DISTINCT visitor) visitors, COUNT(*) pageviews,
         COUNT(DISTINCT CASE WHEN ${PURCHASED} THEN visitor END) purchases
       FROM events WHERE ${pvWhere()} AND ${extra} GROUP BY date ORDER BY date`
    )
    .all(p);

  return {
    visitors: tot.visitors,
    pageviews: tot.pageviews,
    avgDuration: tot.pageviews ? Math.round(dur.d / tot.pageviews) : 0,
    sessions: sess,
    bounceRate: sess ? bounces / sess : 0,
    engagedSessions: engaged,
    engagementRate: sess ? engaged / sess : 0,
    purchases: timeseries.reduce((n, r) => n + r.purchases, 0),
    timeseries,
  };
}

function pages(db, opts) {
  const { from, to } = range(opts);
  const p = { siteId: opts.siteId, from, to, tag: opts.tag };
  const rows = db
    .prepare(
      `SELECT path, COUNT(DISTINCT visitor) visitors, COUNT(*) pageviews
       FROM events WHERE ${pvWhere(opts.tag)} GROUP BY path ORDER BY pageviews DESC LIMIT 100`
    )
    .all(p);
  const durs = db
    .prepare(
      `SELECT path, COALESCE(SUM(value_int),0) d, COUNT(*) n FROM events
       WHERE site_id=@siteId AND type='duration' AND date(ts/1000,'unixepoch') BETWEEN @from AND @to
         AND ${tagWhere(opts.tag)}
       GROUP BY path`
    )
    .all(p);
  const dmap = {};
  for (const r of durs) dmap[r.path] = r.n ? Math.round(r.d / r.n) : 0;
  return rows.map((r) => ({ ...r, avgDuration: dmap[r.path] || 0 }));
}

// Attribute adjustments to the original payment date, even if a refund
// arrived later (or was delivered before its sale). Never offset another sale.
function saleGroups(db, opts, columns) {
  const { from, to } = range(opts);
  return db.prepare(`
    WITH paid AS (
      SELECT * FROM sales WHERE site_id=@site AND ts>=@start AND ts<@end AND ${tagWhere(opts.tag)}
    ), amounts AS (
      SELECT s.*,
        MIN(s.amount_minor, SUM(CASE WHEN a.kind='refund' THEN a.amount_minor ELSE 0 END)) refunded,
        MAX(0, SUM(CASE a.kind WHEN 'chargeback' THEN a.amount_minor WHEN 'reversal' THEN -a.amount_minor ELSE 0 END)) disputed
      FROM paid s LEFT JOIN adjustments a
        ON a.site_id=s.site_id AND a.order_hash=s.order_hash AND a.currency=s.currency
      GROUP BY s.site_id, s.order_hash
    )
    SELECT ${columns}, COUNT(*) orders, COUNT(session_id) linkedOrders, SUM(amount_minor) revenueMinor,
      SUM(refunded) refundedMinor, SUM(MIN(amount_minor-refunded,disputed)) chargebackMinor,
      SUM(MAX(0,amount_minor-refunded-disputed)) netMinor
    FROM amounts GROUP BY ${columns} ORDER BY revenueMinor DESC, ${columns}
  `).all({ site: opts.siteId, start: Date.parse(from + 'T00:00:00Z'),
    end: Date.parse(to + 'T00:00:00Z') + 86400000, tag: opts.tag || null });
}

function revenue(db, opts) {
  const group = columns => saleGroups(db, opts, columns);
  const totals = group('currency');
  if (!totals.length) return [];
  const sources = group('currency, source');
  const campaigns = group('currency, campaign');
  const versions = group('currency, tag');
  const providers = group('currency, provider');
  const details = new Map();
  for (const row of group('currency, campaign, source, medium')) {
    if (!row.campaign) continue;
    const key = row.currency + row.campaign;
    if (!details.has(key)) details.set(key, []);
    details.get(key).push(row);
  }
  for (const row of campaigns) row.channels = details.get(row.currency + row.campaign) || [];
  return totals.map(total => ({
    ...total,
    versions: versions.filter(row => row.currency === total.currency),
    providers: providers.filter(row => row.currency === total.currency),
    sources: sources.filter(row => row.currency === total.currency),
    campaigns: campaigns.filter(row => row.currency === total.currency),
  }));
}

function sources(db, opts) {
  const { from, to } = range(opts);
  const p = { siteId: opts.siteId, from, to, tag: opts.tag };
  const classes = db
    .prepare(
      `SELECT COALESCE(ref_class,'direct') ref_class, COUNT(DISTINCT visitor) visitors
       FROM events WHERE ${pvWhere(opts.tag)} GROUP BY COALESCE(ref_class,'direct') ORDER BY visitors DESC`
    )
    .all(p);
  const domains = db
    .prepare(
      `SELECT ref_domain, COUNT(DISTINCT visitor) visitors
       FROM events WHERE ${pvWhere(opts.tag)} AND ref_domain IS NOT NULL AND ref_domain<>''
       GROUP BY ref_domain ORDER BY visitors DESC LIMIT 50`
    )
    .all(p);
  const campaigns = db
    .prepare(
      `SELECT utm_campaign, utm_source, COUNT(DISTINCT visitor) visitors
       FROM events WHERE ${pvWhere(opts.tag)} AND utm_campaign IS NOT NULL AND utm_campaign<>''
       GROUP BY utm_campaign, utm_source ORDER BY visitors DESC LIMIT 50`
    )
    .all(p);
  return { classes, domains, campaigns };
}

// Session path chains from raw pageviews; consecutive duplicate paths collapsed.
function flows(db, opts) {
  const depth = opts.depth || 3;
  const { from, to } = range(opts);
  const rows = db
    .prepare(
      `SELECT session_id, path FROM events WHERE ${pvWhere(opts.tag)} ORDER BY session_id, ts, id`
    )
    .all({ siteId: opts.siteId, from, to, tag: opts.tag });

  const chains = {};
  let curSid = null;
  let steps = [];
  const flush = () => {
    if (steps.length) {
      const key = steps.slice(0, depth).join(' › ');
      chains[key] = (chains[key] || 0) + 1;
    }
    steps = [];
  };
  for (const r of rows) {
    if (r.session_id !== curSid) {
      flush();
      curSid = r.session_id;
    }
    if (steps[steps.length - 1] !== r.path) steps.push(r.path);
  }
  flush();

  return Object.entries(chains)
    .map(([k, count]) => ({ steps: k.split(' › '), count }))
    .sort((a, b) => b.count - a.count)
    .slice(0, 25);
}

// rows ordered by session_id, ts, id -> fn(events) once per session.
function eachSession(rows, fn) {
  let cur = null;
  let evs = [];
  for (const r of rows) {
    if (r.session_id !== cur) {
      if (evs.length) fn(evs);
      cur = r.session_id;
      evs = [];
    }
    evs.push(r);
  }
  if (evs.length) fn(evs);
}

// Advance a pointer through the ordered steps over one session's events; how far it got.
function reach(steps, evs, match) {
  let i = 0;
  for (const ev of evs) {
    if (i >= steps.length) break;
    if (match(steps[i], ev)) i++;
  }
  return i;
}

// Ordered funnel over sessions. steps: [{type:'path'|'event', value}].
function funnel(db, opts) {
  const steps = opts.steps || [];
  const { from, to } = range(opts);
  if (steps.length < 1) return [];
  const rows = db
    .prepare(
      `SELECT session_id, type, path, name FROM events
       WHERE site_id=@siteId AND type IN ('pageview','custom')
         AND date(ts/1000,'unixepoch') BETWEEN @from AND @to AND ${tagWhere(opts.tag)}
       ORDER BY session_id, ts, id`
    )
    .all({ siteId: opts.siteId, from, to, tag: opts.tag });

  const reached = new Array(steps.length).fill(0);
  const match = (step, ev) =>
    step.type === 'event'
      ? ev.type === 'custom' && ev.name === step.value
      : ev.type === 'pageview' && ev.path === step.value;
  eachSession(rows, (evs) => {
    for (let i = reach(steps, evs, match); i > 0; ) reached[--i]++;
  });

  const base = reached[0] || 0;
  return steps.map((s, i) => ({
    step: s.value,
    entered: reached[i],
    converted: i < steps.length - 1 ? reached[i + 1] : reached[i],
    rate: base ? reached[i] / base : 0,
  }));
}

// A funnel to every goal, no builder: purchase (a purchase page), download,
// then the custom events the most sessions fired (max 4) or, if set, the owner's
// opts.goalList (max 8, list order); a goal needs >= 3
// converting sessions. Steps = path/event tokens that converting sessions hit
// before their first goal hit (so never the goal itself): in >= 30% of them and
// >= 2 sessions, up to 3 by support, ordered by mean index of first occurrence,
// each kept only if that many converting sessions still complete the path.
// Counted like funnel(): ordered pointer over every session in range.
// coverage = sessions completing the whole path / converted; a typical path
// never covers every conversion.
function autoFunnels(db, opts) {
  const { from, to } = range(opts);
  const pset = new Set(purchasePaths(db, { siteId: opts.siteId, list: opts.purchaseList }));
  const rows = db
    .prepare(
      `SELECT session_id, type, path, name FROM events
       WHERE site_id=@siteId AND type IN ('pageview','custom','download')
         AND ${DAY} BETWEEN @from AND @to AND ${tagWhere(opts.tag)}
       ORDER BY session_id, ts, id`
    )
    .all({ siteId: opts.siteId, from, to, tag: opts.tag });
  const sessions = [];
  eachSession(rows, (evs) => sessions.push(evs));
  const N = sessions.length;
  const tok = (ev) => (ev.type === 'pageview' ? 'path:' + ev.path : ev.type === 'custom' && ev.name ? 'event:' + ev.name : null);

  const goals = [
    { goal: 'purchase', label: 'Purchase', type: 'purchase', hit: (ev) => ev.type === 'pageview' && pset.has(ev.path) },
    { goal: 'download', label: 'Download', type: 'download', hit: (ev) => ev.type === 'download' },
  ];
  const eventGoal = (n) => goals.push({ goal: 'event:' + n, label: n, type: 'event', hit: (ev) => ev.type === 'custom' && ev.name === n });
  if (opts.goalList && opts.goalList.length) {
    // Owner's pick (Funnels > Goals) replaces the top 4.
    opts.goalList.slice(0, 8).forEach(eventGoal);
  } else {
    const fired = {};
    for (const evs of sessions) {
      for (const n of new Set(evs.filter((e) => e.type === 'custom' && e.name).map((e) => e.name))) fired[n] = (fired[n] || 0) + 1;
    }
    Object.keys(fired)
      .filter((n) => fired[n] >= 3)
      .sort((x, y) => fired[y] - fired[x] || (x < y ? -1 : 1))
      .slice(0, 4)
      .forEach(eventGoal);
  }

  const out = [];
  for (const g of goals) {
    const pre = [];
    for (const evs of sessions) {
      const i = evs.findIndex(g.hit);
      if (i >= 0) pre.push(evs.slice(0, i));
    }
    if (pre.length < 3) continue;
    const stat = {}; // token -> { n: sessions, pos: summed first index }
    for (const evs of pre) {
      const seen = new Set();
      evs.forEach((ev, i) => {
        const t = tok(ev);
        if (!t || seen.has(t)) return;
        seen.add(t);
        const s = stat[t] || (stat[t] = { n: 0, pos: 0 });
        s.n++;
        s.pos += i;
      });
    }
    const floor = Math.max(2, pre.length * 0.3);
    const byPos = (x, y) => stat[x].pos / stat[x].n - stat[y].pos / stat[y].n;
    const chainOf = (ts) => [...ts.map((t) => (ev) => tok(ev) === t), g.hit];
    // A step joins only while enough converting sessions still walk the whole
    // ordered path: two popular pages from different visitors are not a path.
    let picked = [];
    for (const t of Object.keys(stat)
      .filter((k) => stat[k].n >= floor)
      .sort((x, y) => stat[y].n - stat[x].n || (x < y ? -1 : 1))
      .slice(0, 12)) {
      // 12: the beacon is public, so the candidate list is attacker-sized; each one costs a walk of pre.
      if (picked.length === 3) break;
      const next = [...picked, t].sort(byPos);
      const ch = chainOf(next);
      if (pre.filter((evs) => reach(ch.slice(0, -1), evs, (is, ev) => is(ev)) === next.length).length >= floor) picked = next;
    }
    const chain = chainOf(picked);
    const entered = new Array(chain.length).fill(0);
    for (const evs of sessions) {
      for (let i = reach(chain, evs, (is, ev) => is(ev)); i > 0; ) entered[--i]++;
    }
    const done = entered[chain.length - 1];
    out.push({
      goal: g.goal,
      label: g.label,
      sessions: N,
      converted: pre.length,
      rate: pre.length / N,
      coverage: done / pre.length,
      steps: [
        { step: 'All sessions', type: 'all', entered: N, rate: 1 },
        ...picked.map((t, i) => {
          const c = t.indexOf(':');
          return { step: t.slice(c + 1), type: t.slice(0, c), entered: entered[i], rate: entered[i] / N };
        }),
        { step: g.label, type: g.type, entered: done, rate: done / N },
      ],
    });
  }
  return out;
}

// Custom events in range for the Goals picker, most sessions first.
function goalEvents(db, opts) {
  const { from, to } = range(opts);
  return db
    .prepare(
      `SELECT name, COUNT(DISTINCT session_id) sessions FROM events
       WHERE site_id=@siteId AND type='custom' AND name IS NOT NULL AND name<>''
         AND ${DAY} BETWEEN @from AND @to
       GROUP BY name ORDER BY sessions DESC, name LIMIT 50`
    )
    .all({ siteId: opts.siteId, from, to });
}

// Download conversions. "Success" = a download event (tracker click on a file
// link, or a server-side track() hit on a /download route) -- the browser
// actually asked for the file; whether the bytes landed is unknowable when the
// asset lives on GitHub releases.
//
// Rate is computed from counts, never by averaging daily percentages, and the
// unit is visitor-DAYS: getSalt() rotates the visitor salt at UTC midnight, so
// COUNT(DISTINCT visitor) across a multi-day range counts person-days anyway.
// Making that explicit with date||visitor keeps numerator and denominator on
// the same unit in the per-path and total rows.
const VDAY = (type) =>
  `COUNT(DISTINCT CASE WHEN type='${type}' THEN ${DAY}||visitor END)`;

function conversions(db, opts) {
  const { from, to } = range(opts);
  const exclude = opts.exclude || [];
  const p = { siteId: opts.siteId, from, to, ex: JSON.stringify(exclude), tag: opts.tag };
  const extra = `${exclude.length ? NOT_EXCLUDED : '1=1'} AND ${tagWhere(opts.tag)}`;
  const where = `site_id=@siteId AND type IN ('pageview','download')
      AND ${DAY} BETWEEN @from AND @to AND ${extra}`;

  const timeseries = db
    .prepare(
      `SELECT ${DAY} date, ${VDAY('pageview')} base, ${VDAY('download')} converted
       FROM events WHERE ${where} GROUP BY date ORDER BY date`
    )
    .all(p);
  const paths = db
    .prepare(
      `SELECT COALESCE(path,'') path, ${VDAY('pageview')} base, ${VDAY('download')} converted
       FROM events WHERE ${where} GROUP BY COALESCE(path,'')
       HAVING base > 0 OR converted > 0
       ORDER BY converted DESC, base DESC LIMIT 100`
    )
    .all(p);
  const files = db
    .prepare(
      `SELECT name, ${VDAY('download')} converted, COUNT(*) clicks FROM events
       WHERE site_id=@siteId AND type='download' AND name IS NOT NULL AND name<>''
         AND ${DAY} BETWEEN @from AND @to AND ${extra}
       GROUP BY name ORDER BY converted DESC LIMIT 50`
    )
    .all(p);

  let base = 0;
  let converted = 0;
  for (const r of timeseries) {
    base += r.base;
    converted += r.converted;
  }
  return {
    from,
    to,
    base,
    converted,
    rate: base ? converted / base : 0,
    timeseries,
    paths,
    files,
    excluded: exclude,
  };
}

// Website "asked for the app" signal used to split GitHub release downloads
// (see github.js): a type ('download' | 'custom') and optionally an exact name.
const SIGNAL = "type=@type AND (@name IS NULL OR name=@name)";

// First retained signal event (ms), or null. Tracking start or the raw-retention
// edge, whichever is later: windows opening before it can't be counted.
function signalSince(db, o) {
  return db
    .prepare(`SELECT MIN(ts) t FROM events WHERE site_id=@siteId AND ${SIGNAL}`)
    .get({ siteId: o.siteId, type: o.type, name: o.name }).t;
}

// Signal visitor-days in [from, to) ms, minus excluded paths. Same unit as conversions.
function signalCount(db, o) {
  return db
    .prepare(
      `SELECT COUNT(DISTINCT ${DAY}||visitor) n FROM events
       WHERE site_id=@siteId AND ${SIGNAL} AND ts>=@from AND ts<@to AND ${NOT_EXCLUDED}`
    )
    .get({ siteId: o.siteId, type: o.type, name: o.name, from: o.from, to: o.to, ex: JSON.stringify(o.exclude || []) }).n;
}

// signalCount per UTC day over 'YYYY-MM-DD' from..to: [{ date, n }].
function signalDaily(db, o) {
  return db
    .prepare(
      `SELECT ${DAY} date, COUNT(DISTINCT ${DAY}||visitor) n FROM events
       WHERE site_id=@siteId AND ${SIGNAL} AND ${DAY} BETWEEN @from AND @to AND ${NOT_EXCLUDED}
       GROUP BY date`
    )
    .all({ siteId: o.siteId, type: o.type, name: o.name, from: o.from, to: o.to, ex: JSON.stringify(o.exclude || []) });
}

function heatmap(db, opts) {
  const bucket = vwClause(opts.vwBucket);
  if (opts.kind === 'mouse') {
    const rows = db
      .prepare(
        `SELECT props_json FROM events
         WHERE site_id=? AND type='mouse' AND path=? AND ${bucket} AND props_json IS NOT NULL`
      )
      .all(opts.siteId, opts.path);
    const cells = {};
    for (const r of rows) {
      let g;
      try {
        g = JSON.parse(r.props_json);
      } catch {
        continue;
      }
      for (const k in g) cells[k] = (cells[k] || 0) + g[k];
    }
    return Object.entries(cells).map(([k, n]) => {
      const [col, row] = k.split(':').map(Number);
      return { col, row, n };
    });
  }
  return db
    .prepare(
      `SELECT x_pct x, y_pct y, COUNT(*) n FROM events
       WHERE site_id=? AND type='click' AND path=? AND ${bucket}
         AND x_pct IS NOT NULL AND y_pct IS NOT NULL
       GROUP BY x_pct, y_pct`
    )
    .all(opts.siteId, opts.path);
}

function realtime(db, opts) {
  const cutoff = Date.now() - 5 * 60 * 1000;
  const active = db
    .prepare('SELECT COUNT(DISTINCT visitor) c FROM events WHERE site_id=? AND ts>=?')
    .get(opts.siteId, cutoff).c;
  const pages_ = db
    .prepare(
      `SELECT path, COUNT(*) n FROM events
       WHERE site_id=? AND type='pageview' AND ts>=? GROUP BY path ORDER BY n DESC LIMIT 20`
    )
    .all(opts.siteId, cutoff);
  const countries_ = db
    .prepare(
      `SELECT COALESCE(country,'') country, COUNT(DISTINCT visitor) n FROM events
       WHERE site_id=? AND ts>=? GROUP BY COALESCE(country,'') ORDER BY n DESC`
    )
    .all(opts.siteId, cutoff);
  return { active, pages: pages_, countries: countries_ };
}

function countries(db, opts) {
  const { from, to } = range(opts);
  const p = { siteId: opts.siteId, from, to, ex: JSON.stringify(opts.exclude || []), tag: opts.tag };
  return db
    .prepare(
      `SELECT COALESCE(country,'') country, COUNT(DISTINCT visitor) visitors,
         COUNT(DISTINCT CASE WHEN ${NOT_EXCLUDED} THEN visitor END) visitorsFiltered
       FROM events WHERE ${pvWhere(opts.tag)} GROUP BY COALESCE(country,'') ORDER BY visitors DESC`
    )
    .all(p);
}

function platforms(db, opts) {
  const { from, to } = range(opts);
  const p = { siteId: opts.siteId, from, to, tag: opts.tag };
  const dim = (col) =>
    db
      .prepare(
        `SELECT ${col} name, COUNT(DISTINCT visitor) visitors
         FROM events WHERE ${pvWhere(opts.tag)} AND ${col} IS NOT NULL AND ${col}<>''
         GROUP BY ${col} ORDER BY visitors DESC LIMIT 20`
      )
      .all(p);
  return { browsers: dim('browser'), os: dim('os'), devices: dim('device'), langs: dim('lang') };
}

const PROP_KEY = /^[A-Za-z0-9_]{1,32}$/;

// by: prop key (caller-validated) -> names split into 'name:value'. Events
// without that prop keep the bare name, as do props stored truncated (invalid
// JSON; json_extract would throw on them).
function eventsList(db, opts) {
  const { from, to } = range(opts);
  const nm = opts.by
    ? `COALESCE(name||':'||CASE WHEN json_valid(props_json) THEN json_extract(props_json,'$."'||@by||'"') END, name)`
    : 'name';
  return db
    .prepare(
      `SELECT ${nm} name, COUNT(*) count, COUNT(DISTINCT visitor) uniques FROM events
       WHERE site_id=@siteId AND type='custom' AND name IS NOT NULL
         AND date(ts/1000,'unixepoch') BETWEEN @from AND @to AND ${tagWhere(opts.tag)}
       GROUP BY 1 ORDER BY count DESC LIMIT 100`
    )
    .all({ siteId: opts.siteId, from, to, tag: opts.tag, by: opts.by });
}

// Cross-origin link clicks (tracker type 'outbound': hostname in name, page in
// path), one row per host + page, busiest first.
function outbound(db, opts) {
  const { from, to } = range(opts);
  return db
    .prepare(
      `SELECT name host, path, COUNT(*) count, COUNT(DISTINCT visitor) uniques FROM events
       WHERE site_id=@siteId AND type='outbound' AND name IS NOT NULL
         AND date(ts/1000,'unixepoch') BETWEEN @from AND @to AND ${tagWhere(opts.tag)}
       GROUP BY name, path ORDER BY count DESC, host, path LIMIT 200`
    )
    .all({ siteId: opts.siteId, from, to, tag: opts.tag });
}

// Every tag in the retained raw events (all time, i.e. the 90-day window),
// newest first, plus a tag:null entry for untagged traffic -- always present
// so the dashboard can offer "Untagged" even before any tag exists.
function tags(db, opts) {
  const rows = db
    .prepare(
      `SELECT tag, COUNT(DISTINCT CASE WHEN type='pageview' THEN visitor END) visitors,
         COUNT(CASE WHEN type='pageview' THEN 1 END) pageviews, MIN(${DAY}) first, MAX(${DAY}) last
       FROM events WHERE site_id=? GROUP BY tag ORDER BY first DESC, tag IS NULL, tag`
    )
    .all(opts.siteId);
  if (!rows.some((r) => r.tag === null)) rows.push({ tag: null, visitors: 0, pageviews: 0, first: null, last: null });
  return rows;
}

// Segment string -> { from, to, tag? }, or null if malformed.
//   tag:<name>  rows with that tag, within the request's from/to when given, else all retained data
//   untagged    rows with no tag, same range rule
//   date:A..B   every row on UTC days A..B inclusive, whatever its tag
function parseSegment(seg, opts) {
  if (typeof seg !== 'string') return null;
  const all = { from: opts.from || '0000-01-01', to: opts.to || '9999-12-31' };
  if (seg === 'untagged') return { ...all, tag: 'none' };
  if (seg.startsWith('tag:')) {
    const tag = cleanTag(seg.slice(4));
    return tag && tag === seg.slice(4) ? { ...all, tag } : null;
  }
  const m = /^date:(\d{4}-\d{2}-\d{2})\.\.(\d{4}-\d{2}-\d{2})$/.exec(seg);
  return m && m[1] <= m[2] ? { from: m[1], to: m[2] } : null;
}

// One segment's overview stats, goals (download / purchase visitor-days) and
// custom events, each with rate = uniques / visitors (both visitor-days, like
// conversions). seg is parseSegment's output; opts.pp the purchase paths JSON.
function segmentStats(db, opts, seg) {
  const p = { siteId: opts.siteId, ...seg, pp: opts.pp };
  const s = overviewStats(db, p, tagWhere(seg.tag));
  const rate = (uniques) => ({ uniques, rate: s.visitors ? uniques / s.visitors : 0 });
  const downloads = db
    .prepare(
      `SELECT COUNT(DISTINCT ${DAY}||visitor) n FROM events
       WHERE site_id=@siteId AND type='download' AND ${DAY} BETWEEN @from AND @to AND ${tagWhere(seg.tag)}`
    )
    .get(p).n;
  s.revenue = saleGroups(db, p, 'currency');
  s.goals = { download: rate(downloads), purchase: rate(s.purchases) };
  s.events = eventsList(db, { ...p, by: opts.by }).map((e) => ({ ...e, rate: s.visitors ? e.uniques / s.visitors : 0 }));
  return s;
}

// Two-proportion z-test at 95% (|z| >= 1.96): is x2/n2 really different from
// x1/n1? Under 30 a side the normal approximation is not trusted: never "clear".
function sig(x1, n1, x2, n2) {
  if (n1 < 30 || n2 < 30) return false;
  const p = (x1 + x2) / (n1 + n2);
  const se = Math.sqrt(p * (1 - p) * (1 / n1 + 1 / n2));
  return se > 0 && Math.abs(x2 / n2 - x1 / n1) / se >= 1.96;
}

const GOALS = [['download', 'Download rate'], ['purchase', 'Purchase rate']];

const BAD_BY = { error: 'by must be a prop key: [A-Za-z0-9_]{1,32}' };
const byUniques = (total) => (x, y) => total(y) - total(x) || (x.name < y.name ? -1 : 1);

// Before/after report, e.g. old site (untagged) vs a redesign's tag. Per
// segment: segmentStats. goals and rows (events merged by name, biggest
// combined uniques first) carry delta = b.rate - a.rate, lift = delta / a.rate
// (null from 0) and sig. Bad input -> { error }.
function compare(db, opts) {
  if (opts.by !== undefined && !PROP_KEY.test(opts.by)) return BAD_BY;
  const o = { ...opts, pp: ppJson(db, opts) };
  const out = {};
  for (const k of ['a', 'b']) {
    const seg = parseSegment(opts[k], opts);
    if (!seg) return { error: `bad segment ${k}: want tag:<name>, untagged or date:YYYY-MM-DD..YYYY-MM-DD` };
    out[k] = { segment: opts[k], ...segmentStats(db, o, seg) };
  }
  const vs = (a, b) => ({
    delta: b.rate - a.rate,
    lift: a.rate ? (b.rate - a.rate) / a.rate : null,
    sig: sig(a.uniques, out.a.visitors, b.uniques, out.b.visitors),
  });
  out.goals = GOALS.map(([goal, label]) => ({ goal, label, a: out.a.goals[goal], b: out.b.goals[goal], ...vs(out.a.goals[goal], out.b.goals[goal]) }));
  const zero = { count: 0, uniques: 0, rate: 0 };
  const byName = {};
  for (const k of ['a', 'b']) {
    for (const e of out[k].events) {
      const r = byName[e.name] || (byName[e.name] = { name: e.name, a: zero, b: zero });
      r[k] = { count: e.count, uniques: e.uniques, rate: e.rate };
    }
  }
  out.rows = Object.values(byName)
    .map((r) => ({ ...r, ...vs(r.a, r.b) }))
    .sort(byUniques((r) => r.a.uniques + r.b.uniques));
  return out;
}

// Every version side by side: untagged (the pre-tag baseline, skipped when it
// has no traffic) then each tag oldest first, each with its first/last day.
// Same from/to rule as compare's tag segments. opts.min (default 50, 0 = all):
// versions with fewer visitors are left out and counted in hidden; deploy
// auto-tags make dozens of tiny ones. rows: one cell per segment, zero-filled,
// biggest total first. Goals and cells carry sig vs the previous shown segment.
function compareAll(db, opts) {
  if (opts.by !== undefined && !PROP_KEY.test(opts.by)) return BAD_BY;
  const min = opts.min === undefined ? 50 : opts.min;
  const o = { ...opts, pp: ppJson(db, opts) };
  const t = tags(db, opts);
  const list = [
    ...t.filter((r) => r.tag === null && r.visitors),
    ...t
      .filter((r) => r.tag !== null)
      .sort((x, y) => (x.first < y.first ? -1 : x.first > y.first ? 1 : x.tag < y.tag ? -1 : 1)),
  ];
  const segments = [];
  let hidden = 0;
  for (const r of list) {
    const n = r.tag === null ? 'untagged' : 'tag:' + r.tag;
    const s = { segment: n, first: r.first, last: r.last, ...segmentStats(db, o, parseSegment(n, opts)) };
    if (s.visitors < min) hidden++;
    else segments.push(s);
  }
  const vsPrev = (i, x, cell) => i > 0 && sig(cell(i - 1).uniques, segments[i - 1].visitors, x.uniques, segments[i].visitors);
  segments.forEach((s, i) => {
    for (const g of Object.keys(s.goals)) s.goals[g].sig = vsPrev(i, s.goals[g], (j) => segments[j].goals[g]);
  });
  const byName = {};
  segments.forEach((s, i) => {
    for (const e of s.events) {
      const r = byName[e.name] || (byName[e.name] = { name: e.name, cells: segments.map(() => ({ count: 0, uniques: 0, rate: 0 })) });
      r.cells[i] = { count: e.count, uniques: e.uniques, rate: e.rate };
    }
  });
  const rows = Object.values(byName).sort(byUniques((r) => r.cells.reduce((n, x) => n + x.uniques, 0)));
  for (const r of rows) r.cells.forEach((c, i) => (c.sig = vsPrev(i, c, (j) => r.cells[j])));
  return { segments, rows, hidden };
}

module.exports = { PROP_KEY, PURCHASE_RE, purchasePaths, overview, previousRange, pages, revenue, sources, flows, funnel, autoFunnels, goalEvents, conversions, signalSince, signalCount, signalDaily, heatmap, realtime, eventsList, outbound, countries, platforms, tags, compare, compareAll, sig, range, vwClause, normalizeExcludes };
