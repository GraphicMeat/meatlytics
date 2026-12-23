'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createHmac } = require('node:crypto');
const http = require('node:http');
const request = require('./request');
const analytics = require('../src');
const { dumpAll, tmpDbPath } = require('./helpers');

const payments = { stripe: 'whsec_example', paddle: 'pdl_example', lemonsqueezy: 'ls_example' };
const headers = { host: 'shop.test', 'user-agent': 'Mozilla/5.0', 'x-forwarded-for': '192.0.2.9' };

function setup(t, overrides = {}) {
  const app = analytics({ siteId: 'shop', dbPath: ':memory:', apiKey: 'key', payments, ...overrides });
  const server = http.createServer((req, res) => app(req, res));
  t.after(() => { app.stop(); app.store.db.close(); });
  const visit = (source = 'launch') => request(server).post('/gm/e').set(headers).send({
    g: 'v3', e: [{ t: 'pageview', p: '/', u: source ? { s: source, c: 'spring' } : {} }],
  }).expect(204);
  const api = async path => (await request(server).get('/gm/api/' + path).set('Authorization', 'Bearer key').expect(200)).body;
  function post(provider, event, code = 200, secret = payments[provider]) {
    const raw = typeof event === 'string' ? event : JSON.stringify(event, null, 2);
    const ts = Math.floor(Date.now() / 1000);
    const sign = prefix => createHmac('sha256', secret).update(prefix + raw).digest('hex');
    const signature = {
      stripe: { 'Stripe-Signature': 't=' + ts + ',v1=' + sign(ts + '.') },
      paddle: { 'Paddle-Signature': 'ts=' + ts + ';h1=' + sign(ts + ':') },
      lemonsqueezy: { 'X-Signature': sign('') },
    };
    return request(server).post('/gm/webhooks/' + provider).set(signature[provider]).type('json').send(raw).expect(code);
  }
  return { app, server, api, visit, post };
}

const now = new Date().toISOString();
const stripe = (type, object) => ({ type, livemode: true, created: Math.floor(Date.now() / 1000), data: { object } });
const pi = { id: 'pi_private', status: 'succeeded', amount_received: 2000, currency: 'eur' };
const paddle = (event_type, data) => ({ event_type, occurred_at: now, data });
const lemon = (event_name, custom_data, attrs) => ({
  meta: { event_name, custom_data },
  data: { type: 'orders', id: '43400', attributes: {
    status: 'paid', total: 2000, currency: 'EUR', created_at: now, updated_at: now, ...attrs,
  } },
});

test('three signed payment providers link a checkout visit and reconcile with release, campaign and acquisition', async t => {
  const { app, api, visit, post } = setup(t);
  await visit();
  const a = app.checkout({ headers }, 'stripe');
  const b = app.checkout({ headers }, 'paddle');
  const c = app.checkout({ headers }, 'lemonsqueezy');
  assert.match(a.metadata.meatlytics_id, /^[0-9a-f]{48}$/);
  assert.ok(!JSON.stringify([a,b,c]).includes('launch'));

  // A metadata-less PaymentIntent delivery before Checkout must not lose the campaign.
  await post('stripe', stripe('payment_intent.succeeded', pi));
  const checkout = stripe('checkout.session.completed', {
    payment_intent: pi.id, payment_status: 'paid', amount_total: 2000,
    currency: 'eur', metadata: a.metadata, customer_email: 'private@example.test',
  });
  const transaction = paddle('transaction.completed', {
    id: 'txn_private', status: 'completed', currency_code: 'EUR', details: { totals: { grand_total: '2000' } }, ...b,
  });
  for (let i = 0; i < 2; i++) {
    await post('stripe', checkout);
    await post('paddle', transaction);
    await post('lemonsqueezy', lemon('order_created', c.checkout_data.custom));
  }
  const [r] = await api('revenue?tag=v3');
  assert.equal(r.orders, 3);
  assert.equal(r.netMinor, 6000);
  assert.equal(r.versions[0].tag, 'v3');
  assert.equal(r.campaigns[0].campaign, 'spring');
  assert.equal(r.campaigns[0].revenueMinor, 6000);
  assert.deepEqual(r.providers.map(p => p.provider), ['lemonsqueezy','paddle','stripe']);
  assert.deepEqual(await api('acquisition?currency=EUR'), [
    { source: 'launch', visitors: 1, paidVisitors: 1, conversionRate: 1, orders: 3, revenueMinor: 6000, revenuePerVisitorMinor: 6000 },
  ]);
  assert.equal((await api('compare?all=1&min=0')).segments[0].revenue[0].netMinor, 6000);
  const status = await api('payments');
  assert.ok(status.every(s => s.lastReceived && !s.testMode));
  for (const secret of [...Object.values(payments), pi.id, 'txn_private', 'private@example.test', a.metadata.meatlytics_id]) {
    assert.ok(!dumpAll(app.store.db).includes(secret));
    assert.ok(!JSON.stringify(status).includes(secret));
  }
});

test('out-of-order refunds, chargebacks and reversals reconcile by payment and currency exactly once', async t => {
  const { post, api } = setup(t);
  const refund = stripe('refund.created', { id: 're_1', payment_intent: pi.id, amount: 300, currency: 'EUR', status: 'succeeded' });
  await post('stripe', refund);
  await post('stripe', { ...refund, type: 'refund.updated' });
  await post('stripe', stripe('charge.dispute.closed', { id: 'dp_1', status: 'lost', payment_intent: pi.id, currency: 'EUR', amount: 250 }));
  await post('stripe', stripe('payment_intent.succeeded', pi));
  await post('lemonsqueezy', lemon('order_created'));
  for (const total of [300,600,300]) {
    await post('lemonsqueezy', lemon('order_refunded', null, { status: 'partial_refund', refunded_amount: total }));
  }
  await post('paddle', paddle('transaction.completed', {
    id: 'txn_private', status: 'completed', currency_code: 'EUR', details: { totals: { grand_total: '2000' } },
  }));
  for (const action of ['chargeback','chargeback_reverse','chargeback_reverse','refund']) {
    await post('paddle', paddle('adjustment.updated', { action, status: 'approved', transaction_id: 'txn_private',
      id: 'adj_' + action, currency_code: 'EUR', totals: { total: '100' } }));
  }
  const [r] = await api('revenue');
  assert.equal(r.refundedMinor, 1000);
  assert.equal(r.chargebackMinor, 250);
  assert.equal(r.netMinor, 4750);
  assert.equal(r.sources[0].source, null);
  assert.equal(r.sources[0].netMinor, 4750);
});

test('webhooks reject bad signatures and malformed or oversized bodies, status requires dashboard authorization', async t => {
  const { server, post, api } = setup(t);
  for (const provider of Object.keys(payments)) {
    await post(provider, {}, 401, 'wrong');
    await post(provider, '{', 400);
  }
  await request(server).post('/gm/webhooks/stripe').send('a'.repeat(1024 * 1024 + 1)).expect(413);
  await request(server).post('/gm/webhooks/unknown').expect(404);
  for (const route of ['acquisition', 'payments', 'retention', 'revenue'])
    await request(server).get('/gm/api/' + route).expect(401);
  await post('stripe', { ...stripe('payment_intent.succeeded', pi), livemode: false });
  await post('lemonsqueezy', lemon('order_created', null, { test_mode: true }));
  assert.deepEqual(await api('revenue'), []);
});

test('sandbox configuration is explicit, unconfigured endpoints stay closed, forged attribution is ignored', async t => {
  const { app, post, api, server } = setup(t, { payments: { stripe: { webhookSecret: payments.stripe, testMode: true } } });
  assert.throws(() => app.checkout({ headers }, 'unknown'));
  assert.deepEqual(app.checkout({ headers }, 'paddle'), {});
  assert.deepEqual(app.checkout({ headers }, 'stripe'), {});
  await request(server).post('/gm/webhooks/paddle').expect(404);
  await post('stripe', stripe('payment_intent.succeeded', pi));
  assert.deepEqual(await api('revenue'), []);
  await post('stripe', { ...stripe('payment_intent.succeeded', {
    ...pi, metadata: { meatlytics_id: 'fake', source: 'untrusted' },
  }), livemode: false });
  const [r] = await api('revenue');
  assert.equal(r.sources[0].source, null);
});

test('consented cross-session linking uses the selected model and survives a restart without storing raw identity', async t => {
  const id = 'a-unique-consented-account';
  const options = { dbPath: tmpDbPath(), returningVisitor: () => id };
  const { app, visit, api } = setup(t, options);
  await visit('first');
  app.collector.flush();
  app.store.db.exec('UPDATE sessions SET last_ts=0');
  await visit('second');
  app.collector.flush();
  app.store.db.exec('UPDATE sessions SET last_ts=0');
  await visit(null);
  assert.equal(app.captureAttribution({ headers }).source, 'second');
  const other = setup(t, { ...options, attributionModel: 'first' });
  assert.equal(other.app.captureAttribution({ headers }).source, 'first');
  assert.equal((await api('retention'))[0].visitors, 1);
  assert.ok(!dumpAll(app.store.db).includes(id));
  assert.equal(setup(t, { ...options, returningVisitor: () => null }).app.captureAttribution({ headers }), null);
});

test('manual refunds never offset unrelated orders and repeated notifications are ignored', async t => {
  const { app, api } = setup(t);
  const sale = { orderId: '123', currency: 'EUR', amountMinor: 2000 };
  app.recordSale(sale);
  app.recordSale({ ...sale, orderId: '124' });
  const refund = { ...sale, adjustmentId: 'refund' };
  assert.ok(app.recordRefund(refund));
  assert.equal(app.recordRefund(refund), false);
  app.recordRefund({ ...refund, adjustmentId: 'extra', amountMinor: 500 });
  app.recordRefund({ ...refund, orderId: '124', currency: 'USD' });
  assert.equal((await api('revenue'))[0].netMinor, 2000);
});

test('Stripe subscription invoice and PaymentIntent deliveries credit one order, even after restart', async t => {
  const dbPath = tmpDbPath();
  const first = setup(t, { dbPath });
  await first.visit();
  const { subscription_data } = first.app.checkout({ headers }, 'stripe', { mode: 'subscription' });
  const { post, api } = setup(t, { dbPath });
  await post('stripe', stripe('payment_intent.succeeded', pi));
  await post('stripe', stripe('invoice.paid', {
    status: 'paid', amount_paid: 2000, currency: 'eur', parent: { subscription_details: subscription_data },
    payments: { data: [{ status: 'paid', payment: { payment_intent: pi.id }, amount_paid: 2000 }] },
  }));
  const [r] = await api('revenue');
  assert.equal(r.orders, 1);
  assert.equal(r.sources[0].source, 'launch');
});

test('first consent at checkout can use an anonymous landing without linking it to retention', async t => {
  const { app, api, visit } = setup(t, { returningVisitor: req => req.customerId });
  await visit();
  assert.equal(app.captureAttribution({ headers, customerId: 'just-joined' }).source, 'launch');
  assert.deepEqual(await api('retention'), []);
});

test('environment setup only enables providers with signing secrets and never exposes them', () => {
  const { configure } = require('../src/payments');
  const key = 'MEATLYTICS_STRIPE_WEBHOOK_SECRET';
  const original = process.env[key];
  try {
    process.env[key] = 'whsec_env';
    assert.equal(configure(true).get('stripe').webhookSecret, 'whsec_env');
    assert.equal(configure().size, 0);
    assert.throws(() => configure({ stripe: '' }));
    assert.throws(() => configure({ unknown: 'secret' }));
  } finally {
    if (original === undefined) delete process.env[key];
    else process.env[key] = original;
  }
});

const autoHeaders = { ...headers, origin: 'https://shop.test', 'x-forwarded-proto': 'https',
  'sec-fetch-site': 'same-origin', 'x-gm-checkout': '1' };

test('a trusted client address keeps shared proxy visits and checkout attribution separate', async t => {
  const { app, server } = setup(t, { clientIP: req => req.headers['cf-connecting-ip'] });
  for (const [i, source] of ['email', 'social'].entries()) {
    await request(server).post('/gm/e').set(autoHeaders).set('CF-Connecting-IP', '192.0.2.' + (10 + i))
      .send({ e: [{ t: 'pageview', p: '/', u: { s: source } }] }).expect(204);
  }
  for (const [i, source] of ['email', 'social'].entries()) {
    const req = { headers: { ...headers, 'cf-connecting-ip': '192.0.2.' + (10 + i), 'x-forwarded-for': '192.0.2.99' } };
    assert.equal(app.captureAttribution(req).source, source);
    assert.ok(app.checkout(req, 'stripe').metadata.meatlytics_id);
  }
  assert.equal(app.store.db.prepare('SELECT COUNT(DISTINCT session_id) n FROM events').get().n, 2);
  assert.throws(() => analytics({ siteId: 'site', dbPath: ':memory:', clientIP: true }), /clientIP/);
});

test('automatic checkout references bind three signed orders to the original landing, without checkout code', async t => {
  const { app, api, server, post } = setup(t, { payments: undefined });
  const session = { Cookie: 'gm_dash=' + app.auth.makeSession() };
  const secrets = { stripe: 'whsec_autolink_123456', paddle: 'pdl_ntfset_autolink_123456', lemonsqueezy: 'ls_example' };
  for (const [provider, webhookSecret] of Object.entries(secrets)) {
    await request(server).post('/_analytics/api/payments').set(session)
      .send({ action: 'save', revision: null, testMode: false, provider, webhookSecret }).expect(200);
  }
  const landing = await request(server).post('/gm/e').set(autoHeaders)
    .send({ g: 'v3', e: [{ t: 'pageview', p: '/', u: { s: 'newsletter', c: 'spring', m: 'email' } }] }).expect(204);
  assert.equal(landing.headers['cache-control'], 'no-store');
  const checkout = await request(server).post('/gm/e').set(autoHeaders)
    .send({ e: [{ t: 'pageview', p: '/pricing', r: 'https://shop.test/' }] }).expect(204);
  const refs = JSON.parse(checkout.headers['x-gm-checkout']);
  assert.deepEqual(Object.keys(refs).sort(), Object.keys(secrets).sort());
  assert.equal(new Set(Object.values(refs)).size, 3);
  assert.deepEqual(await api('revenue'), []);
  for (const ref of Object.values(refs)) {
    assert.match(ref, /^[a-f0-9]{48}$/);
    assert.ok(!dumpAll(app.store.db).includes(ref));
  }
  await post('stripe', stripe('payment_intent.succeeded', pi), 200, secrets.stripe);
  await post('stripe', stripe('checkout.session.completed', {
    payment_intent: pi.id, payment_status: 'paid', amount_total: 2000, currency: 'eur', client_reference_id: refs.stripe,
  }), 200, secrets.stripe);
  await post('paddle', paddle('transaction.completed', {
    id: 'txn_auto', status: 'completed', currency_code: 'EUR', details: { totals: { grand_total: '2000' } },
    custom_data: { meatlytics_id: refs.paddle },
  }), 200, secrets.paddle);
  await post('lemonsqueezy', lemon('order_created', { meatlytics_id: refs.lemonsqueezy }));
  const [r] = await api('revenue?tag=v3');
  assert.equal(r.orders, 3);
  assert.equal(r.sources[0].source, 'newsletter');
  assert.equal(r.campaigns[0].campaign, 'spring');
  assert.equal(r.campaigns[0].channels[0].medium, 'email');
  assert.equal(r.campaigns[0].channels[0].netMinor, 6000);
  assert.equal((await api('acquisition?currency=EUR'))[0].paidVisitors, 1);

  // The token from another provider must not match, even on a signed event.
  await post('stripe', stripe('payment_intent.succeeded', {
    ...pi, id: 'pi_unlinked', metadata: { meatlytics_id: refs.paddle },
  }), 200, secrets.stripe);
  assert.equal((await api('revenue'))[0].sources.find(s => !s.source).orders, 1);
});

test('references require an eligible same-origin landing, even if a visit exists', async t => {
  const { app, server, visit } = setup(t, { respectDNT: true });
  await visit();
  const e = [{ t: 'pageview', p: '/' }];
  for (const extra of [{ 'sec-fetch-site': 'cross-site' }, { origin: 'https://attacker.test' },
    { origin: 'http://shop.test' }, { dnt: '1' }, { 'user-agent': 'bot' }, { 'x-gm-checkout': '0' }]) {
    const response = await request(server).post('/gm/e').set({ ...autoHeaders, ...extra }).send({ e }).expect(204);
    assert.equal(response.headers['x-gm-checkout'], undefined);
  }
  for (const events of [[], [{ t: 'click', p: '/' }], [{ t: 'invalid' }]]) {
    const response = await request(server).post('/gm/e').set(autoHeaders).send({ e: events }).expect(204);
    assert.equal(response.headers['x-gm-checkout'], undefined);
  }
  assert.equal(app.store.db.prepare('SELECT COUNT(*) n FROM checkout_context').get().n, 0);
});

test('signed subscription events can arrive before Stripe Checkout and credit one automatic sale', async t => {
  const { post, api, server } = setup(t);
  const response = await request(server).post('/gm/e').set(autoHeaders).send({
    e: [{ t: 'pageview', p: '/', r: 'https://news.site/review' }],
  }).expect(204);
  const refs = JSON.parse(response.headers['x-gm-checkout']);
  await post('stripe', stripe('invoice_payment.paid', {
    invoice: 'in_a', status: 'paid', payment: { payment_intent: pi.id },
  }));
  await post('stripe', stripe('payment_intent.succeeded', pi));
  await post('stripe', stripe('invoice.paid', { id: 'in_a', status: 'paid',
    parent: { subscription_details: { subscription: 'sub_a' } } }));
  assert.equal((await api('revenue'))[0].sources[0].source, null);
  const checkout = stripe('checkout.session.completed', { mode: 'subscription',
    payment_status: 'paid', subscription: 'sub_a', client_reference_id: refs.stripe });
  await post('stripe', checkout);
  await post('stripe', checkout);
  const [r] = await api('revenue');
  assert.equal(r.sources[0].source, 'news.site');
  assert.equal(r.orders, 1);
});
