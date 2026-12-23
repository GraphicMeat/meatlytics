'use strict';
const { createHmac, timingSafeEqual } = require('node:crypto');

// Paddle Billing signs the exact bytes with the notification destination secret.
// A rotating secret can produce several h1 entries under the same timestamp.
function verify(rawBody, headers, secret, nowMs = Date.now()) {
  const header = headers?.['paddle-signature'];
  if (!Buffer.isBuffer(rawBody) || typeof header !== 'string' || typeof secret !== 'string' || !secret) return false;
  const fields = header.split(';').map(field => field.trim());
  const timestamps = fields.filter(field => field.startsWith('ts='));
  if (timestamps.length !== 1 || !/^ts=\d+$/.test(timestamps[0])) return false;
  const ts = timestamps[0].slice(3);
  if (!Number.isFinite(nowMs) || Math.abs(Math.floor(nowMs / 1000) - Number(ts)) > 5) return false;
  const expected = createHmac('sha256', secret).update(ts + ':').update(rawBody).digest();
  return fields.some(field => /^h1=[0-9a-f]{64}$/i.test(field) &&
    timingSafeEqual(expected, Buffer.from(field.slice(3), 'hex')));
}

function checkout(token) {
  return { custom_data: { meatlytics_id: token } };
}

function id(value, prefix) {
  if (typeof value !== 'string' || !value.startsWith(prefix) || value.length <= prefix.length || value.length > 255)
    throw new TypeError('Invalid Paddle ID');
  return value;
}

function timestamp(value) {
  const ms = typeof value === 'string' && Date.parse(value);
  if (!Number.isSafeInteger(ms) || ms <= 0) throw new TypeError('Invalid Paddle timestamp');
  return ms;
}

function amount(value) {
  if (typeof value !== 'string' || !/^-?\d+$/.test(value) || !Number.isSafeInteger(Number(value)))
    throw new TypeError('Invalid Paddle amount');
  return Number(value);
}

function currency(data, totals) {
  const code = data.currency_code ?? totals.currency_code;
  if (typeof code !== 'string' || !/^[A-Z]{3}$/.test(code) ||
      (totals.currency_code != null && totals.currency_code !== code)) throw new TypeError('Invalid Paddle currency');
  return code;
}

function parse(event) {
  const data = event?.data;
  switch (event?.event_type) {
    case 'transaction.completed': {
      if (data?.status !== 'completed') throw new TypeError('Expected completed Paddle transaction');
      const totals = data.details?.totals;
      // grand_total accounts for credits, unlike total. Trials and credit-only
      // subscription changes have no money collected.
      const amountMinor = amount(totals?.grand_total);
      if (amountMinor <= 0) return [];
      let paidAt = 0;
      for (const payment of data.payments ?? []) {
        if (payment.status === 'captured' && payment.captured_at)
          paidAt = Math.max(paidAt, timestamp(payment.captured_at));
      }
      const token = data.custom_data?.meatlytics_id;
      return [{
        type: 'sale', orderId: id(data.id, 'txn_'), amountMinor, currency: currency(data, totals),
        paidAt: paidAt || timestamp(event.occurred_at),
        ...(typeof token === 'string' && token ? { token } : {}),
      }];
    }
    case 'adjustment.created':
    case 'adjustment.updated': {
      if (!data?.action || !data.status) throw new TypeError('Invalid Paddle adjustment');
      // Approved early warnings also return money. Credits only reduce invoices.
      if (data.status !== 'approved') return [];
      let type;
      switch (data.action) {
        case 'refund': type = 'refund'; break;
        case 'chargeback':
        case 'chargeback_warning': type = 'chargeback'; break;
        case 'chargeback_reverse':
        case 'chargeback_warning_reverse': type = 'reversal'; break;
        default: return [];
      }
      const total = amount(data.totals?.total);
      const amountMinor = type === 'reversal' ? Math.abs(total) : total;
      if (amountMinor <= 0) throw new TypeError('Invalid Paddle adjustment amount');
      return [{
        type, orderId: id(data.transaction_id, 'txn_'), adjustmentId: id(data.id, 'adj_'),
        amountMinor, currency: currency(data, data.totals), occurredAt: timestamp(event.occurred_at),
      }];
    }
    default: return [];
  }
}

module.exports = { verify, parse, checkout };
