'use strict';
const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const request = require('supertest');
const analytics = require('../src/index');
const { buildDashboard } = require('../scripts/build');
const { tmpDbPath } = require('./helpers');

const KEY = 'secret-api-key';

function makeApp() {
  const mw = analytics({ siteId: 'test', dbPath: tmpDbPath(), apiKey: KEY });
  const server = http.createServer((req, res) =>
    mw(req, res, () => {
      res.statusCode = 404;
      res.end();
    })
  );
  return { mw, server };
}

test('api requires auth: no key -> 401', async () => {
  const { mw, server } = makeApp();
  await request(server).get('/gm/api/overview').expect(401);
  mw.stop();
});

test('api bad key -> 401', async () => {
  const { mw, server } = makeApp();
  await request(server).get('/gm/api/overview').set('Authorization', 'Bearer wrong').expect(401);
  mw.stop();
});

test('api good key -> 200 JSON', async () => {
  const { mw, server } = makeApp();
  const res = await request(server)
    .get('/gm/api/overview')
    .set('Authorization', 'Bearer ' + KEY)
    .expect(200)
    .expect('Content-Type', /json/);
  assert.ok('visitors' in res.body && 'timeseries' in res.body);
  mw.stop();
});

// track() is the server-side conversion hook the /download redirect routes call;
// it must land in the events table and surface through /gm/api/conversions.
test('conversions: track() records a download attributed to the Referer page', async () => {
  const { mw, server } = makeApp();
  const req = {
    url: '/download/meatpad',
    headers: {
      'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Safari/605',
      host: 'example.com',
      referer: 'https://example.com/meatpad',
    },
    socket: { remoteAddress: '1.2.3.4' },
  };
  assert.strictEqual(mw.track(req, { type: 'pageview', path: '/meatpad' }), true);
  assert.strictEqual(mw.track(req, { name: 'meatpad' }), true);
  assert.strictEqual(mw.track({ headers: { 'user-agent': 'Googlebot/2.1' } }, { name: 'x' }), false);
  mw.collector.flush();

  const res = await request(server)
    .get('/gm/api/conversions')
    .set('Authorization', 'Bearer ' + KEY)
    .expect(200)
    .expect('Content-Type', /json/);
  assert.strictEqual(res.body.converted, 1);
  assert.strictEqual(res.body.base, 1);
  assert.strictEqual(res.body.rate, 1);
  assert.deepStrictEqual(res.body.paths[0].path, '/meatpad'); // the page, not /download/meatpad
  assert.strictEqual(res.body.files[0].name, 'meatpad');
  mw.stop();
});

test('magic link login: wrong key -> 401, correct -> cookie, cookie session mints a bearer usable on the API', async () => {
  const { mw, server } = makeApp();
  await request(server).get('/_analytics/login?key=nope').expect(401);

  const res = await request(server).get('/_analytics/login?key=' + KEY).expect(302);
  const cookie = res.headers['set-cookie'][0];
  assert.match(cookie, /gm_dash=/);
  assert.match(cookie, /HttpOnly/);
  assert.match(cookie, /Path=\/_analytics/);
  assert.match(cookie, /SameSite=Strict/);

  // session cookie works directly as API auth
  await request(server).get('/gm/api/realtime').set('Cookie', cookie).expect(200);
  mw.stop();
});

test('dashboard HTML served, self-contained, <= 72KB', async () => {
  buildDashboard(); // ensure dist/dashboard.html exists + within gate
  const { mw, server } = makeApp();
  const res = await request(server).get('/_analytics').expect(200).expect('Content-Type', /html/);
  const bytes = Buffer.byteLength(res.text, 'utf8');
  assert.ok(bytes <= 72 * 1024, 'dashboard ' + bytes + ' bytes <= 72KB');
  assert.ok(!/%TOKEN%/.test(res.text), 'token placeholder was substituted');
  assert.ok(!/%PREVIEW%/.test(res.text), 'preview placeholder was substituted');
  assert.ok(!/https?:\/\//.test(res.text), 'no external hosts');
  mw.stop();
});

test('previewPath lands in dashboard HTML for the heatmap iframe', async () => {
  const mw = analytics({ siteId: 'test', dbPath: tmpDbPath(), previewPath: '/s/x/preview' });
  const server = http.createServer((req, res) => mw(req, res, () => res.end()));
  const res = await request(server).get('/_analytics').expect(200);
  assert.ok(res.text.includes("var PREVIEW = '/s/x/preview'"), 'PREVIEW substituted');
  assert.ok(mw.auth.checkHeat(mw.auth.makeHeatToken()), 'checkHeat accepts fresh heat token');
  assert.ok(!mw.auth.checkHeat('h123.bogus'), 'checkHeat rejects bad token');
  assert.throws(() => analytics({ siteId: 'x', dbPath: tmpDbPath(), previewPath: 'https://evil.example' }));
  mw.stop();
});

test('heat token authorizes only the heatmap route', async () => {
  const { mw, server } = makeApp();
  const t = mw.auth.makeHeatToken();
  await request(server).get('/gm/api/heatmap?path=/&vw=desktop&type=click&t=' + t).expect(200);
  // same token must not open other endpoints
  await request(server).get('/gm/api/overview?t=' + t).expect(401);
  mw.stop();
});

test('api good key -> /gm/api/countries returns array', async () => {
  const { mw, server } = makeApp();
  const res = await request(server)
    .get('/gm/api/countries')
    .set('Authorization', 'Bearer ' + KEY)
    .expect(200)
    .expect('Content-Type', /json/);
  assert.ok(Array.isArray(res.body));
  mw.stop();
});

test('/gm/world.svg -> served with no auth required', async () => {
  const { mw, server } = makeApp();
  const res = await request(server).get('/gm/world.svg').expect(200);
  assert.match(res.headers['content-type'], /svg/);
  mw.stop();
});

test('/gm/world.svg -> 404 when the asset file is absent', async () => {
  const path = require('node:path');
  const fs = require('node:fs');
  const real = path.join(__dirname, '..', 'src', 'dashboard', 'world.svg');
  const tmp = real + '.bak';
  fs.renameSync(real, tmp);
  try {
    const { mw, server } = makeApp();
    await request(server).get('/gm/world.svg').expect(404);
    mw.stop();
  } finally {
    fs.renameSync(tmp, real);
  }
});

test('gm-overlay.js is served', async () => {
  const { mw, server } = makeApp();
  const res = await request(server).get('/gm-overlay.js').expect(200);
  assert.match(res.headers['content-type'], /javascript/);
  assert.match(res.text, /export function init/);
  mw.stop();
});

test('excluded paths: session-only settings route persists list, API applies it', async () => {
  const { mw, server } = makeApp();
  await request(server).get('/_analytics/api/excludes').expect(401);
  await request(server).post('/_analytics/api/excludes').send({ paths: ['/x'] }).expect(401);

  const login = await request(server).get('/_analytics/login?key=' + KEY).expect(302);
  const cookie = login.headers['set-cookie'][0].split(';')[0];
  const saved = await request(server)
    .post('/_analytics/api/excludes')
    .set('Cookie', cookie)
    .send({ paths: ['https://example.com/downloads/', '/downloads'] })
    .expect(200);
  assert.deepStrictEqual(saved.body, { paths: ['/downloads'] });
  const got = await request(server).get('/_analytics/api/excludes').set('Cookie', cookie).expect(200);
  assert.deepStrictEqual(got.body, { paths: ['/downloads'] });
  await request(server).post('/_analytics/api/excludes').set('Cookie', cookie).send({ nope: 1 }).expect(400);

  const today = new Date().toISOString().slice(0, 10);
  mw.store.insertEvents([
    { ts: Date.now(), site_id: 'test', visitor: 'A', session_id: 'sA', type: 'pageview', path: '/', country: 'LT' },
    { ts: Date.now(), site_id: 'test', visitor: 'B', session_id: 'sB', type: 'pageview', path: '/downloads', country: 'LT' },
  ]);
  const auth = { Authorization: 'Bearer ' + KEY };
  const o = await request(server).get(`/gm/api/overview?from=${today}&to=${today}`).set(auth).expect(200);
  assert.strictEqual(o.body.visitors, 2);
  assert.strictEqual(o.body.filtered.visitors, 1);
  assert.deepStrictEqual(o.body.excluded, ['/downloads']);
  const c = await request(server).get(`/gm/api/countries?from=${today}&to=${today}`).set(auth).expect(200);
  assert.deepStrictEqual(c.body, [{ country: 'LT', visitors: 2, visitorsFiltered: 1 }]);
  mw.stop();
});

test('tags + compare: need dashboard auth like every /gm/api/* route; heat token does not open them', async () => {
  const { mw, server } = makeApp();
  const t = mw.auth.makeHeatToken();
  for (const p of ['/gm/api/tags', '/gm/api/compare?a=untagged&b=tag:v2', '/gm/api/compare?all=1']) {
    await request(server).get(p).expect(401);
    await request(server).get(p + (p.includes('?') ? '&' : '?') + 't=' + t).expect(401);
  }
  mw.stop();
});

test('tags + compare + ?tag= filter over HTTP', async () => {
  const { mw, server } = makeApp();
  const today = new Date().toISOString().slice(0, 10);
  const ev = (visitor, type, extra) => ({ ts: Date.now(), site_id: 'test', visitor, session_id: 's' + visitor, type, path: '/', ...extra });
  mw.store.insertEvents([
    ev('A', 'pageview'),
    ev('B', 'pageview', { tag: 'redesign-2026-09' }),
    ev('B', 'custom', { tag: 'redesign-2026-09', name: 'home_cta', props_json: '{"cta":"demo"}' }),
  ]);
  const auth = { Authorization: 'Bearer ' + KEY };

  const tags = await request(server).get('/gm/api/tags').set(auth).expect(200).expect('Content-Type', /json/);
  assert.deepStrictEqual(tags.body.map((r) => r.tag), ['redesign-2026-09', null]);

  const q = `from=${today}&to=${today}`;
  const all = await request(server).get(`/gm/api/overview?${q}`).set(auth).expect(200);
  const none = await request(server).get(`/gm/api/overview?${q}&tag=none`).set(auth).expect(200);
  const one = await request(server).get(`/gm/api/events?${q}&tag=redesign-2026-09`).set(auth).expect(200);
  assert.strictEqual(all.body.visitors, 2);
  assert.strictEqual(none.body.visitors, 1);
  assert.deepStrictEqual(one.body, [{ name: 'home_cta', count: 1, uniques: 1 }]);

  const c = await request(server)
    .get('/gm/api/compare?a=untagged&b=tag:redesign-2026-09&by=cta')
    .set(auth)
    .expect(200);
  assert.strictEqual(c.body.a.segment, 'untagged');
  assert.strictEqual(c.body.b.visitors, 1);
  assert.strictEqual(c.body.b.engagementRate, 1); // pageview + custom event
  assert.strictEqual(c.body.a.engagementRate, 0); // lone pageview
  assert.strictEqual(all.body.engagedSessions, 1);
  assert.strictEqual(all.body.engagementRate, 1 / 2);
  assert.deepStrictEqual(c.body.rows, [
    { name: 'home_cta:demo', a: { count: 0, uniques: 0, rate: 0 }, b: { count: 1, uniques: 1, rate: 1 }, delta: 1, lift: null, sig: false },
  ]);

  const bad = await request(server).get('/gm/api/compare?a=untagged&b=nope').set(auth).expect(400).expect('Content-Type', /json/);
  assert.ok(bad.body.error);

  const every = await request(server).get('/gm/api/compare?all=1&min=0&by=cta').set(auth).expect(200);
  assert.deepStrictEqual(every.body.segments.map((s) => [s.segment, s.visitors]), [['untagged', 1], ['tag:redesign-2026-09', 1]]);
  assert.deepStrictEqual(every.body.rows, [
    { name: 'home_cta:demo', cells: [{ count: 0, uniques: 0, rate: 0, sig: false }, { count: 1, uniques: 1, rate: 1, sig: false }] },
  ]);
  const badBy = await request(server).get('/gm/api/compare?all=1&by=a.b').set(auth).expect(400);
  assert.ok(badBy.body.error);
  mw.stop();
});

test('events: ?by=<prop> splits names over HTTP; bad prop key -> 400', async () => {
  const { mw, server } = makeApp();
  const today = new Date().toISOString().slice(0, 10);
  const ev = (visitor, props) => ({ ts: Date.now(), site_id: 'test', visitor, session_id: 's' + visitor, type: 'custom', path: '/', name: 'product_action', props_json: props });
  mw.store.insertEvents([ev('A', '{"action":"download"}'), ev('B', '{"action":"download"}'), ev('C', '{"action":"donate"}')]);
  const auth = { Authorization: 'Bearer ' + KEY };
  const q = `from=${today}&to=${today}`;

  const plain = await request(server).get(`/gm/api/events?${q}`).set(auth).expect(200);
  assert.deepStrictEqual(plain.body, [{ name: 'product_action', count: 3, uniques: 3 }]);
  const by = await request(server).get(`/gm/api/events?${q}&by=action`).set(auth).expect(200);
  assert.deepStrictEqual(by.body, [
    { name: 'product_action:download', count: 2, uniques: 2 },
    { name: 'product_action:donate', count: 1, uniques: 1 },
  ]);
  // a key that could break out of the JSON path is rejected, not passed to SQLite
  await request(server).get(`/gm/api/events?${q}&by=${encodeURIComponent('a"b')}`).set(auth).expect(400).expect('Content-Type', /json/);
  mw.stop();
});

test('outbound: needs auth; lists host + page with counts over HTTP', async () => {
  const { mw, server } = makeApp();
  await request(server).get('/gm/api/outbound').expect(401);
  const today = new Date().toISOString().slice(0, 10);
  const ev = (visitor, path, name, tag) => ({ ts: Date.now(), site_id: 'test', visitor, session_id: 's' + visitor, type: 'outbound', path, name, tag });
  mw.store.insertEvents([
    ev('A', '/', 'apps.apple.com'),
    ev('B', '/', 'apps.apple.com'),
    ev('B', '/', 'apps.apple.com'),
    ev('A', '/blog', 'github.com', 'v2'),
  ]);
  const auth = { Authorization: 'Bearer ' + KEY };
  const q = `from=${today}&to=${today}`;
  const all = await request(server).get(`/gm/api/outbound?${q}`).set(auth).expect(200).expect('Content-Type', /json/);
  assert.deepStrictEqual(all.body, [
    { host: 'apps.apple.com', path: '/', count: 3, uniques: 2 },
    { host: 'github.com', path: '/blog', count: 1, uniques: 1 },
  ]);
  const v2 = await request(server).get(`/gm/api/outbound?${q}&tag=v2`).set(auth).expect(200);
  assert.deepStrictEqual(v2.body, [{ host: 'github.com', path: '/blog', count: 1, uniques: 1 }]);
  mw.stop();
});

test('overview ?compare=prev adds the previous period; absent -> none', async () => {
  const { mw, server } = makeApp();
  const auth = ['Authorization', 'Bearer ' + KEY];
  const plain = await request(server).get('/gm/api/overview?from=2026-07-10&to=2026-07-16').set(...auth).expect(200);
  assert.strictEqual(plain.body.previous, undefined);
  const cmp = await request(server).get('/gm/api/overview?from=2026-07-10&to=2026-07-16&compare=prev').set(...auth).expect(200);
  assert.strictEqual(cmp.body.previous.from, '2026-07-03');
  assert.strictEqual(cmp.body.previous.to, '2026-07-09');
  assert.ok('visitors' in cmp.body.previous && 'timeseries' in cmp.body.previous);
  mw.stop();
});

test('purchase pages: session-only settings route, override list normalized, overview counts it', async () => {
  const { mw, server } = makeApp();
  try {
    await request(server).get('/_analytics/api/purchases').expect(401);
    await request(server).post('/_analytics/api/purchases').send({ paths: ['/x'] }).expect(401);
    await request(server).get('/_analytics/api/purchases').set('Authorization', 'Bearer ' + KEY).expect(401); // api key is not a session

    const today = new Date().toISOString().slice(0, 10);
    mw.store.insertEvents([
      { ts: Date.now(), site_id: 'test', visitor: 'A', session_id: 'sA', type: 'pageview', path: '/ja/billing-success.html' },
      { ts: Date.now(), site_id: 'test', visitor: 'B', session_id: 'sB', type: 'pageview', path: '/thank-you.html' },
    ]);
    const login = await request(server).get('/_analytics/login?key=' + KEY).expect(302);
    const cookie = login.headers['set-cookie'][0].split(';')[0];
    const auto = await request(server).get('/_analytics/api/purchases').set('Cookie', cookie).expect(200);
    assert.deepStrictEqual(auto.body, { paths: [], detected: ['/ja/billing-success.html'] });

    const saved = await request(server)
      .post('/_analytics/api/purchases')
      .set('Cookie', cookie)
      .send({ paths: ['https://example.com/thank-you.html/', '/thank-you.html', ''] })
      .expect(200);
    assert.deepStrictEqual(saved.body, { paths: ['/thank-you.html'], detected: ['/thank-you.html'] });
    const got = await request(server).get('/_analytics/api/purchases').set('Cookie', cookie).expect(200);
    assert.deepStrictEqual(got.body, saved.body);
    await request(server).post('/_analytics/api/purchases').set('Cookie', cookie).send({ nope: 1 }).expect(400);

    const o = await request(server).get(`/gm/api/overview?from=${today}&to=${today}`).set('Authorization', 'Bearer ' + KEY).expect(200);
    assert.strictEqual(o.body.purchases, 1);
    assert.deepStrictEqual(o.body.purchasePaths, ['/thank-you.html']);
  } finally {
    mw.stop();
    server.close();
  }
});

test('funnel goals: session-only route, list normalized, autofunnels honours it', async () => {
  const { mw, server } = makeApp();
  try {
    await request(server).get('/_analytics/api/goals').expect(401);
    await request(server).post('/_analytics/api/goals').send({ goals: ['a'] }).expect(401);
    await request(server).get('/_analytics/api/goals').set('Authorization', 'Bearer ' + KEY).expect(401); // api key is not a session
    await request(server).post('/_analytics/api/goals').set('Authorization', 'Bearer ' + KEY).send({ goals: ['a'] }).expect(401);

    const today = new Date().toISOString().slice(0, 10);
    const rows = [];
    let m = 0;
    for (const v of ['a', 'b', 'c', 'd']) {
      rows.push({ ts: Date.now() + m++, site_id: 'test', visitor: v, session_id: 's' + v, type: 'pageview', path: '/' });
      rows.push({ ts: Date.now() + m++, site_id: 'test', visitor: v, session_id: 's' + v, type: 'custom', path: '/', name: 'big' });
      if (v !== 'd') rows.push({ ts: Date.now() + m++, site_id: 'test', visitor: v, session_id: 's' + v, type: 'custom', path: '/', name: 'rare' });
    }
    mw.store.insertEvents(rows);
    const login = await request(server).get('/_analytics/login?key=' + KEY).expect(302);
    const cookie = login.headers['set-cookie'][0].split(';')[0];
    const q = `?from=${today}&to=${today}`;

    const empty = await request(server).get('/_analytics/api/goals' + q).set('Cookie', cookie).expect(200);
    assert.deepStrictEqual(empty.body, { goals: [], events: [{ name: 'big', sessions: 4 }, { name: 'rare', sessions: 3 }] });
    const off = await request(server).get('/_analytics/api/goals?from=2026-01-01&to=2026-01-01').set('Cookie', cookie).expect(200);
    assert.deepStrictEqual(off.body.events, []); // from/to are read from the query string

    const saved = await request(server)
      .post('/_analytics/api/goals')
      .set('Cookie', cookie)
      .send({ goals: [1, null, 'rare', '', '   ', 'rare', 'x'.repeat(256), 'ghost', ' pad ', 'g3', 'g4', 'g5', 'g6', 'g7', 'g8'] })
      .expect(200);
    // names are matched exactly as collected, so padding is kept
    assert.deepStrictEqual(saved.body, { goals: ['rare', 'ghost', ' pad ', 'g3', 'g4', 'g5', 'g6', 'g7'] });
    const got = await request(server).get('/_analytics/api/goals' + q).set('Cookie', cookie).expect(200);
    assert.deepStrictEqual(got.body.goals, saved.body.goals);
    assert.deepStrictEqual(got.body.events.slice(0, 3), [{ name: 'big', sessions: 4 }, { name: 'rare', sessions: 3 }, { name: 'ghost', sessions: 0 }]);
    assert.strictEqual(got.body.events.length, 9); // every saved goal listed once

    await request(server).post('/_analytics/api/goals').set('Cookie', cookie).send({ goals: 'rare' }).expect(400, { error: 'bad-request' });
    await request(server).post('/_analytics/api/goals').set('Cookie', cookie).send({ nope: 1 }).expect(400);

    const auth = { Authorization: 'Bearer ' + KEY };
    const picked = await request(server).get('/gm/api/autofunnels' + q).set(auth).expect(200);
    assert.deepStrictEqual(picked.body.map((g) => g.goal), ['event:rare']);
    await request(server).post('/_analytics/api/goals').set('Cookie', cookie).send({ goals: [] }).expect(200, { goals: [] });
    const auto = await request(server).get('/gm/api/autofunnels' + q).set(auth).expect(200);
    assert.deepStrictEqual(auto.body.map((g) => g.goal), ['event:big', 'event:rare']);
  } finally {
    mw.stop();
    server.close();
  }
});

test('autofunnels + compare ?min= over HTTP, auth-gated', async () => {
  const { mw, server } = makeApp();
  try {
    await request(server).get('/gm/api/autofunnels').expect(401);
    const today = new Date().toISOString().slice(0, 10);
    const rows = [];
    for (const v of ['a', 'b', 'c']) {
      rows.push({ ts: Date.now(), site_id: 'test', visitor: v, session_id: 's' + v, type: 'pageview', path: '/', tag: 'v1' });
      rows.push({ ts: Date.now() + 1, site_id: 'test', visitor: v, session_id: 's' + v, type: 'download', path: '/', name: 'A.dmg', tag: 'v1' });
    }
    mw.store.insertEvents(rows);
    const auth = { Authorization: 'Bearer ' + KEY };
    const f = await request(server).get(`/gm/api/autofunnels?from=${today}&to=${today}`).set(auth).expect(200).expect('Content-Type', /json/);
    assert.deepStrictEqual(f.body.map((g) => [g.goal, g.converted, g.sessions]), [['download', 3, 3]]);
    const none = await request(server).get(`/gm/api/autofunnels?from=${today}&to=${today}&tag=none`).set(auth).expect(200);
    assert.deepStrictEqual(none.body, []);

    const def = await request(server).get('/gm/api/compare?all=1').set(auth).expect(200);
    assert.deepStrictEqual([def.body.segments.length, def.body.hidden], [0, 1]);
    const all = await request(server).get('/gm/api/compare?all=1&min=0').set(auth).expect(200);
    assert.deepStrictEqual(all.body.segments.map((s) => [s.segment, s.first, s.last, s.goals.download.rate]), [['tag:v1', today, today, 1]]);
    assert.strictEqual(all.body.hidden, 0);
  } finally {
    mw.stop();
    server.close();
  }
});
