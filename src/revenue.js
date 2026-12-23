'use strict';
const { createHash } = require('node:crypto');
const { cleanTag } = require('./collect');

const currencies = new Set(Intl.supportedValuesOf('currency'));
const HISTORY = 90 * 86400000;

function label(value) {
  return typeof value === 'string' ? value.trim().slice(0, 255) || null : null;
}

function digest(siteId, provider, id) {
  if (typeof id !== 'string' || !id.trim() || id.length > 255 || id.includes('\0'))
    throw new TypeError('Expected a nonempty ID up to 255 characters');
  // Preserve the original manual order namespace for pre-integration databases.
  const key = provider ? provider + '\0' + id.trim() : id.trim();
  return createHash('sha256').update(siteId + '\0' + key).digest('hex');
}

function validate(amountMinor, currency, ts, provider) {
  if (!Number.isSafeInteger(amountMinor) || amountMinor <= 0)
    throw new TypeError('Expected a positive integer amountMinor');
  const code = typeof currency === 'string' ? currency.toUpperCase() : '';
  if (!currencies.has(code)) throw new TypeError('Expected an ISO currency code');
  // Allow for small clock differences on signed events.
  if (!Number.isSafeInteger(ts) || ts > Date.now() + (provider ? 300000 : 0))
    throw new TypeError('Expected a UTC timestamp in milliseconds through now');
  return code;
}

function createLedger(db, siteId) {
  const insert = db.prepare(`INSERT INTO sales
    (site_id, order_hash, ts, amount_minor, currency, source, medium, campaign, tag, session_id, provider)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(site_id, order_hash) DO NOTHING`);
  // A checkout event with metadata can follow an unattributed PaymentIntent.
  const enrich = db.prepare(`UPDATE sales SET source=?, medium=?, campaign=?, tag=?, session_id=?
    WHERE site_id=? AND order_hash=? AND currency=? AND amount_minor=? AND source IS NULL`);
  const adjust = db.prepare(`INSERT INTO adjustments
    (site_id, order_hash, adjustment_hash, currency, ts, kind, amount_minor)
    VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(site_id, order_hash, adjustment_hash)
    DO UPDATE SET amount_minor=excluded.amount_minor, ts=excluded.ts
    WHERE ? AND excluded.amount_minor>adjustments.amount_minor
      AND excluded.currency=adjustments.currency AND excluded.kind=adjustments.kind`);

  function sale({ orderId, amountMinor, currency, paidAt = Date.now(), attribution }, provider = null) {
    const hash = digest(siteId, provider, orderId);
    const code = validate(amountMinor, currency, paidAt, provider);
    if (paidAt < Date.now() - HISTORY) return false;
    const context = [label(attribution?.source), label(attribution?.medium), label(attribution?.campaign),
      cleanTag(attribution?.tag), label(attribution?.sessionId)];
    const added = insert.run(siteId, hash, paidAt, amountMinor, code, ...context, provider).changes;
    if (!added && provider && context[0]) enrich.run(...context, siteId, hash, code, amountMinor);
    return added === 1;
  }

  function adjustment({ orderId, adjustmentId, amountMinor, currency, occurredAt = Date.now(),
    type = 'refund', cumulative = false }, provider = null) {
    if (!['refund', 'chargeback', 'reversal'].includes(type)) throw new TypeError('Invalid adjustment type');
    const code = validate(amountMinor, currency, occurredAt, provider);
    if (occurredAt < Date.now() - HISTORY) return false;
    return adjust.run(siteId, digest(siteId, provider, orderId), digest(siteId, provider, adjustmentId),
      code, occurredAt, type, amountMinor, cumulative ? 1 : 0).changes === 1;
  }
  return { sale, adjustment };
}

module.exports = { createLedger, currencies, digest, HISTORY };
