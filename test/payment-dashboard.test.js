'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createHmac, randomBytes } = require('node:crypto');
const http = require('node:http');
const request = require('./request');
const analytics = require('../src');
const { tmpDbPath } = require('./helpers');

const route = '/_analytics/api/payments';
const keys = Array.from({ length: 3 }, () => 'whsec_' + randomBytes(16).toString('hex'));
const connect = { action: 'save', provider: 'stripe', webhookSecret: keys[0], revision: null, testMode: false };
const disconnect = revision => ({ action: 'disconnect', provider: 'stripe', revision });
const stripe = body => body.providers.find(p => p.provider === 'stripe');

function noSecrets(res) {
  for (const secret of keys) assert.ok(!res.text.includes(secret), 'response exposes webhook secret');
}

function setup(t, overrides = {}) {
  const app = analytics({ siteId: 'shop', dbPath: ':memory:', apiKey: 'key', ...overrides });
  const server = http.createServer((req, res) => app(req, res));
  t.after(() => { app.stop(); app.store.db.close(); });
  const session = { Cookie: 'gm_dash=' + app.auth.makeSession() };
  const read = async () => (await request(server).get(route).set(session).expect(200).expect(noSecrets)).body;
  const write = async (data, code = 200) =>
    (await request(server).post(route).set(session).send(data).expect(code).expect(noSecrets)).body;
  const api = async path => (await request(server).get('/gm/api/' + path)
    .set('Authorization', 'Bearer key').expect(200).expect(noSecrets)).body;
  function payment(secret, id, livemode = true) {
    const ts = Math.floor(Date.now() / 1000);
    const raw = JSON.stringify({ type: 'payment_intent.succeeded', livemode, created: ts,
      data: { object: { id, status: 'succeeded', amount_received: 1500, currency: 'eur' } } });
    const signature = createHmac('sha256', secret).update(ts + '.' + raw).digest('hex');
    return request(server).post('/gm/webhooks/stripe').type('json')
      .set('Stripe-Signature', 't=' + ts + ',v1=' + signature).send(raw);
  }
  return { app, server, session, read, write, api, payment };
}

test('payment configuration requires a dashboard session and same-site JSON writes', async t => {
  const { server, session, read } = setup(t);
  for (const headers of [{}, { Authorization: 'Bearer key' }]) {
    await request(server).get(route).set(headers).expect(401);
    await request(server).post(route).set(headers).send(connect).expect(401);
  }
  await request(server).post(route).set(session).set('Sec-Fetch-Site', 'cross-site').send(connect).expect(403);
  await request(server).post(route).set(session).set('Origin', 'https://other.example').send(connect).expect(403);
  const form = await request(server).post(route).set(session).type('text').send(JSON.stringify(connect));
  assert.ok([400, 403, 415].includes(form.status));
  const { providers } = await read();
  assert.deepEqual(providers.map(p => p.provider).sort(), ['lemonsqueezy', 'paddle', 'stripe']);
  for (const p of providers) {
    assert.equal(p.source, 'none');
    assert.equal(p.revision, null);
    assert.equal(p.lastReceived, null);
    assert.equal(typeof p.testMode, 'boolean');
  }
});

test('payment configuration rejects unknown providers and malformed settings without enabling webhooks', async t => {
  const { write, read, payment } = setup(t);
  for (const invalid of [{ provider: 'unknown' }, { action: 'unknown' }, { testMode: 'false' },
    { webhookSecret: '' }, { webhookSecret: 123 }, { webhookSecret: 'whsec_short' }]) {
    await write({ ...connect, ...invalid }, 400);
  }
  assert.equal(stripe(await read()).source, 'none');
  await payment(keys[0], 'pi_unconfigured').expect(404);
});

test('dashboard sandbox receives signed test traffic without adding orders to revenue', async t => {
  const { read, write, api, payment } = setup(t);
  const saved = stripe(await write({ ...connect, testMode: true }));
  assert.equal(saved.source, 'dashboard');
  assert.equal(saved.testMode, true);
  assert.equal(saved.lastReceived, null);
  await payment(keys[1], 'pi_forged', false).expect(401);
  assert.equal(stripe(await read()).lastReceived, null);
  await payment(keys[0], 'pi_sandbox', false).expect(200);
  assert.ok(stripe(await read()).lastReceived > 0);
  await payment(keys[0], 'pi_live').expect(200);
  assert.deepEqual(await api('revenue'), []);
});

test('dashboard connection survives restart, rotates immediately and disconnects without deleting sales', async t => {
  const dbPath = tmpDbPath();
  const first = setup(t, { dbPath });
  const saved = stripe(await first.write(connect));
  assert.equal(saved.source, 'dashboard');
  assert.equal(typeof saved.revision, 'string');
  assert.equal(saved.testMode, false);
  await first.payment(keys[0], 'pi_first').expect(200);
  const { read, write, payment, api } = setup(t, { dbPath });
  const persisted = stripe(await read());
  assert.equal(persisted.revision, saved.revision);
  assert.ok(persisted.lastReceived > 0);
  await payment(keys[0], 'pi_second').expect(200);
  await api('payments');
  const rotated = stripe(await write({ ...connect, revision: persisted.revision, webhookSecret: keys[1] }));
  assert.equal(typeof rotated.revision, 'string');
  assert.notEqual(rotated.revision, persisted.revision);
  await write({ ...connect, revision: persisted.revision }, 409);
  await write(disconnect(persisted.revision), 409);
  await payment(keys[0], 'pi_old').expect(401);
  await payment(keys[1], 'pi_third').expect(200);
  assert.equal(stripe(await write(disconnect(rotated.revision))).source, 'none');
  await payment(keys[1], 'pi_disabled').expect(404);
  const after = setup(t, { dbPath });
  assert.equal(stripe(await after.read()).source, 'none');
  const [total] = await after.api('revenue');
  assert.equal(total.orders, 3);
  assert.equal(total.netMinor, 4500);
});

test('server credentials override saved dashboard credentials and cannot be changed through the dashboard', async t => {
  const dbPath = tmpDbPath();
  await setup(t, { dbPath }).write(connect);
  const { read, write, payment, api } = setup(t, { dbPath, payments: { stripe: keys[2] } });
  const { source, revision } = stripe(await read());
  assert.equal(source, 'server');
  await write({ ...connect, revision, webhookSecret: keys[1] }, 409);
  await write(disconnect(revision), 409);
  await payment(keys[0], 'pi_saved').expect(401);
  await payment(keys[2], 'pi_managed').expect(200);
  assert.equal((await api('revenue'))[0].orders, 1);
  await api('payments');
});

test('Paddle and Lemon Squeezy dashboard connections use provider-specific signing keys and keep tests out of sales', async t => {
  const { server, read, write, api } = setup(t);
  const now = new Date().toISOString();
  const providers = [
    { provider: 'paddle', key: 'pdl_ntfset_' + randomBytes(16).toString('hex'),
      event: { event_type: 'transaction.completed', occurred_at: now, data: { id: 'txn_fromdashboard',
        status: 'completed', currency_code: 'EUR', details: { totals: { grand_total: '900' } } } } },
    { provider: 'lemonsqueezy', key: randomBytes(16).toString('hex'),
      event: { meta: { event_name: 'order_created' }, data: { type: 'orders', id: '77',
        attributes: { status: 'paid', total: 900, currency: 'EUR', created_at: now } } } },
  ];
  for (const { provider, key, event } of providers) {
    await write({ ...connect, provider, webhookSecret: 'bad' }, 400);
    let revision = null;
    for (const testMode of [true, false]) {
      const result = await write({ action: 'save', provider, revision, testMode, webhookSecret: key });
      assert.ok(!JSON.stringify(result).includes(key));
      const saved = result.providers.find(p => p.provider === provider);
      assert.equal(saved.lastReceived, null);
      revision = saved.revision;
      if (event.meta) event.meta.test_mode = testMode;
      const raw = JSON.stringify(event);
      const ts = Math.floor(Date.now() / 1000);
      const sign = prefix => createHmac('sha256', key).update(prefix + raw).digest('hex');
      const sig = provider === 'paddle'
        ? { 'Paddle-Signature': 'ts=' + ts + ';h1=' + sign(ts + ':') }
        : { 'X-Signature': sign('') };
      await request(server).post('/gm/webhooks/' + provider).set(sig).type('json').send(raw).expect(200);
      assert.ok((await read()).providers.find(p => p.provider === provider).lastReceived);
      const [report] = await api('revenue');
      assert.equal(report?.providers.some(p => p.provider === provider) ?? false, !testMode);
    }
  }
  assert.equal((await api('revenue'))[0].netMinor, 1800);
});

test('missing payment key never exposes credentials or stops the merchant checkout', async t => {
  const dbPath = tmpDbPath();
  const { app, read, write, payment } = setup(t, { dbPath });
  const result = await write(connect);
  require('node:fs').renameSync(dbPath + '.payments.key', dbPath + '.payments.key.backup');
  assert.equal(stripe(await read()).source, 'unavailable');
  await payment(keys[0], 'pi_closed').expect(503);
  await write({ ...connect, revision: stripe(result).revision }, 503);
  assert.deepEqual(app.checkout({}, 'stripe'), {});
});

test('connecting and disconnecting switch the tracker on reload without exposing settings or test references', async t => {
  const { server, write } = setup(t);
  require('../scripts/build').build();
  const tracker = async () => (await request(server).get('/gm.js')
    .expect('Cache-Control', 'private, no-cache, must-revalidate')
    .expect('CDN-Cache-Control', 'no-store').expect(noSecrets).expect(200)).text;
  const refs = async () => (await request(server).post('/gm/e')
    .set({ Host: 'shop.test', Origin: 'http://shop.test', 'X-GM-Checkout': '1', 'User-Agent': 'Mozilla/5.0' })
    .send({ e: [{ t: 'pageview', p: '/' }] }).expect(204)).headers['x-gm-checkout'];
  const original = await tracker();
  const { headers: { etag } } = await request(server).get('/gm.js').expect(200);
  await request(server).get('/gm.js').set('If-None-Match', etag).expect(304);
  assert.doesNotMatch(original, /client_reference_id/);
  assert.equal(await refs(), undefined);
  const sandbox = stripe(await write({ ...connect, testMode: true }));
  assert.equal(await refs(), undefined);
  const saved = stripe(await write({ ...connect, revision: sandbox.revision }));
  await request(server).get('/gm.js').set('If-None-Match', etag).expect(200);
  assert.match(await tracker(), /client_reference_id/);
  assert.deepEqual(Object.keys(JSON.parse(await refs())), ['stripe']);
  await write(disconnect(saved.revision));
  assert.equal(await tracker(), original);
  assert.equal(await refs(), undefined);
});

test('payment logos are local, accessible in the dashboard and served from subpath installations', async t => {
  const { server } = setup(t, { basePath: '/analytics' });
  const html = (await request(server).get('/_analytics').expect(200)).text;
  assert.match(html, /BASE\+['"]\/gm\/payment-logos\.svg#/);
  assert.match(html, /role="img" aria-label=/);
  const icons = await request(server).get('/gm/payment-logos.svg').expect('Content-Type', /image\/svg/).expect(200);
  const sprite = icons.body.toString();
  for (const id of ['stripe', 'paddle', 'lemonsqueezy']) assert.ok(sprite.includes('id="' + id + '"'));
  assert.doesNotMatch(sprite, /<script|<image|href=/i);
});
