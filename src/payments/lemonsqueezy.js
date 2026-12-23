'use strict';
const { createHmac, timingSafeEqual } = require('node:crypto');

// Lemon Squeezy signs the exact body, with no timestamp or separate event id.
// The order and cumulative refund keys below must survive webhook retries.
function verify(raw, headers, secret) {
  const signature = headers?.['x-signature'];
  if (!Buffer.isBuffer(raw) || typeof secret !== 'string' || !secret ||
      typeof signature !== 'string' || !/^[a-f0-9]{64}$/i.test(signature)) return false;
  const expected = createHmac('sha256', secret).update(raw).digest();
  return timingSafeEqual(expected, Buffer.from(signature, 'hex'));
}

// Merge into the API checkout's data.attributes.
function checkout(token) {
  return { checkout_data: { custom: { meatlytics_id: token } } };
}

function timestamp(value) {
  const ms = typeof value === 'string' ? Date.parse(value) : NaN;
  if (!Number.isFinite(ms)) throw new TypeError('Invalid Lemon Squeezy timestamp');
  return ms;
}

function amount(value, currency) {
  // Converted totals can include fractional cents in webhook payloads.
  if (!Number.isFinite(value) || value < 0 || !Number.isSafeInteger(Math.round(value)))
    throw new TypeError('Invalid Lemon Squeezy amount');
  // The order API reports hundredths of the store currency including for
  // currencies with a different number of ISO minor-unit digits.
  const digits = currency === 'HUF' ? 2 : new Intl.NumberFormat('en', { style: 'currency', currency })
    .resolvedOptions().maximumFractionDigits;
  return Math.round(value * (10 ** (digits - 2)));
}

function parse(event) {
  const name = event?.meta?.event_name;
  if (!name || typeof name !== 'string') throw new TypeError('Missing Lemon Squeezy event name');
  const invoice = name === 'subscription_payment_success' || name === 'subscription_payment_refunded';
  if (!invoice && name !== 'order_created' && name !== 'order_refunded') return [];
  const data = event.data;
  const a = data?.attributes;
  if (!a || data.type !== (invoice ? 'subscription-invoices' : 'orders') ||
      typeof data.id !== 'string' || !data.id.trim() || !a.status)
    throw new TypeError('Invalid Lemon Squeezy payment');

  // The initial subscription charge also fires order_created. Only subsequent
  // charges use invoice IDs. Recovered payments always fire success as well.
  if (invoice && a.billing_reason === 'initial') return [];
  if (invoice && !['renewal', 'updated'].includes(a.billing_reason))
    throw new TypeError('Invalid Lemon Squeezy billing reason');
  const orderId = data.type + ':' + data.id;
  const currency = a.currency;
  if (typeof currency !== 'string' || !/^[A-Z]{3}$/.test(currency))
    throw new TypeError('Invalid Lemon Squeezy currency');
  if (name.endsWith('_refunded')) {
    if (a.status !== 'refunded' && a.status !== 'partial_refund') return [];
    const amountMinor = amount(a.refunded_amount ?? (a.status === 'refunded' ? a.total : null), currency);
    if (!amountMinor) throw new TypeError('Invalid Lemon Squeezy refund');
    return [{ type: 'refund', orderId, adjustmentId: orderId + ':refund', cumulative: true,
      currency, amountMinor, occurredAt: timestamp(a.refunded_at ?? a.updated_at) }];
  }
  if (a.status !== 'paid') return [];
  const amountMinor = amount(a.total, currency);
  if (!amountMinor) return [];
  const token = event.meta.custom_data?.meatlytics_id;
  const paidAt = timestamp(invoice ? a.updated_at ?? a.created_at : a.created_at);
  return [{ type: 'sale', orderId, amountMinor, currency, paidAt,
    ...(typeof token === 'string' && token ? { token } : {}) }];
}

module.exports = { verify, checkout, parse };
