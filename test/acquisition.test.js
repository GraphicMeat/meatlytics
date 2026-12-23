'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { openStore } = require('../src/store');
const { acquisition } = require('../src/acquisition');

const opts = { siteId: 'site', from: '2026-03-04', to: '2026-03-05', currency: 'EUR' };
const start = Date.parse(opts.from + 'T00:00:00Z');
const end = start + 2 * 86400000;

function fixture(t) {
  const store = openStore(':memory:');
  t.after(() => store.db.close());
  function page(visitor, session, fields = {}) {
    store.insertEvents([{ site_id: 'site', visitor, session_id: session, ts: start, type: 'pageview', ...fields }]);
  }
  const order = store.db.prepare(`INSERT INTO sales (order_hash, site_id, session_id, ts, currency, amount_minor)
    VALUES (?, ?, ?, ?, ?, ?)`);
  function pay(id, session, amount, currency = 'EUR', site = 'site') {
    order.run(id, site, session, end + 1000, currency, amount);
  }
  return { page, pay, report: tag => acquisition(store.db, { ...opts, tag }) };
}

test('acquisition counts visitors once per source and every credited payment once, including later sales', t => {
  const { page, pay, report } = fixture(t);
  page('a', 's1', { utm_source: ' news ', ref_domain: 'ignored.example' });
  page('a', 's1', { utm_source: 'later-page' });
  page('a', 's2', { utm_source: 'news' });
  page('b', 's3', { utm_source: 'news' });
  page('a', 's4', { ref_domain: 'example.com', ts: end - 1 });
  pay('1', 's1', 499);
  pay('2', 's1', 500);
  pay('3', 's2', 100);
  pay('4', 's3', 400, 'USD');
  pay('5', 's3', 500, 'EUR', 'other');
  pay('6', null, 1200);
  assert.deepEqual(report(), [
    { source: 'news', visitors: 2, paidVisitors: 1, orders: 3, revenueMinor: 1099,
      conversionRate: 0.5, revenuePerVisitorMinor: 549.5 },
    { source: 'example.com', visitors: 1, paidVisitors: 0, orders: 0, revenueMinor: 0,
      conversionRate: 0, revenuePerVisitorMinor: 0 },
  ]);
});

test('acquisition filters by UTC landing date and first page tag and separates unknown sources from direct', t => {
  const { page, pay, report } = fixture(t);
  page('a', 's1', { type: 'click', utm_source: 'invalid' });
  page('a', 's1', { tag: 'first', utm_medium: 'email' });
  page('a', 's1', { tag: 'next', ts: start + 1 });
  page('b', 's2', { tag: 'first', utm_campaign: 'spring' });
  page('c', 's3', { utm_source: '   ', utm_campaign: ' ' });
  page('d', 's4', { ts: start - 1 });
  page('e', 's5', { ts: end });
  page('f', 's6', { site_id: 'other' });
  pay('1', 's1', 99);
  assert.deepEqual(report('next'), []);
  assert.deepEqual(report('first'), [{ source: 'Unknown source', visitors: 2, paidVisitors: 1,
    orders: 1, revenueMinor: 99, conversionRate: 0.5, revenuePerVisitorMinor: 49.5 }]);
  assert.deepEqual(report('none'), [{ source: 'Direct', visitors: 1, paidVisitors: 0,
    orders: 0, revenueMinor: 0, conversionRate: 0, revenuePerVisitorMinor: 0 }]);
});
