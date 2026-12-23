'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createHmac } = require('node:crypto');
const { verify, parse, checkout } = require('../src/payments/stripe');

const now = 1760000000;
const event = (type, object) => ({ type, created: now, data: { object } });
const session = { mode: 'payment', payment_status: 'paid', amount_total: 2500,
  payment_intent: 'pi_123', currency: 'eur', metadata: { meatlytics_id: 'our-id' } };

test('Stripe checks the original bytes, v1 signatures, rotation and the signed delivery timestamp', () => {
  const secret = 'whsec_fixture';
  const raw = Buffer.from('{ "description": "10€" }');
  const digest = createHmac('sha256', secret).update(now + '.' + raw.toString()).digest('hex');
  const header = { 'stripe-signature': 't=' + now + ',v1=' + '0'.repeat(64) + ', v1=' + digest + ',ignored=ok' };
  assert.equal(verify(raw, header, secret, now * 1000), true);
  assert.equal(verify(raw, header, secret, (now + 301) * 1000), false);
  assert.equal(verify(raw, header, secret, (now - 301) * 1000), false);
  assert.equal(verify(Buffer.from('{"description":"10€"}'), header, secret, now * 1000), false);
  assert.equal(verify(raw, header, 'wrong', now * 1000), false);
  for (const bad of [undefined, 'v1=' + digest, 't=' + now + ',v0=' + digest, 't=' + now + ',v1=x',
    't=' + now + ',v1=' + digest + ',t=' + now]) {
    assert.equal(verify(raw, { 'stripe-signature': bad }, secret, now * 1000), false);
  }
});

test('Stripe Checkout and successful PaymentIntent agree on one order ID and checkout token', () => {
  const fields = checkout('our-id');
  const expected = [{ type: 'sale', orderId: 'pi_123', amountMinor: 2500, currency: 'EUR',
    paidAt: now * 1000, token: 'our-id' }];
  assert.deepEqual(parse(event('checkout.session.completed', { ...session, ...fields })), expected);
  assert.deepEqual(parse(event('checkout.session.async_payment_succeeded',
    { ...session, payment_intent: { id: 'pi_123' }, metadata: {}, client_reference_id: 'our-id' })), expected);
  assert.deepEqual(parse(event('payment_intent.succeeded', { ...fields.payment_intent_data,
    status: 'succeeded', id: 'pi_123', currency: 'eur', amount: 3000, amount_received: 2500 })), expected);
});

test('Stripe ignores unpaid, free and subscription Checkout events and duplicate financial signals', () => {
  for (const patch of [{ payment_status: 'unpaid' }, { amount_total: 0 }, { mode: 'subscription' }])
    assert.deepEqual(parse(event('checkout.session.completed', { ...session, ...patch })), []);
  for (const type of ['invoice.paid', 'charge.succeeded', 'charge.refunded', 'payment_intent.payment_failed'])
    assert.deepEqual(parse(event(type, session)), []);
  for (const patch of [{ payment_intent: null }, { amount_total: -10 }, { amount_total: 1.5 }, { currency: '' }])
    assert.throws(() => parse(event('checkout.session.completed', { ...session, ...patch })), TypeError);
});

test('Stripe normalizes exceptions to currency minor units', () => {
  for (const currency of ['isk', 'ugx', 'jpy', 'huf']) {
    const [sale] = parse(event('checkout.session.completed', { ...session, currency }));
    assert.equal(sale.amountMinor, currency === 'isk' || currency === 'ugx' ? 25 : 2500);
  }
});

test('Stripe tracks individual successful refunds and final lost disputes', () => {
  const obj = { id: 're_123', payment_intent: 'pi_123', currency: 'eur', amount: 500, status: 'succeeded' };
  const row = { type: 'refund', orderId: 'pi_123', currency: 'EUR', amountMinor: 500,
    adjustmentId: 're_123', occurredAt: now * 1000 };
  for (const type of ['refund.created', 'refund.updated']) {
    assert.deepEqual(parse(event(type, obj)), [row]);
    assert.deepEqual(parse(event(type, { ...obj, status: 'pending' })), []);
  }
  assert.deepEqual(parse(event('charge.dispute.closed', { ...obj, status: 'won' })), []);
  assert.deepEqual(parse(event('charge.dispute.closed', { ...obj, id: 'dp_123', status: 'lost' })),
    [{ ...row, type: 'chargeback', adjustmentId: 'dp_123' }]);
});
