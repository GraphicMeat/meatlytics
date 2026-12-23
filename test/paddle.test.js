'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createHmac } = require('node:crypto');
const { checkout, parse, verify } = require('../src/payments/paddle');

const occurred_at = '2026-03-16T00:00:01.341200Z';
const now = Date.parse(occurred_at);
const txn = {
  id: 'txn_order', status: 'completed', currency_code: 'EUR',
  details: { totals: { total: '5700', grand_total: '4200', currency_code: 'EUR' } },
};
const completed = data => ({ event_type: 'transaction.completed', occurred_at, data });

test('Paddle authenticates the raw bytes with one timestamp and rotated signatures within five seconds', () => {
  const raw = Buffer.from('{ "data": "€" }');
  const ts = Math.floor(now / 1000);
  const secret = 'pdl_ntfset_example';
  const hash = createHmac('sha256', secret).update(ts + ':' + raw.toString()).digest('hex');
  const header = { 'paddle-signature': 'ts=' + ts + ';h1=' + '0'.repeat(64) + ';h1=' + hash };
  assert.equal(verify(raw, header, secret, now + 5000), true);
  assert.equal(verify(raw, header, secret, now + 6000), false);
  assert.equal(verify(raw, header, secret, now - 6000), false);
  assert.equal(verify(raw, header, 'wrong', now), false);
  assert.equal(verify(Buffer.from('{"data":"€"}'), header, secret, now), false);
  for (const value of [undefined, 'h1=' + hash, 'ts=' + ts + ';h1=bad', 'ts=' + ts + ';' + header['paddle-signature']])
    assert.equal(verify(raw, { 'paddle-signature': value }, secret, now), false);
});

test('Paddle transaction uses post-credit total, final capture time and checkout custom data', () => {
  const metadata = checkout('opaque');
  assert.deepEqual(metadata, { custom_data: { meatlytics_id: 'opaque' } });
  const payments = [
    { status: 'captured', captured_at: '2026-03-15T23:59:59Z' },
    { status: 'error', captured_at: null },
    { status: 'captured', captured_at: '2026-03-14T20:30:00Z' },
  ];
  assert.deepEqual(parse(completed({ ...txn, ...metadata, payments })), [{
    type: 'sale', orderId: 'txn_order', amountMinor: 4200, currency: 'EUR',
    token: 'opaque', paidAt: Date.parse('2026-03-15T23:59:59Z'),
  }]);
  const [renewal] = parse(completed({ ...txn, id: 'txn_renewal', origin: 'subscription_recurring' }));
  assert.equal(renewal.paidAt, now);
  assert.equal(renewal.orderId, 'txn_renewal');
  assert.equal(renewal.token, undefined);
  assert.deepEqual(parse({ ...completed(txn), event_type: 'transaction.paid' }), []);
  for (const grand_total of ['0', '-50'])
    assert.deepEqual(parse(completed({ ...txn, details: { totals: { grand_total } } })), []);
});

test('Paddle recognizes only approved cash adjustments and preserves IDs across delivery types', () => {
  const data = {
    id: 'adj_partial', transaction_id: txn.id, type: 'partial',
    action: 'refund', status: 'approved', currency_code: 'EUR', totals: { total: '200' },
  };
  const adjustment = patch => ({ event_type: 'adjustment.updated', occurred_at, data: { ...data, ...patch } });
  const expected = [{
    type: 'refund', orderId: txn.id, adjustmentId: 'adj_partial',
    amountMinor: 200, currency: 'EUR', occurredAt: now,
  }];
  assert.deepEqual(parse(adjustment()), expected);
  assert.deepEqual(parse({ ...adjustment(), event_type: 'adjustment.created' }), expected);
  for (const patch of [{ status: 'pending_approval' }, { status: 'rejected' }, { action: 'credit' }])
    assert.deepEqual(parse(adjustment(patch)), []);
  for (const action of ['chargeback', 'chargeback_warning']) {
    assert.equal(parse(adjustment({ action }))[0].type, 'chargeback');
    const [reversal] = parse(adjustment({ id: 'adj_reverse', action: action + '_reverse' }));
    assert.equal(reversal.type, 'reversal');
    assert.equal(reversal.adjustmentId, 'adj_reverse');
  }
});

test('Paddle malformed events fail before any sale is returned', () => {
  for (const patch of [{ details: {} }, { id: null }, { status: 'draft' }, { currency_code: 'USD' }])
    assert.throws(() => parse(completed({ ...txn, ...patch })), TypeError);
  for (const grand_total of [null, '1.99', '1e3', '9007199254740992'])
    assert.throws(() => parse(completed({ ...txn, details: { totals: { grand_total } } })), TypeError);
  assert.throws(() => parse({ ...completed(txn), occurred_at: 'invalid' }), TypeError);
  assert.throws(() => parse({ event_type: 'adjustment.created', data: {} }), TypeError);
});
