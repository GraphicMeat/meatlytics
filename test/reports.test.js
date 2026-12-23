'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { openStore } = require('../src/store');
const { createReports } = require('../src/reports');

const now = Date.parse('2026-01-05T00:00:00Z'); // Monday
const day = 86400000;

function setup(t) {
  const store = openStore(':memory:');
  const workers = [];
  t.after(() => {
    for (const worker of workers) worker.stop();
    store.db.close();
  });
  function start(reports, siteId = 'docs') {
    const worker = createReports(store, { siteId, reports });
    workers.push(worker);
    return worker;
  }
  return { store, start };
}

test('reports are opt-in and reject invalid configuration', async t => {
  const { start } = setup(t);
  assert.equal(await start().run(now), false);
  const send = async () => {};
  for (const config of [{}, { send, cadence: 'hourly' }, { send, minVisitors: -1 }, { send, minOrders: 1.5 }])
    assert.throws(() => start(config), TypeError);
});

test('daily report covers the last full UTC date and only includes safe totals', async t => {
  const { store, start } = setup(t);
  store.insertEvents([now - day - 1, now - day, now - 1, now].map((ts, i) => ({
    ts, site_id: 'docs', visitor: 'visitor' + i, session_id: 'session' + i, type: 'pageview',
    path: '/private/purchase-success', utm_source: 'private',
  })));
  const insert = store.db.prepare(`INSERT INTO sales
    (site_id,order_hash,ts,amount_minor,currency,source,campaign) VALUES (?,?,?,?,?,'private','private')`);
  insert.run('docs', '1', now - 1, 200, 'USD');
  insert.run('docs', '2', now - 1, 400, 'EUR');
  insert.run('docs', '3', now, 999, 'EUR');
  insert.run('other', '4', now - 1, 999, 'USD');
  store.db.prepare(`INSERT INTO adjustments
    (site_id,order_hash,adjustment_hash,currency,ts,kind,amount_minor)
    VALUES ('docs','2','adjustment','EUR',?,'refund',125)`).run(now - 1);
  const sent = [];
  const worker = start({ cadence: 'daily', minVisitors: 3, minOrders: 2, send: digest => sent.push(digest) });
  assert.equal(await worker.run(now), true);
  assert.deepEqual(sent, [{
    siteId: 'docs', cadence: 'daily', from: '2026-01-04', to: '2026-01-04',
    visitors: 2, pageviews: 2, sessions: 2, orders: 2,
    alerts: [{ metric: 'visitors', value: 2, minimum: 3 }],
    revenue: [
      { currency: 'EUR', orders: 1, revenueMinor: 400, netMinor: 275 },
      { currency: 'USD', orders: 1, revenueMinor: 200, netMinor: 200 },
    ],
  }]);
});

test('weekly reports use completed Monday to Sunday weeks and persist success per site and cadence', async t => {
  const { start } = setup(t);
  const sent = [];
  const reports = { minOrders: 1, send: async d => sent.push(d) };
  assert.equal(await start(reports).run(now), true);
  assert.equal(await start(reports).run(now + 7 * day - 1), false);
  assert.equal(await start(reports, 'other').run(now), true);
  assert.equal(await start({ ...reports, cadence: 'daily' }).run(now), true);
  assert.equal(await start(reports).run(now + 7 * day), true);
  assert.deepEqual(sent.map(r => [r.from, r.to]), [
    ['2025-12-29', '2026-01-04'], ['2025-12-29', '2026-01-04'],
    ['2026-01-04', '2026-01-04'], ['2026-01-05', '2026-01-11'],
  ]);
  assert.deepEqual(sent[0].alerts, [{ metric: 'orders', value: 0, minimum: 1 }]);
});

test('failed delivery can be retried and workers cannot send the same report concurrently', async t => {
  const { start } = setup(t);
  const failed = start({ send() { throw new Error('transport failed'); } });
  await assert.rejects(failed.run(now), /transport failed/);
  let resolve;
  const reports = { send: () => new Promise(done => { resolve = done; }) };
  const worker = start(reports);
  const sending = worker.run(now);
  assert.equal(await worker.run(now), false);
  const duplicate = start({ send: () => assert.fail('duplicate') });
  assert.equal(await duplicate.run(now), false);
  resolve();
  assert.equal(await sending, true);
  assert.equal(await duplicate.run(now), false);
});

test('boot check delivers automatically and stop cancels scheduled delivery', async t => {
  const { start } = setup(t);
  const stopped = start({ send: () => assert.fail('stopped') });
  stopped.stop();
  assert.equal(await stopped.run(now), false);
  const digest = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('boot check timed out')), 2000);
    start({ send(d) { clearTimeout(timer); resolve(d); } });
  });
  assert.equal(digest.cadence, 'weekly');
});
