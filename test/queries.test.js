'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { openStore } = require('../src/store');
const Q = require('../src/queries');
const { tmpDbPath, at } = require('./helpers');

const SITE = 'test';
const D1 = '2026-07-15';
const D2 = '2026-07-16';
const RANGE = { siteId: SITE, from: D1, to: D2 };

// Fixture:
//  A: session sA, D2 -> /home, /pricing, /checkout (full funnel), search/google, duration
//  B: session sB, D2 -> /home, /pricing (drops before checkout), direct
//  C: session sC, D2 -> /home only (bounce), social/twitter
//  D: session sD, D1 -> /home, /pricing, custom 'signup'  (event funnel)
function seed(store) {
  store.insertEvents([
    // A
    { ts: at(D2, '10:00'), site_id: SITE, visitor: 'A', session_id: 'sA', type: 'pageview', path: '/home', ref_class: 'search', ref_domain: 'google.com' },
    { ts: at(D2, '10:01'), site_id: SITE, visitor: 'A', session_id: 'sA', type: 'pageview', path: '/pricing', ref_class: 'search', ref_domain: 'google.com' },
    { ts: at(D2, '10:02'), site_id: SITE, visitor: 'A', session_id: 'sA', type: 'pageview', path: '/checkout', ref_class: 'search', ref_domain: 'google.com' },
    { ts: at(D2, '10:03'), site_id: SITE, visitor: 'A', session_id: 'sA', type: 'duration', path: '/home', value_int: 4000 },
    { ts: at(D2, '10:03'), site_id: SITE, visitor: 'A', session_id: 'sA', type: 'custom', path: '/checkout', name: 'signup' },
    { ts: at(D2, '10:01'), site_id: SITE, visitor: 'A', session_id: 'sA', type: 'click', path: '/home', x_pct: 40, y_pct: 10, viewport_w: 1440 },
    { ts: at(D2, '10:01'), site_id: SITE, visitor: 'A', session_id: 'sA', type: 'click', path: '/home', x_pct: 40, y_pct: 10, viewport_w: 1440 },
    { ts: at(D2, '10:01'), site_id: SITE, visitor: 'A', session_id: 'sA', type: 'click', path: '/home', x_pct: 12, y_pct: 80, viewport_w: 500 },
    { ts: at(D2, '10:01'), site_id: SITE, visitor: 'A', session_id: 'sA', type: 'mouse', path: '/home', viewport_w: 1440, props_json: JSON.stringify({ '3:2': 5, '4:2': 1 }) },
    { ts: at(D2, '10:01'), site_id: SITE, visitor: 'A', session_id: 'sA', type: 'mouse', path: '/home', viewport_w: 1440, props_json: JSON.stringify({ '3:2': 2 }) },
    // B
    { ts: at(D2, '11:00'), site_id: SITE, visitor: 'B', session_id: 'sB', type: 'pageview', path: '/home', ref_class: 'direct' },
    { ts: at(D2, '11:01'), site_id: SITE, visitor: 'B', session_id: 'sB', type: 'pageview', path: '/pricing' },
    // C
    { ts: at(D2, '12:00'), site_id: SITE, visitor: 'C', session_id: 'sC', type: 'pageview', path: '/home', ref_class: 'social', ref_domain: 'twitter.com' },
    // D (previous day)
    { ts: at(D1, '09:00'), site_id: SITE, visitor: 'D', session_id: 'sD', type: 'pageview', path: '/home', ref_class: 'direct' },
    { ts: at(D1, '09:01'), site_id: SITE, visitor: 'D', session_id: 'sD', type: 'pageview', path: '/pricing' },
    { ts: at(D1, '09:02'), site_id: SITE, visitor: 'D', session_id: 'sD', type: 'custom', path: '/pricing', name: 'signup' },
  ]);
}

test('overview: totals, bounce, avg time, timeseries', () => {
  const store = openStore(tmpDbPath());
  seed(store);
  const o = Q.overview(store.db, RANGE);
  assert.strictEqual(o.visitors, 4); // A,B,C,D
  assert.strictEqual(o.pageviews, 8); // A3 B2 C1 D2
  // 4 sessions, only sC is a 1-pageview bounce
  assert.strictEqual(o.bounceRate, 1 / 4);
  assert.strictEqual(o.avgDuration, Math.round(4000 / 8));
  assert.strictEqual(o.timeseries.length, 2);
  assert.deepStrictEqual(o.timeseries.map((t) => t.date), [D1, D2]);
  store.close();
});

test('pages: grouped views/visitors ordered by views', () => {
  const store = openStore(tmpDbPath());
  seed(store);
  const p = Q.pages(store.db, RANGE);
  const home = p.find((r) => r.path === '/home');
  assert.strictEqual(home.pageviews, 4); // A,B,C,D each once
  assert.strictEqual(home.visitors, 4);
  assert.strictEqual(p[0].path, '/home'); // most viewed first
  store.close();
});

test('sources: classes with distinct visitors + domains', () => {
  const store = openStore(tmpDbPath());
  seed(store);
  const s = Q.sources(store.db, RANGE);
  const byClass = Object.fromEntries(s.classes.map((c) => [c.ref_class, c.visitors]));
  assert.strictEqual(byClass.search, 1);
  assert.strictEqual(byClass.social, 1);
  assert.strictEqual(byClass.direct, 2); // B and D
  assert.ok(s.domains.some((d) => d.ref_domain === 'google.com'));
  store.close();
});

test('flows: session path chains with counts', () => {
  const store = openStore(tmpDbPath());
  seed(store);
  const f = Q.flows(store.db, { ...RANGE, depth: 3 });
  const top = f.find((c) => c.steps.join('>') === '/home>/pricing>/checkout');
  assert.ok(top, 'A produced full 3-step chain');
  assert.strictEqual(top.count, 1);
  const two = f.find((c) => c.steps.join('>') === '/home>/pricing');
  assert.strictEqual(two.count, 2); // B (day2) and D (day1)
  store.close();
});

test('funnel: ordered drop-offs over path steps', () => {
  const store = openStore(tmpDbPath());
  seed(store);
  const r = Q.funnel(store.db, {
    ...RANGE,
    steps: [
      { type: 'path', value: '/home' },
      { type: 'path', value: '/pricing' },
      { type: 'path', value: '/checkout' },
    ],
  });
  assert.strictEqual(r[0].entered, 4); // A,B,C,D reach /home
  assert.strictEqual(r[1].entered, 3); // A,B,D reach /pricing
  assert.strictEqual(r[2].entered, 1); // only A reaches /checkout
  assert.strictEqual(r[0].converted, 3);
  assert.strictEqual(r[2].rate, 1 / 4);
});

test('funnel: event step matches custom event name', () => {
  const store = openStore(tmpDbPath());
  seed(store);
  const r = Q.funnel(store.db, {
    ...RANGE,
    steps: [
      { type: 'path', value: '/pricing' },
      { type: 'event', value: 'signup' },
    ],
  });
  assert.strictEqual(r[0].entered, 3); // A,B,D hit /pricing
  assert.strictEqual(r[1].entered, 2); // A and D fire signup after pricing
  store.close();
});

test('heatmap click: aggregated points bucketed by viewport', () => {
  const store = openStore(tmpDbPath());
  seed(store);
  const desktop = Q.heatmap(store.db, { siteId: SITE, path: '/home', vwBucket: 'desktop', kind: 'click' });
  const pt = desktop.find((p) => p.x === 40 && p.y === 10);
  assert.strictEqual(pt.n, 2); // two identical desktop clicks
  assert.ok(!desktop.some((p) => p.x === 12), 'mobile click excluded from desktop bucket');
  const mobile = Q.heatmap(store.db, { siteId: SITE, path: '/home', vwBucket: 'mobile', kind: 'click' });
  assert.strictEqual(mobile.length, 1);
  assert.strictEqual(mobile[0].x, 12);
  store.close();
});

test('heatmap mouse: grid cells summed across events', () => {
  const store = openStore(tmpDbPath());
  seed(store);
  const cells = Q.heatmap(store.db, { siteId: SITE, path: '/home', vwBucket: 'desktop', kind: 'mouse' });
  const c = cells.find((x) => x.col === 3 && x.row === 2);
  assert.strictEqual(c.n, 7); // 5 + 2
  store.close();
});

test('realtime: active visitors + current pages in last 5 min', () => {
  const store = openStore(tmpDbPath());
  const now = Date.now();
  store.insertEvents([
    { ts: now - 60000, site_id: SITE, visitor: 'X', session_id: 'sx', type: 'pageview', path: '/live' },
    { ts: now - 120000, site_id: SITE, visitor: 'Y', session_id: 'sy', type: 'pageview', path: '/live' },
    { ts: now - 10 * 60000, site_id: SITE, visitor: 'Z', session_id: 'sz', type: 'pageview', path: '/old' },
  ]);
  const r = Q.realtime(store.db, { siteId: SITE });
  assert.strictEqual(r.active, 2);
  assert.strictEqual(r.pages[0].path, '/live');
  assert.strictEqual(r.pages[0].n, 2);
  store.close();
});

test('countries: pageview visitors grouped by country DESC, unknown as empty string', () => {
  const store = openStore(tmpDbPath());
  store.insertEvents([
    { ts: at(D2, '10:00'), site_id: SITE, visitor: 'A', session_id: 'sA', type: 'pageview', path: '/home', country: 'US' },
    { ts: at(D2, '10:01'), site_id: SITE, visitor: 'B', session_id: 'sB', type: 'pageview', path: '/home', country: 'US' },
    { ts: at(D2, '10:02'), site_id: SITE, visitor: 'C', session_id: 'sC', type: 'pageview', path: '/home', country: 'DE' },
    { ts: at(D2, '10:03'), site_id: SITE, visitor: 'D', session_id: 'sD', type: 'pageview', path: '/home', country: null },
  ]);
  const rows = Q.countries(store.db, RANGE);
  assert.deepStrictEqual(rows[0], { country: 'US', visitors: 2, visitorsFiltered: 2 });
  assert.ok(rows.some((r) => r.country === 'DE' && r.visitors === 1));
  assert.ok(rows.some((r) => r.country === '' && r.visitors === 1), 'unknown country grouped as empty string');
  store.close();
});

test('realtime: countries field counts distinct active visitors per country in window', () => {
  const store = openStore(tmpDbPath());
  const now = Date.now();
  store.insertEvents([
    { ts: now - 60000, site_id: SITE, visitor: 'X', session_id: 'sx', type: 'pageview', path: '/live', country: 'US' },
    { ts: now - 120000, site_id: SITE, visitor: 'Y', session_id: 'sy', type: 'pageview', path: '/live', country: 'US' },
    { ts: now - 90000, site_id: SITE, visitor: 'W', session_id: 'sw', type: 'pageview', path: '/live', country: 'DE' },
    { ts: now - 10 * 60000, site_id: SITE, visitor: 'Z', session_id: 'sz', type: 'pageview', path: '/old', country: 'FR' },
  ]);
  const r = Q.realtime(store.db, { siteId: SITE });
  const us = r.countries.find((c) => c.country === 'US');
  const de = r.countries.find((c) => c.country === 'DE');
  assert.strictEqual(us.n, 2);
  assert.strictEqual(de.n, 1);
  assert.ok(!r.countries.some((c) => c.country === 'FR'), 'outside 5-min window excluded');
  store.close();
});

test('platforms: browsers/os/devices/langs distinct visitors DESC, blanks excluded', () => {
  const store = openStore(tmpDbPath());
  store.insertEvents([
    { ts: at(D2, '10:00'), site_id: SITE, visitor: 'A', session_id: 'sA', type: 'pageview', path: '/', browser: 'Chrome', os: 'Windows', device: 'desktop', lang: 'en' },
    { ts: at(D2, '10:01'), site_id: SITE, visitor: 'B', session_id: 'sB', type: 'pageview', path: '/', browser: 'Chrome', os: 'macOS', device: 'desktop', lang: 'en' },
    { ts: at(D2, '10:02'), site_id: SITE, visitor: 'C', session_id: 'sC', type: 'pageview', path: '/', browser: 'Safari', os: 'iOS', device: 'mobile', lang: 'fr' },
    { ts: at(D2, '10:03'), site_id: SITE, visitor: 'D', session_id: 'sD', type: 'pageview', path: '/', browser: null, os: null, device: null, lang: null },
  ]);
  const pl = Q.platforms(store.db, RANGE);
  assert.deepStrictEqual(pl.browsers[0], { name: 'Chrome', visitors: 2 });
  assert.ok(pl.browsers.some((r) => r.name === 'Safari' && r.visitors === 1));
  assert.ok(!pl.browsers.some((r) => r.name === '' || r.name === null), 'blank/unknown excluded');
  assert.deepStrictEqual(pl.devices[0], { name: 'desktop', visitors: 2 });
  const langs = Object.fromEntries(pl.langs.map((r) => [r.name, r.visitors]));
  assert.strictEqual(langs.en, 2);
  assert.strictEqual(langs.fr, 1);
  store.close();
});

test('eventsList: custom event counts + uniques', () => {
  const store = openStore(tmpDbPath());
  seed(store);
  const ev = Q.eventsList(store.db, RANGE);
  const signup = ev.find((e) => e.name === 'signup');
  assert.strictEqual(signup.count, 2); // A and D
  assert.strictEqual(signup.uniques, 2);
  store.close();
});

test('outbound: host + page, count + uniques, count desc; ignores other types, range and tag', () => {
  const store = openStore(tmpDbPath());
  const ob = (d, hm, visitor, path, host, extra) => ({ ts: at(d, hm), site_id: SITE, visitor, session_id: 's' + visitor, type: 'outbound', path, name: host, ...extra });
  store.insertEvents([
    ob(D2, '10:00', 'A', '/home', 'apps.apple.com'),
    ob(D2, '10:01', 'A', '/home', 'apps.apple.com'),
    ob(D2, '10:02', 'B', '/home', 'apps.apple.com'),
    ob(D2, '10:03', 'B', '/pricing', 'apps.apple.com', { tag: 'v2' }),
    ob(D1, '10:04', 'C', '/home', 'github.com'),
    ob('2000-01-01', '10:05', 'C', '/home', 'old.example'), // out of range
    { ts: at(D2, '10:06'), site_id: SITE, visitor: 'A', session_id: 'sA', type: 'custom', path: '/home', name: 'signup' },
  ]);
  assert.deepStrictEqual(Q.outbound(store.db, RANGE), [
    { host: 'apps.apple.com', path: '/home', count: 3, uniques: 2 },
    { host: 'apps.apple.com', path: '/pricing', count: 1, uniques: 1 },
    { host: 'github.com', path: '/home', count: 1, uniques: 1 },
  ]);
  assert.deepStrictEqual(Q.outbound(store.db, { ...RANGE, tag: 'v2' }), [{ host: 'apps.apple.com', path: '/pricing', count: 1, uniques: 1 }]);
  assert.strictEqual(Q.outbound(store.db, { ...RANGE, tag: 'none' }).length, 2);
  assert.deepStrictEqual(Q.outbound(store.db, { ...RANGE, siteId: 'other' }), []);
  store.close();
});

// --- excluded paths ----------------------------------------------------------

test('normalizeExcludes: full URLs -> paths, trailing slash stripped, deduped, blanks dropped', () => {
  assert.deepStrictEqual(
    Q.normalizeExcludes(['https://graphicmeat.com/downloads', '/downloads/', '  ', '/download-stats.html?x=1', 42]),
    ['/downloads', '/download-stats.html']
  );
  assert.deepStrictEqual(Q.normalizeExcludes('nope'), []);
});

test('overview: no excludes -> no filtered block', () => {
  const store = openStore(tmpDbPath());
  seed(store);
  assert.strictEqual(Q.overview(store.db, RANGE).filtered, undefined);
  assert.strictEqual(Q.overview(store.db, { ...RANGE, exclude: [] }).filtered, undefined);
  store.close();
});

test('overview: filtered block drops excluded-path pageviews, recomputes bounce + duration', () => {
  const store = openStore(tmpDbPath());
  seed(store);
  // E only ever visits the internal stats page (with a trailing slash) -> gone from filtered.
  store.insertEvents([
    { ts: at(D2, '13:00'), site_id: SITE, visitor: 'E', session_id: 'sE', type: 'pageview', path: '/stats/' },
    { ts: at(D2, '13:01'), site_id: SITE, visitor: 'E', session_id: 'sE', type: 'pageview', path: '/stats' },
    { ts: at(D2, '13:02'), site_id: SITE, visitor: 'E', session_id: 'sE', type: 'duration', path: '/stats', value_int: 9000 },
  ]);
  const o = Q.overview(store.db, { ...RANGE, exclude: ['/stats', '/checkout'] });
  // unfiltered row still counts everything
  assert.strictEqual(o.visitors, 5);
  assert.strictEqual(o.pageviews, 10);
  // filtered: E gone; A loses /checkout -> 7 pageviews (A2 B2 C1 D2)
  assert.strictEqual(o.filtered.visitors, 4);
  assert.strictEqual(o.filtered.pageviews, 7);
  assert.strictEqual(o.filtered.bounceRate, 1 / 4); // sE no longer a session at all
  assert.strictEqual(o.filtered.avgDuration, Math.round(4000 / 7)); // E's 9000ms excluded
  assert.deepStrictEqual(o.excluded, ['/stats', '/checkout']);
  store.close();
});

test('countries: visitorsFiltered alongside visitors, not subtractive', () => {
  const store = openStore(tmpDbPath());
  store.insertEvents([
    { ts: at(D2, '10:00'), site_id: SITE, visitor: 'A', session_id: 'sA', type: 'pageview', path: '/home', country: 'LT' },
    { ts: at(D2, '10:01'), site_id: SITE, visitor: 'A', session_id: 'sA', type: 'pageview', path: '/downloads', country: 'LT' },
    { ts: at(D2, '10:00'), site_id: SITE, visitor: 'B', session_id: 'sB', type: 'pageview', path: '/downloads', country: 'LT' },
    { ts: at(D2, '10:00'), site_id: SITE, visitor: 'C', session_id: 'sC', type: 'pageview', path: '/home', country: 'DE' },
  ]);
  const rows = Q.countries(store.db, { ...RANGE, exclude: ['/downloads'] });
  assert.deepStrictEqual(rows, [
    { country: 'LT', visitors: 2, visitorsFiltered: 1 },
    { country: 'DE', visitors: 1, visitorsFiltered: 1 },
  ]);
  // no list -> both numbers equal
  for (const r of Q.countries(store.db, RANGE)) assert.strictEqual(r.visitorsFiltered, r.visitors);
  store.close();
});

// Download conversions: rate must come from summed counts, be per-visitor-day
// (repeat clicks collapse), and survive a zero-pageview day without NaN.
test('conversions: visitor-day rate, repeat clicks collapse, no divide-by-zero', () => {
  const store = openStore(tmpDbPath());
  seed(store);
  store.insertEvents([
    // A downloads twice from /pricing on D2 -> one converted visitor-day
    { ts: at(D2, '10:05'), site_id: SITE, visitor: 'A', session_id: 'sA', type: 'download', path: '/pricing', name: 'App.dmg' },
    { ts: at(D2, '10:06'), site_id: SITE, visitor: 'A', session_id: 'sA', type: 'download', path: '/pricing', name: 'App.dmg' },
    // D downloads on D1 from /pricing
    { ts: at(D1, '09:05'), site_id: SITE, visitor: 'D', session_id: 'sD', type: 'download', path: '/pricing', name: 'Other.dmg' },
  ]);
  const c = Q.conversions(store.db, RANGE);
  assert.strictEqual(c.base, 4); // A,B,C on D2 + D on D1 (visitor-days)
  assert.strictEqual(c.converted, 2); // A on D2, D on D1 -- A's two clicks count once
  assert.strictEqual(c.rate, 2 / 4);

  const d2 = c.timeseries.find((r) => r.date === D2);
  assert.strictEqual(d2.base, 3);
  assert.strictEqual(d2.converted, 1);

  const pricing = c.paths.find((r) => r.path === '/pricing');
  assert.strictEqual(pricing.base, 3); // A,B on D2 + D on D1
  assert.strictEqual(pricing.converted, 2);
  assert.strictEqual(c.files.find((f) => f.name === 'App.dmg').clicks, 2);

  // empty range -> 0, never NaN
  const none = Q.conversions(store.db, { siteId: SITE, from: '2026-01-01', to: '2026-01-02' });
  assert.strictEqual(none.rate, 0);
  assert.strictEqual(none.converted, 0);
  store.close();
});

test('conversions: excluded paths drop out of both numerator and denominator', () => {
  const store = openStore(tmpDbPath());
  seed(store);
  store.insertEvents([
    { ts: at(D2, '10:05'), site_id: SITE, visitor: 'A', session_id: 'sA', type: 'download', path: '/pricing', name: 'App.dmg' },
  ]);
  const c = Q.conversions(store.db, { ...RANGE, exclude: ['/pricing'] });
  assert.strictEqual(c.converted, 0);
  assert.ok(!c.paths.some((r) => r.path === '/pricing'));
  store.close();
});

// --- tags + compare ----------------------------------------------------------
// Redesign fixture: the old site never set a tag (TD1), the new one ships
// data-tag="v2" (TD2). X1 carries an unrelated tag on TD1.
const TD1 = '2026-08-01';
const TD2 = '2026-09-10';
const ALL = { siteId: SITE, from: TD1, to: TD2 };
function seedTags(store) {
  const ev = (d, hm, visitor, type, extra) => ({ ts: at(d, hm), site_id: SITE, visitor, session_id: 's' + visitor, type, path: '/', ...extra });
  store.insertEvents([
    // old site, untagged
    ev(TD1, '10:00', 'O1', 'pageview'),
    ev(TD1, '10:01', 'O1', 'pageview', { path: '/pricing' }),
    ev(TD1, '10:02', 'O1', 'custom', { name: 'home_cta', props_json: '{"slot":"demo"}' }),
    ev(TD1, '11:00', 'O2', 'pageview'),
    ev(TD1, '12:00', 'X1', 'pageview', { tag: 'other' }),
    // new site, tag v2
    ev(TD2, '10:00', 'N1', 'pageview', { tag: 'v2' }),
    ev(TD2, '10:01', 'N1', 'custom', { tag: 'v2', name: 'home_cta', props_json: '{"slot":"demo"}' }),
    ev(TD2, '10:02', 'N1', 'custom', { tag: 'v2', name: 'home_cta', props_json: '{"slot":"download"}' }),
    ev(TD2, '11:00', 'N2', 'pageview', { tag: 'v2' }),
    ev(TD2, '11:01', 'N2', 'pageview', { tag: 'v2', path: '/pricing' }),
    ev(TD2, '11:02', 'N2', 'custom', { tag: 'v2', name: 'home_cta', props_json: '{"slot":"download"}' }),
    ev(TD2, '12:00', 'N3', 'pageview', { tag: 'v2' }),
    // props_json is stored .slice(0,2048)'d, so it can be invalid JSON
    ev(TD2, '12:01', 'N3', 'custom', { tag: 'v2', name: 'home_cta', props_json: '{"slot":"dem' }),
    ev(TD2, '12:02', 'N3', 'custom', { tag: 'v2', name: 'signup' }),
  ]);
}

test('tag filter: all / none / exact on overview', () => {
  const store = openStore(tmpDbPath());
  seedTags(store);
  const all = Q.overview(store.db, ALL);
  assert.strictEqual(all.visitors, 6);
  assert.strictEqual(all.pageviews, 8);
  assert.strictEqual(Q.overview(store.db, { ...ALL, tag: '' }).visitors, 6, "'' means no filter");
  const none = Q.overview(store.db, { ...ALL, tag: 'none' });
  assert.strictEqual(none.visitors, 2);
  assert.strictEqual(none.pageviews, 3);
  assert.strictEqual(none.bounceRate, 1 / 2);
  const v2 = Q.overview(store.db, { ...ALL, tag: 'v2' });
  assert.strictEqual(v2.visitors, 3);
  assert.strictEqual(v2.pageviews, 4);
  assert.strictEqual(v2.bounceRate, 2 / 3);
  assert.strictEqual(Q.overview(store.db, { ...ALL, tag: 'nope' }).visitors, 0);
  store.close();
});

test('tag filter: all / none / exact on eventsList', () => {
  const store = openStore(tmpDbPath());
  seedTags(store);
  const find = (rows, n) => rows.find((r) => r.name === n);
  assert.deepStrictEqual(find(Q.eventsList(store.db, ALL), 'home_cta'), { name: 'home_cta', count: 5, uniques: 4 });
  assert.deepStrictEqual(Q.eventsList(store.db, { ...ALL, tag: 'none' }), [{ name: 'home_cta', count: 1, uniques: 1 }]);
  const v2 = Q.eventsList(store.db, { ...ALL, tag: 'v2' });
  assert.deepStrictEqual(find(v2, 'home_cta'), { name: 'home_cta', count: 4, uniques: 3 });
  assert.deepStrictEqual(find(v2, 'signup'), { name: 'signup', count: 1, uniques: 1 });
  // the other range reads take the same filter
  assert.strictEqual(Q.pages(store.db, { ...ALL, tag: 'other' })[0].visitors, 1);
  assert.strictEqual(Q.flows(store.db, { ...ALL, tag: 'none' }).length, 2);
  store.close();
});

test('tags: all-time list, newest first, untagged entry always present', () => {
  const store = openStore(tmpDbPath());
  seedTags(store);
  const t = Q.tags(store.db, { siteId: SITE });
  assert.deepStrictEqual(t[0], { tag: 'v2', visitors: 3, pageviews: 4, first: TD2, last: TD2 });
  assert.deepStrictEqual(t.find((r) => r.tag === null), { tag: null, visitors: 2, pageviews: 3, first: TD1, last: TD1 });
  assert.ok(t.some((r) => r.tag === 'other'));
  store.close();

  const empty = openStore(tmpDbPath());
  empty.insertEvents([{ ts: at(TD2), site_id: SITE, visitor: 'A', session_id: 's', type: 'pageview', path: '/', tag: 'v2' }]);
  assert.deepStrictEqual(Q.tags(empty.db, { siteId: SITE }).find((r) => r.tag === null),
    { tag: null, visitors: 0, pageviews: 0, first: null, last: null });
  empty.close();
});

test('compare: untagged vs tag segment, per-segment rates and merged rows', () => {
  const store = openStore(tmpDbPath());
  seedTags(store);
  const c = Q.compare(store.db, { siteId: SITE, a: 'untagged', b: 'tag:v2' });
  assert.strictEqual(c.a.segment, 'untagged');
  assert.strictEqual(c.a.visitors, 2);
  assert.strictEqual(c.a.pageviews, 3);
  assert.strictEqual(c.a.sessions, 2);
  assert.strictEqual(c.a.bounceRate, 1 / 2);
  assert.deepStrictEqual(c.a.events, [{ name: 'home_cta', count: 1, uniques: 1, rate: 1 / 2 }]);
  assert.strictEqual(c.b.visitors, 3);
  assert.strictEqual(c.b.sessions, 3);
  assert.deepStrictEqual(c.rows.map((r) => r.name), ['home_cta', 'signup']);
  assert.deepStrictEqual(c.rows[0], {
    name: 'home_cta',
    a: { count: 1, uniques: 1, rate: 1 / 2 },
    b: { count: 4, uniques: 3, rate: 1 },
    delta: 1 / 2,
    lift: 1,
    sig: false,
  });
  assert.deepStrictEqual(c.rows[1].a, { count: 0, uniques: 0, rate: 0 });
  assert.strictEqual(c.rows[1].delta, 1 / 3);
  store.close();
});

test('compare: tag segment honours from/to; empty segment rates are 0, never NaN', () => {
  const store = openStore(tmpDbPath());
  seedTags(store);
  const c = Q.compare(store.db, { siteId: SITE, from: TD1, to: TD1, a: 'untagged', b: 'tag:v2' });
  assert.strictEqual(c.a.visitors, 2);
  assert.strictEqual(c.b.visitors, 0);
  assert.strictEqual(c.rows[0].b.rate, 0);
  store.close();
});

test('compare: date segments ignore tags', () => {
  const store = openStore(tmpDbPath());
  seedTags(store);
  const c = Q.compare(store.db, { siteId: SITE, a: `date:${TD1}..${TD1}`, b: `date:${TD2}..${TD2}` });
  assert.strictEqual(c.a.segment, `date:${TD1}..${TD1}`);
  assert.strictEqual(c.a.visitors, 3); // O1, O2 and the 'other'-tagged X1
  assert.strictEqual(c.b.visitors, 3);
  store.close();
});

test('compare: by=<prop> splits event names by prop value; missing/invalid props keep the bare name', () => {
  const store = openStore(tmpDbPath());
  seedTags(store);
  const c = Q.compare(store.db, { siteId: SITE, a: 'untagged', b: 'tag:v2', by: 'slot' });
  assert.deepStrictEqual(c.rows.map((r) => r.name), ['home_cta:demo', 'home_cta:download', 'home_cta', 'signup']);
  const dl = c.rows[1];
  assert.deepStrictEqual(dl.b, { count: 2, uniques: 2, rate: 2 / 3 });
  assert.deepStrictEqual(dl.a, { count: 0, uniques: 0, rate: 0 });
  store.close();
});

test('compare: malformed segments or by -> {error}', () => {
  const store = openStore(tmpDbPath());
  const bad = [
    { b: 'untagged' },
    { a: 'untagged' },
    { a: 'foo:bar', b: 'untagged' },
    { a: 'tag:', b: 'untagged' },
    { a: 'tag:has space', b: 'untagged' },
    { a: 'date:2026-09-01', b: 'untagged' },
    { a: 'date:2026-09-10..2026-09-01', b: 'untagged' },
    { a: 'untagged', b: 'tag:v2', by: 'a.b' },
    { a: 'untagged', b: 'tag:v2', by: 'x'.repeat(33) },
  ];
  for (const o of bad) {
    const r = Q.compare(store.db, { siteId: SITE, ...o });
    assert.ok(r.error, JSON.stringify(o) + ' should be rejected');
  }
  store.close();
});

// --- engagement rate ---------------------------------------------------------
const ED = '2026-09-20';
// One session per visitor, one pageview unless a case adds more.
function engagedRate(events, extra = {}) {
  const store = openStore(tmpDbPath());
  const ev = (hm, type, e) => ({ ts: at(ED, hm), site_id: SITE, visitor: 'V', session_id: 'sV', type, path: '/', ...extra, ...e });
  store.insertEvents([ev('10:00', 'pageview'), ...events.map(([hm, type, e]) => ev(hm, type, e))]);
  const o = Q.overview(store.db, { siteId: SITE, from: ED, to: ED });
  store.close();
  return o;
}

test('engagement: one pageview + 12s of visible time is engaged, 9s is not', () => {
  const o = engagedRate([['10:00', 'duration', { value_int: 7000 }], ['10:01', 'duration', { value_int: 5000 }]]);
  assert.strictEqual(o.sessions, 1);
  assert.strictEqual(o.bounceRate, 1); // still a bounce by the old definition
  assert.strictEqual(o.engagedSessions, 1);
  assert.strictEqual(o.engagementRate, 1);
  const short = engagedRate([['10:00', 'duration', { value_int: 9999 }]]);
  assert.strictEqual(short.engagedSessions, 0);
  assert.strictEqual(short.engagementRate, 0);
});

test('engagement: one pageview with only clicks, scrolls and mouse samples is not engaged', () => {
  const o = engagedRate([
    ['10:00', 'click', { x_pct: 10, y_pct: 10, viewport_w: 1440 }],
    ['10:00', 'scroll', { value_int: 90 }],
    ['10:00', 'mouse', { viewport_w: 1440, props_json: '{"1:1":3}' }],
  ]);
  assert.strictEqual(o.sessions, 1);
  assert.strictEqual(o.engagedSessions, 0);
  assert.strictEqual(o.engagementRate, 0);
});

test('engagement: one pageview + an outbound, download, custom or submit event is engaged', () => {
  for (const type of ['outbound', 'download', 'custom', 'submit']) {
    const o = engagedRate([['10:01', type, { name: 'x' }]]);
    assert.strictEqual(o.engagedSessions, 1, type);
    assert.strictEqual(o.engagementRate, 1, type);
  }
});

test('engagement: two pageviews is engaged', () => {
  const o = engagedRate([['10:01', 'pageview', { path: '/pricing' }]]);
  assert.strictEqual(o.bounceRate, 0);
  assert.strictEqual(o.engagedSessions, 1);
  assert.strictEqual(o.engagementRate, 1);
});

test('engagement: a session with no pageview in range is not a session (no orphan engaged count)', () => {
  const store = openStore(tmpDbPath());
  store.insertEvents([
    { ts: at(ED, '10:00'), site_id: SITE, visitor: 'G', session_id: 'sG', type: 'custom', path: '/', name: 'x' },
    { ts: at(ED, '11:00'), site_id: SITE, visitor: 'H', session_id: 'sH', type: 'pageview', path: '/' },
  ]);
  const o = Q.overview(store.db, { siteId: SITE, from: ED, to: ED });
  assert.strictEqual(o.sessions, 1);
  assert.strictEqual(o.engagedSessions, 0);
  assert.strictEqual(o.engagementRate, 0);
  assert.strictEqual(Q.overview(store.db, { siteId: SITE, from: '2026-01-01', to: '2026-01-02' }).engagementRate, 0);
  store.close();
});

test('engagement: same denominator as bounceRate on the shared fixture', () => {
  const store = openStore(tmpDbPath());
  seed(store);
  const o = Q.overview(store.db, RANGE);
  // sA, sB, sD have 2+ pageviews; sC is the lone single-pageview bounce
  assert.strictEqual(o.sessions, 4);
  assert.strictEqual(o.engagedSessions, 3);
  assert.strictEqual(o.engagementRate, 3 / 4);
  store.close();
});

test('engagement: tag filter limits the sessions and the engagement events', () => {
  const store = openStore(tmpDbPath());
  seedTags(store);
  // O1 2 pageviews (engaged), O2 bounce | X1 bounce | N1 pageview+custom, N2 2 pageviews, N3 pageview+custom
  const rate = (tag) => Q.overview(store.db, tag === undefined ? ALL : { ...ALL, tag });
  assert.strictEqual(rate().engagedSessions, 4);
  assert.strictEqual(rate().engagementRate, 4 / 6);
  assert.strictEqual(rate('none').engagementRate, 1 / 2);
  assert.strictEqual(rate('v2').engagedSessions, 3);
  assert.strictEqual(rate('v2').engagementRate, 1);
  assert.strictEqual(rate('other').engagementRate, 0);
  assert.strictEqual(rate('nope').engagementRate, 0);
  store.close();
});

test('engagement: excluded paths are dropped from the filtered block like bounce is', () => {
  const store = openStore(tmpDbPath());
  const ev = (hm, sid, type, e) => ({ ts: at(ED, hm), site_id: SITE, visitor: sid, session_id: sid, type, path: '/', ...e });
  store.insertEvents([
    ev('10:00', 'a', 'pageview'),
    ev('10:01', 'a', 'pageview', { path: '/stats' }), // 2nd pageview is on an excluded page
    ev('11:00', 'b', 'pageview'),
    ev('11:01', 'b', 'custom', { name: 'x' }),
  ]);
  const o = Q.overview(store.db, { siteId: SITE, from: ED, to: ED, exclude: ['/stats'] });
  assert.strictEqual(o.engagementRate, 1);
  assert.strictEqual(o.filtered.sessions, 2);
  assert.strictEqual(o.filtered.engagedSessions, 1); // a is now a single-pageview session
  assert.strictEqual(o.filtered.engagementRate, 1 / 2);
  store.close();
});

test('compare: every segment carries engagementRate (empty segment is 0, never NaN)', () => {
  const store = openStore(tmpDbPath());
  seedTags(store);
  const c = Q.compare(store.db, { siteId: SITE, a: 'untagged', b: 'tag:v2' });
  assert.strictEqual(c.a.engagedSessions, 1);
  assert.strictEqual(c.a.engagementRate, 1 / 2);
  assert.strictEqual(c.b.engagedSessions, 3);
  assert.strictEqual(c.b.engagementRate, 1);
  const empty = Q.compare(store.db, { siteId: SITE, a: 'untagged', b: 'tag:nope' });
  assert.strictEqual(empty.b.engagementRate, 0);
  store.close();
});

test('compareAll: untagged baseline then every tag oldest first, one zero-filled cell per segment', () => {
  const store = openStore(tmpDbPath());
  seedTags(store);
  const c = Q.compareAll(store.db, { siteId: SITE, min: 0 });
  assert.deepStrictEqual(c.segments.map((s) => s.segment), ['untagged', 'tag:other', 'tag:v2']);
  assert.deepStrictEqual(c.segments.map((s) => s.visitors), [2, 1, 3]);
  assert.strictEqual(c.segments[0].bounceRate, 1 / 2);
  assert.strictEqual(c.segments[2].engagementRate, 1);
  assert.deepStrictEqual(c.rows.map((r) => r.name), ['home_cta', 'signup']);
  assert.deepStrictEqual(c.rows[0].cells, [
    { count: 1, uniques: 1, rate: 1 / 2, sig: false },
    { count: 0, uniques: 0, rate: 0, sig: false },
    { count: 4, uniques: 3, rate: 1, sig: false },
  ]);
  assert.deepStrictEqual(c.rows[1].cells.map((x) => x.rate), [0, 0, 1 / 3]);
  store.close();
});

test('compareAll: honours from/to (empty segments rate 0, never NaN) and by=<prop>', () => {
  const store = openStore(tmpDbPath());
  seedTags(store);
  const r = Q.compareAll(store.db, { siteId: SITE, from: TD1, to: TD1, min: 0 });
  assert.deepStrictEqual(r.segments.map((s) => s.visitors), [2, 1, 0]);
  assert.ok(r.rows.every((row) => row.cells.every((x) => Number.isFinite(x.rate))));
  const by = Q.compareAll(store.db, { siteId: SITE, by: 'slot', min: 0 });
  assert.deepStrictEqual(by.rows.map((row) => row.name), ['home_cta:demo', 'home_cta:download', 'home_cta', 'signup']);
  assert.deepStrictEqual(by.rows[1].cells.map((x) => x.uniques), [0, 0, 2]);
  assert.ok(Q.compareAll(store.db, { siteId: SITE, by: 'a.b' }).error);
  store.close();
});

test('compareAll: no untagged traffic -> untagged column omitted; no data at all -> no segments', () => {
  const store = openStore(tmpDbPath());
  store.insertEvents([
    { ts: at(TD1), site_id: SITE, visitor: 'A', session_id: 'sA', type: 'pageview', path: '/', tag: 'v1' },
    { ts: at(TD2), site_id: SITE, visitor: 'B', session_id: 'sB', type: 'pageview', path: '/', tag: 'v2' },
  ]);
  assert.deepStrictEqual(Q.compareAll(store.db, { siteId: SITE, min: 0 }).segments.map((s) => s.segment), ['tag:v1', 'tag:v2']);
  store.close();
  const empty = openStore(tmpDbPath());
  assert.deepStrictEqual(Q.compareAll(empty.db, { siteId: SITE }), { segments: [], rows: [], hidden: 0 });
  empty.close();
});

// ---------- previous-period comparison ----------

test('previousRange: equal-length window ending the day before from', () => {
  assert.deepStrictEqual(Q.previousRange({ from: '2026-07-10', to: '2026-07-16' }), { from: '2026-07-03', to: '2026-07-09' });
  assert.deepStrictEqual(Q.previousRange({ from: '2026-07-16', to: '2026-07-16' }), { from: '2026-07-15', to: '2026-07-15' });
  // crosses a month boundary
  assert.deepStrictEqual(Q.previousRange({ from: '2026-03-01', to: '2026-03-30' }), { from: '2026-01-30', to: '2026-02-28' });
  // 90 and 365 day presets
  assert.deepStrictEqual(Q.previousRange({ from: '2026-07-18', to: '2026-10-15' }), { from: '2026-04-19', to: '2026-07-17' });
  assert.deepStrictEqual(Q.previousRange({ from: '2025-10-17', to: '2026-10-16' }), { from: '2024-10-17', to: '2025-10-16' });
});

test('overview compare: previous period stats alongside current', () => {
  const store = openStore(tmpDbPath());
  seed(store); // D1 (07-15): visitor D, 2 pv; D2 (07-16): A,B,C, 6 pv
  const o = Q.overview(store.db, { siteId: SITE, from: D2, to: D2, compare: true });
  assert.strictEqual(o.visitors, 3);
  assert.strictEqual(o.pageviews, 6);
  assert.strictEqual(o.previous.from, D1);
  assert.strictEqual(o.previous.to, D1);
  assert.strictEqual(o.previous.visitors, 1);
  assert.strictEqual(o.previous.pageviews, 2);
  assert.strictEqual(o.previous.bounceRate, 0);
  assert.deepStrictEqual(o.previous.timeseries.map((t) => t.date), [D1]);
  store.close();
});

test('overview compare: previous honours tag and excluded paths like current', () => {
  const store = openStore(tmpDbPath());
  seed(store);
  const o = Q.overview(store.db, { siteId: SITE, from: D2, to: D2, compare: true, exclude: ['/pricing'] });
  assert.strictEqual(o.previous.pageviews, 2);
  assert.strictEqual(o.previous.filtered.pageviews, 1); // D's /home only
  assert.deepStrictEqual(o.previous.excluded, ['/pricing']);
  store.close();
});

test('overview per-day averages: selected days, clipped to when tracking started and to today', () => {
  const store = openStore(tmpDbPath());
  seed(store); // first event D1 (07-15); D1: 1 visitor, 2 pv; D2 (07-16): 3 visitors, 6 pv
  const avg = (from, to, extra) => {
    const o = Q.overview(store.db, { siteId: SITE, from, to, ...extra });
    return [o.visitorsPerDay, o.pageviewsPerDay];
  };
  assert.deepStrictEqual(avg(D1, D2), [2, 4]);
  assert.deepStrictEqual(avg(D1, '2026-07-18'), [1, 2], 'quiet days count');
  assert.deepStrictEqual(avg('2025-07-17', D2), [2, 4], 'days before tracking started do not');
  assert.deepStrictEqual(avg('2025-01-01', '2025-01-07'), [0, 0], 'range before any data');
  const now = Date.now();
  const iso = (ms) => new Date(ms).toISOString().slice(0, 10);
  const spanned = Math.round((Date.parse(iso(now)) - Date.parse(D1)) / 86400000) + 1;
  assert.deepStrictEqual(avg(D1, iso(now + 30 * 86400000)), [4 / spanned, 8 / spanned], 'future days do not');
  const o = Q.overview(store.db, { siteId: SITE, from: D2, to: D2, compare: true, exclude: ['/pricing'] });
  assert.strictEqual(o.previous.visitorsPerDay, 1);
  assert.strictEqual(o.previous.pageviewsPerDay, 2);
  assert.strictEqual(o.previous.filtered.pageviewsPerDay, 1);
  store.close();
});

test('overview without compare has no previous', () => {
  const store = openStore(tmpDbPath());
  seed(store);
  assert.strictEqual(Q.overview(store.db, RANGE).previous, undefined);
  store.close();
});

// ---------- purchases (success page views) ----------

test('PURCHASE_RE: real success paths and locale copies match; download thank-you and lookalikes do not', () => {
  const yes = ['/purchase-success', '/billing-success.html', '/ja/billing-success.html', '/donate/thanks', '/Checkout/Complete',
    '/order-confirmed.htm', '/payment_thanks', '/en/order/confirmation'];
  const no = ['/thank-you.html', '/success-stories', '/billing-cancel.html', '/', '/purchase', '/donate', '/checkout', '/my-purchase-success-story'];
  for (const p of yes) assert.ok(Q.PURCHASE_RE.test(p), p);
  for (const p of no) assert.ok(!Q.PURCHASE_RE.test(p), p);
});

// P2: a buys (and refreshes the success page), b buys on a locale copy, c donates
// (trailing slash), d downloads (thank-you), e browses lookalikes. P1: f buys.
const P1 = '2026-10-05';
const P2 = '2026-10-06';
function seedPurchases(store) {
  const pv = (d, hm, visitor, path) => ({ ts: at(d, hm), site_id: SITE, visitor, session_id: 's' + visitor, type: 'pageview', path });
  store.insertEvents([
    pv(P2, '10:00', 'a', '/pricing'),
    pv(P2, '10:01', 'a', '/purchase-success'),
    pv(P2, '10:02', 'a', '/purchase-success'),
    pv(P2, '11:00', 'b', '/ja/billing-success.html'),
    pv(P2, '12:00', 'c', '/donate/thanks/'),
    pv(P2, '13:00', 'd', '/thank-you.html'),
    pv(P2, '14:00', 'e', '/success-stories'),
    pv(P2, '14:01', 'e', '/billing-cancel.html'),
    pv(P1, '10:00', 'f', '/purchase-success'),
  ]);
}

test('purchasePaths: auto-detect over all retained pageviews; override list matches exact or as a suffix', () => {
  const store = openStore(tmpDbPath());
  try {
    seedPurchases(store);
    assert.deepStrictEqual(Q.purchasePaths(store.db, { siteId: SITE }), ['/donate/thanks/', '/ja/billing-success.html', '/purchase-success']);
    assert.deepStrictEqual(Q.purchasePaths(store.db, { siteId: SITE, list: [] }), ['/donate/thanks/', '/ja/billing-success.html', '/purchase-success']);
    assert.deepStrictEqual(Q.purchasePaths(store.db, { siteId: SITE, list: ['/billing-success.html'] }), ['/ja/billing-success.html']);
    assert.deepStrictEqual(Q.purchasePaths(store.db, { siteId: SITE, list: ['/thank-you.html', '/donate/thanks'] }), ['/donate/thanks/', '/thank-you.html']);
    assert.deepStrictEqual(Q.purchasePaths(store.db, { siteId: 'other' }), []);
  } finally {
    store.close();
  }
});

test('overview: purchases are visitor-days on purchase pages, in current, previous, filtered and timeseries', () => {
  const store = openStore(tmpDbPath());
  try {
    seedPurchases(store);
    const o = Q.overview(store.db, { siteId: SITE, from: P2, to: P2, compare: true, exclude: ['/purchase-success'] });
    assert.strictEqual(o.purchases, 3); // a once despite the refresh, b, c; never d or e
    assert.deepStrictEqual(o.purchasePaths, ['/donate/thanks/', '/ja/billing-success.html', '/purchase-success']);
    assert.strictEqual(o.timeseries[0].purchases, 3);
    assert.strictEqual(o.previous.purchases, 1); // f on P1
    assert.strictEqual(o.filtered.purchases, 2); // a's purchase page is excluded
    assert.strictEqual(o.previous.filtered.purchases, 0);

    const own = Q.overview(store.db, { siteId: SITE, from: P2, to: P2, purchaseList: ['/thank-you.html'] });
    assert.strictEqual(own.purchases, 1);
    assert.deepStrictEqual(own.purchasePaths, ['/thank-you.html']);

    const none = Q.overview(store.db, { siteId: SITE, from: '2026-01-01', to: '2026-01-01' });
    assert.strictEqual(none.purchases, 0);
  } finally {
    store.close();
  }
});

// ---------- automatic funnels ----------

const FD = '2026-10-10';
// s1-s3 buy (s3 out of order), s4 drops, s5 bounces, s6-s8 download, s9/s10/s12
// sign up (s9 twice), s13/s14 newsletter (2 sessions: under the >= 3 rule).
function seedFunnels(store, tagged) {
  let m = 0;
  const ev = (sid, type, x) => ({ ts: at(FD, '10:00') + m++ * 1000, site_id: SITE, visitor: 'v' + sid, session_id: sid, type, ...x });
  const pv = (sid, path, extra) => ev(sid, 'pageview', { path, ...extra });
  const cu = (sid, name) => ev(sid, 'custom', { path: '/', name });
  store.insertEvents([
    pv('s1', '/', tagged), pv('s1', '/pricing', tagged), pv('s1', '/checkout', tagged), pv('s1', '/purchase-success', tagged),
    pv('s2', '/'), pv('s2', '/pricing'), pv('s2', '/purchase-success'),
    pv('s3', '/pricing'), pv('s3', '/'), pv('s3', '/checkout'), pv('s3', '/purchase-success'),
    pv('s4', '/'), pv('s4', '/pricing'),
    pv('s5', '/'),
    pv('s6', '/'), ev('s6', 'download', { path: '/', name: 'App.dmg' }),
    pv('s7', '/'), pv('s7', '/docs'), ev('s7', 'download', { path: '/docs', name: 'App.dmg' }),
    pv('s8', '/docs'), ev('s8', 'download', { path: '/docs', name: 'App.dmg' }),
    pv('s9', '/'), cu('s9', 'signup'), cu('s9', 'signup'),
    pv('s10', '/'), cu('s10', 'signup'),
    pv('s12', '/blog'), cu('s12', 'signup'),
    pv('s13', '/blog'), cu('s13', 'newsletter'),
    pv('s14', '/blog'), cu('s14', 'newsletter'),
  ]);
}

test('autoFunnels: goals in order (purchase, download, events), >= 3 converting sessions each', () => {
  const store = openStore(tmpDbPath());
  try {
    seedFunnels(store);
    const f = Q.autoFunnels(store.db, { siteId: SITE, from: FD, to: FD });
    assert.deepStrictEqual(f.map((g) => g.goal), ['purchase', 'download', 'event:signup']);
    for (const g of f) assert.strictEqual(g.sessions, 13);
  } finally {
    store.close();
  }
});

test('autoFunnels: steps discovered before the goal, ordered by mean first position, counted over all sessions', () => {
  const store = openStore(tmpDbPath());
  try {
    seedFunnels(store);
    const [buy, dl, signup] = Q.autoFunnels(store.db, { siteId: SITE, from: FD, to: FD });
    // support: / 3, /pricing 3, /checkout 2 of 3; position puts / before /pricing. /checkout
    // is left out: only s1 walks all three in order, under the 2-session floor.
    assert.deepStrictEqual(buy.steps.map((s) => [s.step, s.type, s.entered]), [
      ['All sessions', 'all', 13], ['/', 'path', 9], ['/pricing', 'path', 3], ['Purchase', 'purchase', 2],
    ]);
    assert.deepStrictEqual([buy.converted, buy.rate, buy.coverage], [3, 3 / 13, 2 / 3]);
    assert.strictEqual(buy.steps[1].rate, 9 / 13);
    assert.ok(buy.label);

    assert.deepStrictEqual(dl.steps.map((s) => [s.step, s.type, s.entered]), [
      ['All sessions', 'all', 13], ['/', 'path', 9], ['Download', 'download', 2],
    ]);
    assert.deepStrictEqual([dl.converted, dl.coverage], [3, 2 / 3]); // / then /docs is s7 alone: /docs left out

    // /blog is in one converting session only: under the >= 2 sessions floor; goal token never a step
    assert.deepStrictEqual(signup.steps.map((s) => [s.step, s.type, s.entered]), [
      ['All sessions', 'all', 13], ['/', 'path', 9], ['signup', 'event', 2],
    ]);
    assert.deepStrictEqual([signup.converted, signup.rate, signup.coverage], [3, 3 / 13, 2 / 3]);
  } finally {
    store.close();
  }
});

test('autoFunnels: steps that never share a session are not chained into a path nobody walked', () => {
  const store = openStore(tmpDbPath());
  try {
    let m = 0;
    const ev = (sid, type, x) => ({ ts: at(FD, '10:00') + m++ * 1000, site_id: SITE, visitor: 'v' + sid, session_id: sid, type, ...x });
    // Half the converters come through /a, half through /b: each has the support, together they cover nobody.
    store.insertEvents(
      ['a1', 'a2', 'b1', 'b2'].flatMap((sid) => [
        ev(sid, 'pageview', { path: '/' + sid[0] }),
        ev(sid, 'custom', { path: '/' + sid[0], name: 'tour' }),
      ])
    );
    const [tour] = Q.autoFunnels(store.db, { siteId: SITE, from: FD, to: FD });
    assert.deepStrictEqual(tour.steps.map((s) => [s.step, s.entered]), [['All sessions', 4], ['/a', 2], ['tour', 2]]);
    assert.deepStrictEqual([tour.converted, tour.coverage], [4, 0.5]);
  } finally {
    store.close();
  }
});

test('autoFunnels: tag filter, purchase override list, empty range', () => {
  const store = openStore(tmpDbPath());
  try {
    seedFunnels(store, { tag: 'v2' });
    assert.deepStrictEqual(Q.autoFunnels(store.db, { siteId: SITE, from: FD, to: FD, tag: 'v2' }), []); // one buyer only
    const own = Q.autoFunnels(store.db, { siteId: SITE, from: FD, to: FD, purchaseList: ['/pricing'] });
    assert.strictEqual(own[0].goal, 'purchase');
    assert.strictEqual(own[0].converted, 4); // s1-s4 reached /pricing
    assert.deepStrictEqual(Q.autoFunnels(store.db, { siteId: SITE, from: '2026-01-01', to: '2026-01-01' }), []);
  } finally {
    store.close();
  }
});

// ---------- goal picker ----------

// Events per session: big1-big4 in 5/5/4/4 sessions, web_checkout_start in 3 (6th by volume).
function seedGoalVolume(store) {
  let m = 0;
  const cu = (sid, name) => ({ ts: at(FD, '11:00') + m++ * 1000, site_id: SITE, visitor: 'v' + sid, session_id: sid, type: 'custom', path: '/', name });
  const rows = [];
  for (let i = 1; i <= 5; i++) {
    const sid = 'g' + i;
    rows.push({ ts: at(FD, '11:00') + m++ * 1000, site_id: SITE, visitor: 'v' + sid, session_id: sid, type: 'pageview', path: '/' });
    rows.push(cu(sid, 'big1'), cu(sid, 'big2'));
    if (i <= 4) rows.push(cu(sid, 'big3'), cu(sid, 'big4'));
    if (i <= 3) rows.push(cu(sid, 'web_checkout_start'));
  }
  store.insertEvents(rows);
}

test('autoFunnels goalList: a picked event outside the top 4 gets a funnel', () => {
  const store = openStore(tmpDbPath());
  try {
    seedGoalVolume(store);
    const auto = Q.autoFunnels(store.db, { siteId: SITE, from: FD, to: FD });
    assert.deepStrictEqual(auto.map((g) => g.goal), ['event:big1', 'event:big2', 'event:big3', 'event:big4']);
    const f = Q.autoFunnels(store.db, { siteId: SITE, from: FD, to: FD, goalList: ['web_checkout_start'] });
    assert.deepStrictEqual(f.map((g) => g.goal), ['event:web_checkout_start']);
    assert.deepStrictEqual([f[0].label, f[0].converted, f[0].steps.at(-1).type], ['web_checkout_start', 3, 'event']);
    // empty list = automatic
    assert.deepStrictEqual(Q.autoFunnels(store.db, { siteId: SITE, from: FD, to: FD, goalList: [] }), auto);
  } finally {
    store.close();
  }
});

test('autoFunnels goalList: unpicked events are gone, purchase and download stay first', () => {
  const store = openStore(tmpDbPath());
  try {
    seedFunnels(store);
    assert.deepStrictEqual(Q.autoFunnels(store.db, { siteId: SITE, from: FD, to: FD, goalList: ['nope'] }).map((g) => g.goal), ['purchase', 'download']);
  } finally {
    store.close();
  }
});

test('autoFunnels goalList: a picked event under 3 converting sessions is omitted', () => {
  const store = openStore(tmpDbPath());
  try {
    seedFunnels(store);
    const f = Q.autoFunnels(store.db, { siteId: SITE, from: FD, to: FD, goalList: ['newsletter', 'signup'] });
    assert.deepStrictEqual(f.map((g) => g.goal), ['purchase', 'download', 'event:signup']);
  } finally {
    store.close();
  }
});

test('autoFunnels goalList: list order, first 8 only', () => {
  const store = openStore(tmpDbPath());
  try {
    let m = 0;
    const rows = [];
    const names = ['e1', 'e2', 'e3', 'e4', 'e5', 'e6', 'e7', 'e8', 'e9'];
    for (const sid of ['x1', 'x2', 'x3']) {
      for (const n of names) rows.push({ ts: at(FD, '12:00') + m++ * 1000, site_id: SITE, visitor: 'v' + sid, session_id: sid, type: 'custom', path: '/', name: n });
    }
    store.insertEvents(rows);
    const list = ['e9', 'e3', 'e1', 'e7', 'e2', 'e8', 'e4', 'e6', 'e5'];
    const f = Q.autoFunnels(store.db, { siteId: SITE, from: FD, to: FD, goalList: list });
    assert.deepStrictEqual(f.map((g) => g.goal), list.slice(0, 8).map((n) => 'event:' + n));
  } finally {
    store.close();
  }
});

test('goalEvents: custom names by distinct sessions desc then name, in range, max 50', () => {
  const store = openStore(tmpDbPath());
  try {
    let m = 0;
    const ev = (sid, day, type, name) => ({ ts: at(day, '10:00') + m++ * 1000, site_id: SITE, visitor: 'v' + sid, session_id: sid, type, path: '/', name });
    store.insertEvents([
      ev('a', FD, 'custom', 'zeta'), ev('b', FD, 'custom', 'zeta'),
      ev('a', FD, 'custom', 'alpha'), ev('b', FD, 'custom', 'alpha'),
      ev('a', FD, 'custom', 'solo'), ev('a', FD, 'custom', 'solo'), ev('a', FD, 'custom', 'solo'), // one session, three fires
      ev('c', FD, 'download', 'App.dmg'), ev('d', FD, 'download', 'App.dmg'), ev('e', FD, 'download', 'App.dmg'),
      ev('c', FD, 'pageview', null),
      ev('c', FD, 'custom', ''), ev('d', FD, 'custom', ''), ev('e', FD, 'custom', ''),
      ev('c', FD, 'custom', null),
      ev('f', '2026-10-09', 'custom', 'old'), ev('g', '2026-10-09', 'custom', 'old'), ev('h', '2026-10-09', 'custom', 'old'),
    ]);
    assert.deepStrictEqual(Q.goalEvents(store.db, { siteId: SITE, from: FD, to: FD }), [
      { name: 'alpha', sessions: 2 }, { name: 'zeta', sessions: 2 }, { name: 'solo', sessions: 1 },
    ]);
    const many = [];
    for (let i = 0; i < 55; i++) many.push(ev('m' + i, FD, 'custom', 'n' + String(i).padStart(2, '0')));
    store.insertEvents(many);
    const all = Q.goalEvents(store.db, { siteId: SITE, from: FD, to: FD });
    assert.strictEqual(all.length, 50);
    assert.deepStrictEqual(all.slice(0, 4).map((e) => e.name), ['alpha', 'zeta', 'n00', 'n01']);
  } finally {
    store.close();
  }
});

// ---------- compare: significance, goals, small deploys ----------

test('sig: two-proportion z-test at 95%, false under 30 per side or with no variance', () => {
  assert.strictEqual(Q.sig(10, 100, 30, 100), true);
  assert.strictEqual(Q.sig(30, 100, 10, 100), true);
  assert.strictEqual(Q.sig(10, 100, 12, 100), false);
  assert.strictEqual(Q.sig(5, 20, 15, 20), false);
  assert.strictEqual(Q.sig(0, 29, 29, 29), false);
  assert.strictEqual(Q.sig(0, 100, 0, 100), false);
  assert.strictEqual(Q.sig(100, 100, 100, 100), false);
});

test('compare: segments carry download + purchase goals; goal rows and event rows carry lift and sig', () => {
  const store = openStore(tmpDbPath());
  try {
    seedTags(store);
    const ev = (hm, visitor, type, extra) => ({ ts: at(TD2, hm), site_id: SITE, visitor, session_id: 's' + visitor, type, tag: 'v2', ...extra });
    store.insertEvents([
      ev('10:05', 'N1', 'download', { path: '/', name: 'App.dmg' }),
      ev('10:06', 'N1', 'download', { path: '/', name: 'App.dmg' }),
      ev('11:05', 'N2', 'pageview', { path: '/purchase-success' }),
    ]);
    const c = Q.compare(store.db, { siteId: SITE, a: 'untagged', b: 'tag:v2' });
    assert.deepStrictEqual(c.a.goals, { download: { uniques: 0, rate: 0 }, purchase: { uniques: 0, rate: 0 } });
    assert.deepStrictEqual(c.b.goals, { download: { uniques: 1, rate: 1 / 3 }, purchase: { uniques: 1, rate: 1 / 3 } });
    assert.deepStrictEqual(c.goals.map((g) => g.goal), ['download', 'purchase']);
    assert.deepStrictEqual(c.goals[0], {
      goal: 'download', label: 'Download rate', a: { uniques: 0, rate: 0 }, b: { uniques: 1, rate: 1 / 3 }, delta: 1 / 3, lift: null, sig: false,
    });
    const own = Q.compare(store.db, { siteId: SITE, a: 'untagged', b: 'tag:v2', purchaseList: ['/pricing'] });
    assert.deepStrictEqual(own.a.goals.purchase, { uniques: 1, rate: 1 / 2 }); // O1 saw /pricing
    const signup = c.rows.find((r) => r.name === 'signup');
    assert.strictEqual(signup.lift, null);
    assert.strictEqual(signup.sig, false);
  } finally {
    store.close();
  }
});

test('compareAll: min hides small versions (counted), first/last per segment, sig vs the previous shown segment', () => {
  const store = openStore(tmpDbPath());
  try {
    const rows = [];
    const add = (d, tag, n, conv) => {
      for (let i = 0; i < n; i++) {
        const v = tag + i;
        rows.push({ ts: at(d, '10:00'), site_id: SITE, visitor: v, session_id: 's' + v, type: 'pageview', path: '/', tag });
        if (i < conv) {
          rows.push({ ts: at(d, '10:01'), site_id: SITE, visitor: v, session_id: 's' + v, type: 'custom', path: '/', name: 'cta', tag });
          rows.push({ ts: at(d, '10:02'), site_id: SITE, visitor: v, session_id: 's' + v, type: 'download', path: '/', name: 'A.dmg', tag });
        }
      }
    };
    add('2026-10-01', 'v1', 40, 4);
    add('2026-10-02', 'v1', 0, 0);
    add('2026-10-03', 'tiny', 1, 1);
    add('2026-10-04', 'v2', 40, 20);
    rows.push({ ts: at('2026-10-05', '09:00'), site_id: SITE, visitor: 'late', session_id: 'slate', type: 'custom', path: '/', name: 'x', tag: 'v2' });
    store.insertEvents(rows);

    const def = Q.compareAll(store.db, { siteId: SITE });
    assert.deepStrictEqual([def.segments.length, def.hidden], [0, 3]); // default min 50
    const c = Q.compareAll(store.db, { siteId: SITE, min: 30 });
    assert.deepStrictEqual(c.segments.map((s) => s.segment), ['tag:v1', 'tag:v2']);
    assert.strictEqual(c.hidden, 1);
    assert.deepStrictEqual(c.segments.map((s) => [s.first, s.last]), [['2026-10-01', '2026-10-01'], ['2026-10-04', '2026-10-05']]);
    assert.strictEqual(c.segments[0].goals.download.sig, false);
    assert.strictEqual(c.segments[1].goals.download.rate, 1 / 2);
    assert.strictEqual(c.segments[1].goals.download.sig, true); // 4/40 -> 20/40
    const cta = c.rows.find((r) => r.name === 'cta');
    assert.deepStrictEqual(cta.cells.map((x) => x.sig), [false, true]);
    assert.strictEqual(Q.compareAll(store.db, { siteId: SITE, min: 0 }).segments.length, 3);
  } finally {
    store.close();
  }
});
