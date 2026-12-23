'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createHmac } = require('node:crypto');
const { verify, parse, checkout } = require('../src/payments/lemonsqueezy');

const created = '2026-03-01T10:00:00.000000Z';
const updated = '2026-03-01T11:00:00.000000Z';
function event(name = 'order_created', attrs = {}) {
  const invoice = name.startsWith('subscription_payment');
  return {
    meta: { event_name: name, custom_data: { meatlytics_id: 'context', private: 'discard' } },
    data: {
      type: invoice ? 'subscription-invoices' : 'orders',
      id: '123',
      attributes: { status: 'paid', currency: 'EUR', total: 1859.76, total_usd: 2016,
        user_email: 'private@example.test', created_at: created, updated_at: updated, ...attrs },
    },
  };
}

test('Lemon Squeezy verifies the exact signed bytes and rejects malformed signatures', () => {
  const body = Buffer.from(JSON.stringify(event(), null, 2));
  const secret = 'demo-secret';
  const signature = createHmac('sha256', secret).update(body).digest('hex');
  const headers = { 'x-signature': signature };
  assert.equal(verify(body, headers, secret), true);
  assert.equal(verify(Buffer.from(JSON.stringify(event())), headers, secret), false);
  assert.equal(verify(body, headers, 'wrong'), false);
  for (const value of [undefined, '', '0', signature + '!', signature + '00', [signature]]) {
    assert.equal(verify(body, { 'x-signature': value }, secret), false);
  }
});

test('Lemon Squeezy checkout context round-trips without other buyer data', () => {
  const e = event();
  e.meta.custom_data = checkout('checkout-context').checkout_data.custom;
  assert.deepEqual(parse(e), [{ type: 'sale', orderId: 'orders:123', currency: 'EUR',
    amountMinor: 1860, paidAt: Date.parse(created), token: 'checkout-context' }]);
  delete e.meta.custom_data;
  assert.equal(parse(e)[0].token, undefined);
  for (const status of ['pending', 'failed', 'fraudulent']) {
    assert.deepEqual(parse(event('order_created', { status })), []);
  }
  assert.deepEqual(parse(event('order_created', { total: 0 })), []);
});

test('Lemon Squeezy avoids duplicate subscription payments and handles recovered renewals', () => {
  const name = 'subscription_payment_success';
  assert.deepEqual(parse(event(name, { billing_reason: 'initial' })), []);
  assert.deepEqual(parse(event('subscription_payment_recovered')), []);
  assert.deepEqual(parse(event('subscription_payment_failed')), []);
  for (const billing_reason of ['renewal', 'updated']) {
    assert.deepEqual(parse(event(name, { billing_reason })), [{ type: 'sale',
      orderId: 'subscription-invoices:123', currency: 'EUR', amountMinor: 1860,
      paidAt: Date.parse(updated), token: 'context' }]);
  }
});

test('Lemon Squeezy refund amounts are cumulative for orders and subscription invoices', () => {
  const partial = { status: 'partial_refund', refunded_amount: 500, billing_reason: 'renewal' };
  const full = { ...partial, status: 'refunded', refunded_amount: 1860, refunded_at: updated };
  for (const name of ['order_refunded', 'subscription_payment_refunded']) {
    const [a] = parse(event(name, partial));
    const [b] = parse(event(name, full));
    const orderId = name === 'order_refunded' ? 'orders:123' : 'subscription-invoices:123';
    assert.deepEqual(a, { type: 'refund', orderId, adjustmentId: orderId + ':refund',
      currency: 'EUR', cumulative: true, amountMinor: 500, occurredAt: Date.parse(updated) });
    assert.deepEqual(b, { ...a, amountMinor: 1860 });
  }
  assert.deepEqual(parse(event('subscription_payment_refunded', { ...full, billing_reason: 'initial' })), []);
});

test('Lemon Squeezy rejects malformed payment events without importing unrelated notifications', () => {
  for (const attrs of [{ total: -1 }, { total: '50' }, { created_at: null }, { currency: {} }])
    assert.throws(() => parse(event('order_created', attrs)), TypeError);
  assert.throws(() => parse({ meta: { event_name: 'order_created' } }), TypeError);
  assert.throws(() => parse(event('order_refunded', { status: 'partial_refund' })), TypeError);
  assert.deepEqual(parse({ meta: { event_name: 'subscription_created' } }), []);
});

test('Lemon Squeezy store cents normalize to the minor units used by the report', () => {
  assert.equal(parse(event('order_created', { currency: 'JPY', total: 130000 }))[0].amountMinor, 1300);
  assert.equal(parse(event('order_refunded', { status: 'partial_refund', currency: 'JPY', refunded_amount: 20000 }))[0].amountMinor, 200);
});
