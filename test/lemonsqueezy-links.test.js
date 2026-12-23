'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createHmac } = require('node:crypto');
const { openStore } = require('../src/store');
const { createLedger, HISTORY } = require('../src/revenue');
const { createPayments, configure } = require('../src/payments');
const { dumpAll } = require('./helpers');

const now = new Date().toISOString();
const subscriptionId = 987654321;
function subscription(token, created_at = now) {
  return {
    meta: { event_name: 'subscription_created', custom_data: { meatlytics_id: token } },
    data: { type: 'subscriptions', id: String(subscriptionId), attributes: { created_at } },
  };
}
function invoice(id, attributes = {}) {
  return {
    meta: { event_name: 'subscription_payment_success' },
    data: { type: 'subscription-invoices', id, attributes: {
      status: 'paid', total: 700, currency: 'EUR', billing_reason: 'renewal',
      subscription_id: subscriptionId, created_at: now, updated_at: now, ...attributes,
    } },
  };
}

function fixture(t) {
  const store = openStore(':memory:');
  const { db } = store;
  t.after(() => db.close());
  const provider = 'lemonsqueezy';
  const secret = 'fixture-key';
  function instance(site) {
    return createPayments(store, site, configure({ [provider]: secret }), context => context, createLedger(db, site));
  }
  function token(source = 'newsletter') {
    return instance('shop').checkout({
      source, medium: 'email', campaign: 'launch', tag: 'release', sessionId: 'session',
    }, provider).checkout_data.custom.meatlytics_id;
  }
  // Recreate the payment handler for every signed event. Only SQLite state
  // survives, just as when two webhook deliveries hit different workers.
  function deliver(event, site = 'shop') {
    const body = Buffer.from(JSON.stringify(event));
    const signature = createHmac('sha256', secret).update(body).digest('hex');
    let status;
    instance(site).webhook({ body, headers: { 'x-signature': signature } }, {
      writeHead(code) { status = code; return this; }, end() {},
    }, provider);
    assert.equal(status, 200);
  }
  const sales = () => db.prepare('SELECT amount_minor,source,medium,campaign,tag,session_id FROM sales ORDER BY rowid').all();
  return { store, db, deliver, sales, token };
}

test('Lemon Squeezy links renewals without invoice metadata before or after subscription creation', t => {
  const { db, token, sales, deliver } = fixture(t);
  const context = token();
  const created = subscription(context);
  const renewal = invoice(String(subscriptionId)); // typed invoice and subscription IDs may overlap
  const update = invoice('8877665544', { billing_reason: 'updated' });
  deliver(renewal);
  assert.equal(sales()[0].source, null);
  deliver(created);
  deliver(update);
  deliver(created);
  deliver(renewal);
  deliver(invoice('112233', { billing_reason: 'initial' }));
  const row = { amount_minor: 700, source: 'newsletter', medium: 'email',
    campaign: 'launch', tag: 'release', session_id: 'session' };
  assert.deepEqual(sales(), [row, row]);
  const dump = dumpAll(db);
  for (const id of [String(subscriptionId), '8877665544', context]) assert.ok(!dump.includes(id));
});

test('Lemon Squeezy ignores unknown, stale and cross-site checkout links and prunes old references', t => {
  const { store, db, deliver, token, sales } = fixture(t);
  const context = token();
  deliver(subscription('f'.repeat(48)));
  deliver(subscription(context), 'elsewhere');
  deliver(subscription(context, new Date(Date.now() - HISTORY - 1000).toISOString()));
  deliver(invoice('10'));
  assert.equal(sales()[0].source, null);
  deliver(subscription(context));
  assert.equal(sales()[0].source, 'newsletter');
  db.exec('UPDATE checkout_context SET ts=0');
  deliver(invoice('11'));
  assert.equal(sales()[1].source, null);
  db.exec('UPDATE lemonsqueezy_links SET ts=0');
  store.prune();
  assert.equal(db.prepare('SELECT COUNT(*) n FROM lemonsqueezy_links').get().n, 0);
});

test('Lemon Squeezy leaves unrelated subscriptions and explicit invoice attribution alone', t => {
  const { token, deliver, sales } = fixture(t);
  const renewal = invoice('12');
  renewal.meta.custom_data = { meatlytics_id: token('direct-invoice') };
  deliver(renewal);
  deliver(subscription(token()));
  deliver(invoice('13', { subscription_id: 42 }));
  assert.deepEqual(sales().map(row => row.source), ['direct-invoice', null]);
});
