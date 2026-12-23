'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { retention } = require('../src/retention');
const { openStore } = require('../src/store');

function fixture(t) {
  const { db } = openStore(':memory:');
  t.after(() => db.close());
  const insert = db.prepare('INSERT INTO returning_sessions(site_id, session_id, person, ts) VALUES (?, ?, ?, ?)');
  let session = 0;
  return {
    visit: (person, iso, site = 'store') => insert.run(site, String(++session), person, Date.parse(iso)),
    query: (from, to) => retention(db, { siteId: 'store', from, to }),
  };
}

test('weekly retention counts each visitor once per UTC week, across year boundaries and gaps', t => {
  const { visit, query } = fixture(t);
  visit('a', '2024-12-29T23:59:59.999Z');
  visit('a', '2024-12-30T00:00:00Z');
  visit('a', '2025-01-05T23:59:59Z');
  visit('a', '2025-01-20');
  visit('a', '2025-01-27'); // Week five.
  visit('b', '2024-12-25');
  visit('b', '2024-12-26');
  visit('b', '2024-12-30');
  visit('c', '2024-12-31');
  visit('c', '2025-01-12');
  visit('c', '2025-01-06');
  assert.deepEqual(query('2024-12-25', '2025-01-27'), [
    { week: '2024-12-23', visitors: 2, returns: [2, 0, 0, 1] },
    { week: '2024-12-30', visitors: 1, returns: [1, 0, 0, null] },
  ]);
});

test('first consented visit must be in range on the same site, and partial return weeks stay null', t => {
  const { visit, query } = fixture(t);
  visit('old', '2025-01-13');
  visit('old', '2025-01-15');
  visit('new', '2025-01-12', 'other');
  visit('new', '2025-01-15');
  visit('new', '2025-01-20');
  visit('outsider', '2025-01-15', 'other');
  visit('later', '2025-01-27');
  assert.deepEqual(query('2025-01-15', '2025-01-25'), [
    { week: '2025-01-13', visitors: 1, returns: [null, null, null, null] },
  ]);
  assert.deepEqual(query('2025-01-15', '2025-01-26'), [
    { week: '2025-01-13', visitors: 1, returns: [1, null, null, null] },
  ]);
  assert.deepEqual(query('2025-01-16', '2025-01-26'), []);
});

test('retention defaults to seven dates, caps future selections at now and needs opt-in rows', t => {
  const { visit, query } = fixture(t);
  assert.deepEqual(query(), []);
  const now = Date.now();
  visit('recent', new Date(now - 6 * 86400000).toISOString());
  visit('earlier', new Date(now - 7 * 86400000).toISOString());
  visit('future', new Date(now + 86400000).toISOString());
  const rows = query();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].visitors, 1);
  assert.deepEqual(rows[0].returns, [null, null, null, null]);
  const start = new Date(now - 6 * 86400000).toISOString().slice(0, 10);
  assert.deepEqual(query(start, '2099-12-31'), rows);
  assert.deepEqual(query('bad', '2099-12-31'), []);
});
