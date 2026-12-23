'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const request = require('./request');
const analytics = require('../src');
const { tmpDbPath, dumpAll } = require('./helpers');

function setup(t, dbPath = ':memory:', siteId = 'shop') {
  const app = analytics({ siteId, dbPath, apiKey: 'key', respectDNT: true });
  const server = http.createServer((req, res) => app(req, res));
  t.after(() => { app.stop(); app.store.db.close(); });
  const headers = { host: 'shop.test', 'user-agent': 'Mozilla/5.0', 'x-forwarded-for': '192.0.2.1' };
  const send = e => request(server).post('/gm/e').set(headers).send({ g: 'v1', e }).expect(204);
  const get = async (q = '') => (await request(server).get('/gm/api/revenue' + q)
    .set('Authorization', 'Bearer key').expect(200)).body;
  return { app, server, headers, send, get };
}
const sale = { orderId: 'private-order-789', amountMinor: 1234, currency: 'eur' };

test('only confirmed server orders count, with first landing attribution and idempotent retries', async t => {
  const { app, server, headers, send, get } = setup(t);
  await request(server).get('/gm/api/revenue').expect(401);
  await send([
    { t: 'pageview', p: '/', r: 'https://google.com', u: { s: 'news', m: 'email', c: '<spring>' } },
    { t: 'pageview', p: '/purchase-success', u: { s: 'other' } },
    { t: 'sale', ...sale }, { t: 'custom', n: 'purchase', pr: { amountMinor: 100 } },
  ]);
  const attribution = app.captureAttribution({ headers });
  assert.match(attribution.sessionId, /^[0-9a-f]{16}$/);
  assert.deepEqual(attribution, { sessionId: attribution.sessionId, source: 'news', medium: 'email', campaign: '<spring>', tag: 'v1' });
  assert.deepEqual(await get(), []);
  assert.equal(app.recordSale({ ...sale, attribution }), true);
  assert.equal(app.recordSale({ ...sale, amountMinor: 25 }), false);
  assert.ok(!dumpAll(app.store.db).includes(sale.orderId));
  const [r] = await get('?tag=v1');
  assert.equal(r.revenueMinor, 1234);
  assert.equal(r.orders, 1);
  assert.equal(r.linkedOrders, 1);
  assert.equal(r.currency, 'EUR');
  assert.equal(r.sources[0].source, 'news');
  assert.equal(r.campaigns[0].campaign, '<spring>');
  assert.equal(r.campaigns[0].channels[0].medium, 'email');
  assert.deepEqual(await get('?tag=none'), []);
  assert.deepEqual(await get('?tag=v2'), []);
  assert.deepEqual(await get('?from=2001-01-01&to=2001-01-01'), []);
});

test('direct, referral and missing visits are distinct, expired sessions and DNT do not match', async t => {
  const { app, headers, send } = setup(t);
  assert.equal(app.captureAttribution({ headers }), null);
  await send([{ t: 'pageview', r: 'https://www.example.org/page' }]);
  assert.equal(app.captureAttribution({ headers }).source, 'example.org');
  assert.equal(app.captureAttribution({ headers: { ...headers, dnt: '1' } }), null);
  app.store.db.prepare('UPDATE sessions SET last_ts=0').run();
  assert.equal(app.captureAttribution({ headers }), null);
  await send([{ t: 'pageview', r: 'https://shop.test/other' }]);
  assert.equal(app.captureAttribution({ headers }).source, 'Direct');
});

test('currency breakdowns reconcile independently, persist across connections and isolate sites', async t => {
  const file = tmpDbPath();
  const { app, get } = setup(t, file);
  app.recordSale(sale);
  app.recordSale({ ...sale, orderId: 'two', attribution: { source: 'Direct' } });
  app.recordSale({ ...sale, orderId: 'three', currency: 'JPY', amountMinor: 500 });
  const second = setup(t, file);
  assert.equal(second.app.recordSale(sale), false);
  const other = setup(t, file, 'another');
  assert.deepEqual(await other.get(), []);
  assert.equal(other.app.recordSale(sale), true);
  const reports = await get();
  assert.deepEqual(reports.map(r => [r.currency, r.orders, r.revenueMinor]), [['EUR', 2, 2468], ['JPY', 1, 500]]);
  for (const r of reports) for (const rows of [r.sources, r.campaigns]) {
    assert.equal(rows.reduce((n, x) => n + x.revenueMinor, 0), r.revenueMinor);
  }
  assert.deepEqual(reports[0].sources.map(x => x.source), [null, 'Direct']);
  assert.equal(reports[0].linkedOrders, 0, 'a manual source label alone is not a matched visit');
  app.store.db.prepare('UPDATE sales SET ts=0').run();
  app.store.prune();
  assert.equal(app.store.db.prepare('SELECT COUNT(*) AS n FROM sales').get().n, 0);
});

test('reject invalid amounts, currency, ids and future dates, ignore expired orders', t => {
  const { app } = setup(t);
  for (const patch of [{ orderId: ' ' }, { currency: 'zzz' }, { amountMinor: 0 }, { amountMinor: -1 },
    { amountMinor: 0.1 }, { amountMinor: Number.MAX_SAFE_INTEGER + 1 }, { paidAt: Date.now() + 100000 }]) {
    assert.throws(() => app.recordSale({ ...sale, ...patch }), TypeError);
  }
  assert.equal(app.recordSale({ ...sale, paidAt: 0 }), false);
});

test('one campaign combines channels and only counts orders paid within the UTC range', async t => {
  const { app, get } = setup(t);
  const yesterday = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
  const midnight = Date.parse(yesterday + 'T00:00:00Z');
  for (const [source, offset] of [['news', 0], ['social', 86399999], ['late', 86400000], ['early', -1]]) {
    app.recordSale({ ...sale, orderId: source, paidAt: midnight + offset, attribution: { campaign: 'release', source } });
  }
  const [r] = await get('?from=' + yesterday + '&to=' + yesterday);
  assert.equal(r.campaigns.length, 1);
  assert.equal(r.campaigns[0].revenueMinor, 2468);
  assert.deepEqual(r.campaigns[0].channels.map(c => c.source), ['news', 'social']);
});
