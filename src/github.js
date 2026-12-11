'use strict';
// GitHub release download counts vs website download clicks -> new users vs updates.
//
// A stable release is "the latest" from its publish time until the next one;
// that is the window in which the site sends people to it. GitHub counts every
// fetch of an installer, the site counts visitors who clicked. Per release:
//   newUsers = min(site, gh)      updates = gh - newUsers
// `updates` is everything the site did not send: in-app updaters plus anyone
// who went straight to GitHub. Both inputs are estimates (fetches vs
// visitor-days), so treat the split as a trend, not a census.
//
// Update checks: Sparkle (appcast.xml) and Tauri (latest.json) updaters fetch a
// feed file from releases/latest about once a day per running install, and
// GitHub counts those fetches per asset. Hourly snapshots of the cumulative
// counters (record) turn both into a daily series.
//
// Opt-in: the backend only talks to api.github.com when opts.github is set,
// and only ever GETs public release metadata. No visitor data leaves.
const Q = require('./queries');

const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
// Real installers only: update-check files (appcast.xml, latest.json, .sig)
// count checks, not installs.
const INSTALLERS = /\.(dmg|exe|msi|deb|snap|rpm|appimage)$/i;
const FEEDS = /^(appcast\.xml|latest\.json)$/i;
// Platform by installer extension; anything else an `assets` override lets through is 'Other'.
const PLATFORM = { dmg: 'macOS', exe: 'Windows', msi: 'Windows', deb: 'Linux', snap: 'Linux', rpm: 'Linux', appimage: 'Linux' };
const SITE_RE = /^(download|event)(?::(.+))?$/;
const TTL = 60 * 60 * 1000;
const DAY_MS = 864e5;
const isoDay = (ms) => new Date(ms).toISOString().slice(0, 10);
const addDay = (d, n) => isoDay(Date.parse(d + 'T00:00:00Z') + n * DAY_MS);

// opts.github: 'owner/name' | 'https://github.com/owner/name/releases' | { repo, site?, assets? } | array of those.
//   site:   which website event counts as "asked for the app" — 'download' (default,
//           every file-download event), 'download:<name>' (e.g. a /download/:app route
//           recorded with track()) or 'event:<name>' (a custom event).
//   assets: regex for the release files that count as installs (default: dmg, exe, msi,
//           deb, snap, rpm, AppImage).
//   feeds:  regex for the update-check files (default: appcast.xml, latest.json).
function normalize(g) {
  if (!g) return [];
  return (Array.isArray(g) ? g : [g]).map((a) => {
    const o = typeof a === 'string' ? { repo: a } : a || {};
    const url = /^https?:\/\/github\.com\/([^/]+\/[^/?#]+)/.exec(String(o.repo));
    const repo = url ? url[1] : String(o.repo || '');
    if (!REPO_RE.test(repo)) {
      throw new Error(`meatlytics: opts.github needs "owner/name" or a github.com URL, got "${o.repo}"`);
    }
    const m = SITE_RE.exec(o.site || 'download');
    if (!m || (m[1] === 'event' && !m[2])) {
      throw new Error(`meatlytics: opts.github site must be "download", "download:<name>" or "event:<name>", got "${o.site}"`);
    }
    return {
      repo,
      type: m[1] === 'event' ? 'custom' : 'download',
      name: m[2] || null,
      assets: o.assets ? new RegExp(o.assets, 'i') : INSTALLERS,
      feeds: o.feeds ? new RegExp(o.feeds, 'i') : FEEDS,
    };
  });
}

// Cached per repo for an hour (three sites share one VPS IP and GitHub allows
// 60 unauthenticated calls an hour), one refresh in flight at a time, stale
// data served when GitHub errors.
// ponytail: first 100 releases only; follow the Link header if a repo ever outgrows that.
function createReleases({ fetch = globalThis.fetch, now = Date.now, ttl = TTL } = {}) {
  const cache = new Map(); // repo -> { at, releases }
  const pending = new Map();

  async function refresh(repo) {
    const res = await fetch(`https://api.github.com/repos/${repo}/releases?per_page=100`, {
      headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'meatlytics' },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) throw new Error(`github ${res.status}`);
    const body = await res.json();
    if (!Array.isArray(body)) throw new Error('unexpected releases payload');
    // Nightlies are a rolling prerelease and drafts are invisible to /releases/latest,
    // which is what the sites link to: neither is ever "the latest".
    const releases = body
      .filter((r) => r && !r.draft && !r.prerelease && Date.parse(r.published_at))
      .map((r) => ({
        tag: String(r.tag_name || ''),
        published: Date.parse(r.published_at),
        // Rendered as a link by the dashboard: only ever a github.com page.
        url: typeof r.html_url === 'string' && r.html_url.startsWith('https://github.com/') ? r.html_url : null,
        assets: (r.assets || []).map((a) => ({ name: String(a.name || ''), count: a.download_count | 0 })),
      }))
      .sort((a, b) => b.published - a.published);
    cache.set(repo, { at: now(), releases });
    return releases;
  }

  return async function get(repo) {
    const c = cache.get(repo);
    if (c && now() - c.at < ttl) return c.releases;
    if (!pending.has(repo)) pending.set(repo, refresh(repo).finally(() => pending.delete(repo)));
    try {
      return await pending.get(repo);
    } catch (e) {
      if (c) return c.releases;
      throw e;
    }
  };
}

function platformOf(name) {
  const m = /\.([a-z]+)$/i.exec(name);
  return (m && PLATFORM[m[1].toLowerCase()]) || 'Other';
}

// releases: newest first. Site counts exist only for windows that start after
// the first recorded signal event: an earlier start predates tracking or the
// 90-day raw retention, and would read as "all updates".
// ponytail: raw events only; persist closed-window counts if history beyond 90 days is wanted.
function split(db, siteId, exclude, app, releases, now = Date.now()) {
  const q = { siteId, type: app.type, name: app.name, exclude };
  const since = Q.signalSince(db, q);
  // gh/newUsers/updates cover only the `releases` with a site count, so gh = newUsers + updates;
  // allTime and platforms are every stable release, whatever its window.
  const totals = { gh: 0, newUsers: 0, updates: 0, releases: 0, allTime: 0, platforms: {} };
  const rows = releases.map((r, i) => {
    let gh = 0;
    let checks = 0;
    const platforms = {};
    for (const a of r.assets) {
      if (app.feeds.test(a.name)) checks += a.count;
      if (!a.count || !app.assets.test(a.name)) continue;
      gh += a.count;
      const p = platformOf(a.name);
      platforms[p] = (platforms[p] || 0) + a.count;
      totals.platforms[p] = (totals.platforms[p] || 0) + a.count;
    }
    totals.allTime += gh;
    // i === 0 is still the latest: its window runs to now.
    const end = i ? releases[i - 1].published : now;
    // perHour = lifetime downloads over the window; under an hour is too noisy to divide.
    // checksPerDay likewise, under a day (one check per install per day).
    const hours = (end - r.published) / 36e5;
    const row = {
      tag: r.tag, published: new Date(r.published).toISOString(), url: r.url, gh,
      perHour: hours >= 1 ? gh / hours : null, checks, checksPerDay: hours >= 24 ? checks / (hours / 24) : null,
      platforms, site: null, newUsers: null, updates: null,
    };
    if (since === null || r.published < since) return row;
    row.site = Q.signalCount(db, { ...q, from: r.published, to: i ? end : Number.MAX_SAFE_INTEGER });
    row.newUsers = Math.min(row.site, gh);
    row.updates = gh - row.newUsers;
    totals.gh += gh;
    totals.newUsers += row.newUsers;
    totals.updates += row.updates;
    totals.releases++;
    return row;
  });
  return { releases: rows, totals };
}

// Cumulative GitHub counters -> daily deltas. gh_seen keeps the last counts per
// tag; each refresh adds (current - seen) to today's gh_daily row. The first
// refresh for a repo only sets the baseline (meta ghSince:<repo>), so history
// starts the day this shipped instead of as one spike of every lifetime download.
// Deltas clamp at 0 (a re-uploaded asset restarts its counter). A tag first seen
// later counts in full only if published on/after the baseline day; an older one
// is history nobody watched. Idempotent: an unchanged snapshot adds nothing.
function record(db, app, releases, now = Date.now()) {
  const today = isoDay(now);
  const key = 'ghSince:' + app.repo;
  const m = db.prepare('SELECT val FROM meta WHERE key=?').get(key);
  const since = m && m.val;
  const seen = db.prepare('SELECT installs, checks FROM gh_seen WHERE repo=? AND tag=?');
  const setSeen = db.prepare(
    `INSERT INTO gh_seen(repo, tag, installs, checks) VALUES (?,?,?,?)
     ON CONFLICT(repo, tag) DO UPDATE SET installs=excluded.installs, checks=excluded.checks`
  );
  const add = db.prepare(
    `INSERT INTO gh_daily(repo, date, tag, installs, checks) VALUES (?,?,?,?,?)
     ON CONFLICT(repo, date, tag) DO UPDATE SET installs=installs+excluded.installs, checks=checks+excluded.checks`
  );
  db.transaction(() => {
    if (!since) db.prepare('INSERT INTO meta(key,val) VALUES(?,?)').run(key, today);
    for (const r of releases) {
      const c = { installs: 0, checks: 0 };
      for (const a of r.assets) {
        if (app.assets.test(a.name)) c.installs += a.count;
        if (app.feeds.test(a.name)) c.checks += a.count;
      }
      if (since) {
        const s = seen.get(app.repo, r.tag) || (isoDay(r.published) >= since ? { installs: 0, checks: 0 } : c);
        const di = Math.max(0, c.installs - s.installs);
        const dc = Math.max(0, c.checks - s.checks);
        if (di || dc) add.run(app.repo, today, r.tag, di, dc);
      }
      setSeen.run(app.repo, r.tag, c.installs, c.checks);
    }
  })();
}

// Daily series for 'YYYY-MM-DD' from..to (days after the baseline only: that day
// is partial) plus the active-install estimates. q: split's signal query, rows:
// split's release rows.
function history(db, q, app, releases, rows, { from, to }, now) {
  const today = isoDay(now);
  const m = db.prepare('SELECT val FROM meta WHERE key=?').get('ghSince:' + app.repo);
  const since = m ? m.val : null;
  const gh = {};
  for (const r of db
    .prepare('SELECT date, SUM(installs) installs, SUM(checks) checks FROM gh_daily WHERE repo=? AND date>? GROUP BY date')
    .all(app.repo, since || '9999')) {
    gh[r.date] = r;
  }
  const daily = [];
  const range = { installs: 0, newUsers: 0, updates: 0, checks: 0, days: 0 };
  if (since) {
    const start = from > since ? from : addDay(since, 1);
    const end = to < today ? to : today;
    const site = {};
    if (start <= end) for (const r of Q.signalDaily(db, { ...q, from: start, to: end })) site[r.date] = r.n;
    for (let d = start; d <= end; d = addDay(d, 1)) {
      const g = gh[d] || { installs: 0, checks: 0 };
      const newUsers = Math.min(site[d] || 0, g.installs);
      const row = { date: d, installs: g.installs, checks: g.checks, site: site[d] || 0, newUsers, updates: g.installs - newUsers };
      daily.push(row);
      for (const k of ['installs', 'newUsers', 'updates', 'checks']) range[k] += row[k];
    }
    range.days = daily.length;
  }

  // Every active install pulls each release once (in-app updater or the site),
  // so the best-adopted recent release is a floor for the installed base.
  let best = null;
  for (const r of rows.filter((x) => x.site !== null).slice(0, 5)) if (!best || r.updates > best.updates) best = r;
  // Update checks a day: mean over the complete snapshot days of the last week
  // (not today, not the partial baseline day); before there is one, the newest
  // release open a day or more. null when the repo publishes no feed file.
  let checksPerDay = null;
  let source = null;
  if (releases.some((r) => r.assets.some((a) => app.feeds.test(a.name)))) {
    const lo = since && addDay(since, 1) > addDay(today, -7) ? addDay(since, 1) : addDay(today, -7);
    const hi = addDay(today, -1);
    if (since && lo <= hi) {
      let n = 0;
      let sum = 0;
      for (let d = lo; d <= hi; d = addDay(d, 1), n++) sum += gh[d] ? gh[d].checks : 0;
      checksPerDay = sum / n;
      source = 'daily';
    } else {
      const r = rows.find((x) => x.checksPerDay !== null);
      if (r) {
        checksPerDay = r.checksPerDay;
        source = 'release';
      }
    }
  }
  return {
    since,
    daily,
    range,
    active: { byUpdates: best ? best.updates : null, release: best ? best.tag : null, checksPerDay, source },
  };
}

function createGithub(opts) {
  const apps = normalize(opts.github);
  const now = opts.githubNow || Date.now; // test clock, like githubFetch
  const get = createReleases({ fetch: opts.githubFetch, now });

  // Cached fetch, folded into the daily history (a no-op when nothing moved).
  const recorded = new Map(); // repo -> releases already folded in: a cache hit has nothing new
  async function fresh(db, app) {
    const releases = await get(app.repo);
    if (recorded.get(app.repo) !== releases) {
      record(db, app, releases, now());
      recorded.set(app.repo, releases);
    }
    return releases;
  }

  // Background refresh so the history fills without the dashboard open.
  async function poll(db) {
    for (const app of apps) {
      try {
        await fresh(db, app);
      } catch (e) {
        console.error(`[meatlytics] github poll ${app.repo}:`, e.message);
      }
    }
  }

  // from/to: the daily series; release rows keep their own windows.
  async function report(db, { siteId, exclude, from, to }) {
    const t = now();
    const days = Q.range({ from, to: to || isoDay(t) });
    const ex = exclude || [];
    const out = await Promise.all(
      apps.map(async (app) => {
        try {
          const releases = await fresh(db, app);
          const s = split(db, siteId, ex, app, releases, t);
          const q = { siteId, type: app.type, name: app.name, exclude: ex };
          return { repo: app.repo, ...s, ...history(db, q, app, releases, s.releases, days, t) };
        } catch (e) {
          console.error(`[meatlytics] github ${app.repo}:`, e.message);
          return { repo: app.repo, error: 'unavailable', releases: [], totals: null };
        }
      })
    );
    return { configured: apps.length > 0, apps: out };
  }

  return { apps, report, poll };
}

module.exports = { createGithub, createReleases, normalize, split, record };
