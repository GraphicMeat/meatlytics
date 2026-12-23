'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { openStore } = require('../src/store');
const { createLedger, digest, HISTORY } = require('../src/revenue');
const { parse } = require('../src/payments/stripe');
const { linkStripe } = require('../src/payments/stripe-links');
const { dumpAll } = require('./helpers');

const now = Math.floor(Date.now() / 1000);
const token = 'ab'.repeat(24);
const event = (type, object) => ({ type, created: now, data: { object } });
const checkout = event('checkout.session.completed', {
  mode: 'subscription', payment_status: 'no_payment_required', subscription: 'sub_private', client_reference_id: token,
});
const invoice = event('invoice.paid', {
  id: 'in_private', parent: { type: 'subscription_details', subscription_details: { subscription: 'sub_private' } },
  amount_paid: 799, currency: 'eur', status: 'paid',
});
const applied = event('invoice_payment.paid', {
  invoice: 'in_private', amount_paid: 799, status: 'paid', payment: { type: 'payment_intent', payment_intent: 'pi_private' },
});
const paid = event('payment_intent.succeeded', {
  id: 'pi_private', status: 'succeeded', amount_received: 799, currency: 'eur',
});

function fixture(t) {
  const store = openStore(':memory:');
  const { db } = store;
  t.after(() => db.close());
  const attribution = { source: 'newsletter', medium: 'email', campaign: 'launch', tag: 'release', sessionId: 'session' };
  db.prepare('INSERT INTO checkout_context(site_id, provider, token_hash, ts, attribution) VALUES (?,?,?,?,?)')
    .run('site', 'stripe', digest('site', 'stripe', token), Date.now(), JSON.stringify(attribution));
  const deliver = (snapshot, site = 'site') => {
    const ledger = createLedger(db, site);
    for (const entry of parse(snapshot)) ledger.sale(entry, 'stripe');
    linkStripe(db, site, snapshot);
  };
  const sales = () => db.prepare('SELECT amount_minor,source,medium,campaign,tag,session_id FROM sales').all();
  return { store, db, deliver, sales };
}

test('Stripe subscription billing reconciles regardless of which event arrives last, including retries', t => {
  const { db, deliver, sales } = fixture(t);
  const events = [checkout, invoice, applied, paid];
  for (const last of events) {
    db.exec('DELETE FROM stripe_links; DELETE FROM sales');
    for (const item of events) if (item !== last) deliver(item);
    assert.ok(!sales().some(s => s.source));
    deliver(last);
    for (const item of events) deliver(item);
    assert.deepEqual(sales(), [{ amount_minor: 799, source: 'newsletter', medium: 'email',
      campaign: 'launch', tag: 'release', session_id: 'session' }]);
  }
  const dump = dumpAll(db);
  for (const value of ['sub_private', 'in_private', 'pi_private', token]) assert.ok(!dump.includes(value));
});

test('Stripe credits renewals, including legacy invoices, without creating revenue from subscription links', t => {
  const { deliver, sales } = fixture(t);
  deliver(checkout);
  deliver(invoice);
  deliver(applied);
  assert.deepEqual(sales(), []);
  deliver(paid);
  deliver(event('invoice.paid', { ...invoice.data.object, id: 'in_legacy', parent: null,
    subscription: 'sub_private', payment_intent: 'pi_legacy' }));
  deliver(event('payment_intent.succeeded', { ...paid.data.object, id: 'pi_legacy' }));
  deliver(event('payment_intent.succeeded', { ...paid.data.object, id: 'pi_renewal' }));
  deliver(event('invoice.paid', { ...invoice.data.object, id: 'in_renewal',
    payments: { data: [{ ...applied.data.object, payment: { payment_intent: { id: 'pi_renewal' } } }] } }));
  assert.deepEqual(sales().map(row => row.source), ['newsletter', 'newsletter', 'newsletter']);
});

test('Stripe invoice allocations only link metadata, even when partial payments arrive before the full intent', t => {
  const { db, deliver, sales } = fixture(t);
  const allocation = event('invoice.paid', {
    status: 'paid', currency: 'eur', amount_paid: 299,
    parent: { subscription_details: { metadata: { meatlytics_id: token } } },
    payments: { data: [{ ...applied.data.object, amount_paid: 299 }] },
  });
  const other = event('invoice.paid', {
    id: 'in_other', subscription: 'sub_other', status: 'paid', currency: 'eur', amount_paid: 500,
    subscription_details: { metadata: { meatlytics_id: token } }, payment_intent: 'pi_private',
  });
  for (const sequence of [[allocation, paid], [paid, allocation], [other, allocation, paid], [paid, other, allocation]]) {
    db.exec('DELETE FROM stripe_links; DELETE FROM sales');
    let captured = false;
    for (const snapshot of sequence) {
      deliver(snapshot);
      if (snapshot === paid) captured = true;
      if (!captured) assert.deepEqual(sales(), []);
    }
    assert.deepEqual(sales().map(row => [row.amount_minor, row.source]), [[799, 'newsletter']]);
  }
});

test('Stripe links are site-specific, expire with checkout data and never replace direct attribution', t => {
  const { db, store, deliver, sales } = fixture(t);
  deliver(paid);
  deliver(invoice);
  deliver(applied);
  deliver(checkout, 'another');
  deliver({ ...checkout, created: now - HISTORY / 1000 - 1 });
  assert.equal(sales()[0].source, null);
  db.prepare('UPDATE checkout_context SET ts=0').run();
  deliver(checkout);
  assert.equal(sales()[0].source, null);
  db.prepare('UPDATE checkout_context SET ts=?').run(Date.now());
  db.prepare("UPDATE sales SET source='existing'").run();
  deliver(checkout);
  assert.equal(sales()[0].source, 'existing');
  db.exec('UPDATE stripe_links SET ts=0');
  store.prune();
  assert.equal(db.prepare('SELECT COUNT(*) n FROM stripe_links').get().n, 0);
});
