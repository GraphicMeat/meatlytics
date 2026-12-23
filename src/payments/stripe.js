'use strict';
const { createHmac, timingSafeEqual } = require('node:crypto');

// Stripe signs the exact request bytes. During secret rotation a delivery may
// include multiple v1 signatures, plus fields unrelated to verification.
function verify(rawBody, headers, secret, nowMs = Date.now()) {
  const header = headers?.['stripe-signature'];
  if (!Buffer.isBuffer(rawBody) || typeof header !== 'string' || typeof secret !== 'string' || !secret) return false;
  const fields = header.split(',').map(field => field.trim());
  const times = fields.filter(field => field.startsWith('t='));
  if (times.length !== 1 || !/^t=\d+$/.test(times[0])) return false;
  const timestamp = times[0].slice(2);
  if (!Number.isFinite(nowMs) || Math.abs(Math.floor(nowMs / 1000) - Number(timestamp)) > 300) return false;
  const expected = createHmac('sha256', secret).update(timestamp + '.').update(rawBody).digest();
  return fields.some(field => /^v1=[a-f0-9]{64}$/i.test(field) &&
    timingSafeEqual(expected, Buffer.from(field.slice(3), 'hex')));
}

// Sessions and their PaymentIntents or subscriptions have separate metadata and
// their events can arrive in either order.
function checkout(token, { mode = 'payment' } = {}) {
  const metadata = { meatlytics_id: token };
  return mode === 'subscription'
    ? { metadata, subscription_data: { metadata: { ...metadata } } }
    : { metadata, payment_intent_data: { metadata: { ...metadata } } };
}

function id(value) {
  const key = typeof value === 'string' ? value : value?.id;
  if (typeof key !== 'string' || !key.trim() || key.length > 255) throw new TypeError('Invalid Stripe object ID');
  return key;
}

function payment(event, intent, amount) {
  const currency = event.data.object.currency;
  if (typeof currency !== 'string' || !/^[a-z]{3}$/i.test(currency)) throw new TypeError('Invalid Stripe currency');
  // Stripe uses two places for these two zero-decimal currencies.
  const unit = /^(isk|ugx)$/i.test(currency) ? 100 : 1;
  if (!Number.isSafeInteger(amount) || amount <= 0 || amount % unit) throw new TypeError('Invalid Stripe amount');
  if (!Number.isSafeInteger(event.created) || event.created <= 0 || !Number.isSafeInteger(event.created * 1000))
    throw new TypeError('Invalid Stripe event timestamp');
  return { orderId: id(intent), amountMinor: amount / unit, currency: currency.toUpperCase() };
}

function sale(event, intent, amount, token) {
  return [{ type: 'sale', ...payment(event, intent, amount), paidAt: event.created * 1000,
    ...(typeof token === 'string' && token ? { token } : {}) }];
}

// Only snapshot events. The PaymentIntent identifies the same payment across
// Checkout, refunds, and disputes. Never count invoices or Charges a second time.
function parse(event) {
  if (!event?.type || typeof event.type !== 'string') throw new TypeError('Missing Stripe event type');
  const obj = event.data?.object;
  switch (event.type) {
    case 'checkout.session.completed':
    case 'checkout.session.async_payment_succeeded': {
      if (!obj?.payment_status) throw new TypeError('Missing Stripe payment status');
      // Subscriptions have no Checkout PaymentIntent. Their paid intents
      // (including renewals) arrive individually as payment_intent.succeeded.
      if (obj.mode === 'subscription' || obj.mode === 'setup' ||
          obj.payment_status !== 'paid' || obj.amount_total === 0) return [];
      const token = obj.metadata?.meatlytics_id || obj.client_reference_id;
      return sale(event, obj.payment_intent, obj.amount_total, token);
    }
    case 'payment_intent.succeeded':
      if (!obj?.status) throw new TypeError('Missing Stripe intent status');
      if (obj.status !== 'succeeded' || obj.amount_received === 0) return [];
      return sale(event, obj.id, obj.amount_received, obj.metadata?.meatlytics_id);
    case 'refund.created':
    case 'refund.updated':
    case 'charge.dispute.closed': {
      if (!obj?.status) throw new TypeError('Missing Stripe adjustment status');
      const dispute = event.type === 'charge.dispute.closed';
      if (obj.status !== (dispute ? 'lost' : 'succeeded') || !obj.payment_intent) return [];
      return [{ type: dispute ? 'chargeback' : 'refund', ...payment(event, obj.payment_intent, obj.amount),
        adjustmentId: id(obj.id), occurredAt: event.created * 1000 }];
    }
    default:
      return [];
  }
}

module.exports = { verify, checkout, parse };
