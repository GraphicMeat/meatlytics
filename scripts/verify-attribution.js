#!/usr/bin/env node
'use strict';
// Exercise the installed tracker, collector, webhook adapters and report in
// one process. No ports, provider SDKs, network requests or real credentials.
const assert = require('node:assert/strict');
const { createHmac, randomBytes } = require('node:crypto');
const { Readable } = require('node:stream');
const vm = require('node:vm');
const analytics = require('../src');

const origin = 'https://shop.test';
const providers = ['stripe', 'paddle', 'lemonsqueezy'];
const secrets = Object.fromEntries(providers.map(p => [p, randomBytes(16).toString('hex')]));

// Route even the browser's fetch through the actual middleware in memory.
function request(app, url, { method = 'GET', body = '', headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = Readable.from([Buffer.from(body)]);
    Object.assign(req, { url, method, headers: Object.fromEntries(new Headers(headers)) });
    const timer = setTimeout(() => reject(new Error('No response from ' + url)), 3000);
    const res = {
      statusCode: 200, headers: new Headers(),
      setHeader(k, v) { this.headers.set(k, v); },
      writeHead(code) { this.statusCode = code; return this; },
      end(data) {
        clearTimeout(timer);
        resolve({ status: this.statusCode, headers: this.headers, text: String(data ?? '') });
      },
    };
    app(req, res);
  });
}

function element(kind, attrs) {
  return {
    ...attrs,
    matches(selector) { return selector.split(',').includes(kind); },
    hasAttribute(name) { return Object.hasOwn(this, name); },
    getAttribute(name) { return this[name] ?? null; },
    setAttribute(name, value) { this[name] = value; },
  };
}

async function visit(app, script, provider, index) {
  const stripe = element('a[href]', { href: 'https://buy.stripe.com/test_sample' });
  const paddle = element('.paddle_button[data-items]', { 'data-items': '[{"priceId":"pri_sample"}]' });
  const lemon = element('a[href]', { href: 'https://shop.lemonsqueezy.com/checkout/buy/sample' });
  const location = new URL(origin + '/pricing?utm_source=news&utm_medium=email&utm_campaign=' + provider);
  const document = {
    baseURI: location.href,
    currentScript: { src: origin + '/gm.js', dataset: { tag: 'preflight' } },
    querySelectorAll: () => [stripe, paddle, lemon], addEventListener() {},
  };
  let landing;
  vm.runInNewContext(script, {
    document, location, URL, URLSearchParams, history: {}, navigator: {},
    window: { localStorage: {}, innerWidth: 1200, addEventListener() {} },
    MutationObserver: class { observe() {} }, setInterval() {},
    fetch(path, options) {
      assert.equal(path, '/gm/e');
      return landing = request(app, path, { ...options, headers: {
        ...options.headers, origin, host: location.host, 'sec-fetch-site': 'same-origin',
        'x-forwarded-proto': 'https', 'user-agent': 'Mozilla/5.0', 'x-forwarded-for': '192.0.2.' + (index + 1),
      } });
    },
  }, { filename: 'gm.js', timeout: 2000 });
  assert.ok(landing, 'Missing checkout beacon. Run npm run build to refresh the tracker.');
  assert.equal((await landing).status, 204);
  await new Promise(resolve => setImmediate(resolve));
  // Use only what a merchant's actual checkout would receive from the DOM.
  const tokens = {
    stripe: new URL(stripe.href).searchParams.get('client_reference_id'),
    paddle: JSON.parse(paddle['data-custom-data'] || '{}').meatlytics_id,
    lemonsqueezy: new URL(lemon.href).searchParams.get('checkout[custom][meatlytics_id]'),
  };
  assert.match(tokens[provider] || '', /^[a-f0-9]{48}$/, provider + ' checkout is missing attribution');
  return tokens[provider];
}

async function deliver(app, provider, token) {
  const ts = Math.floor(Date.now() / 1000);
  const iso = new Date(ts * 1000).toISOString();
  const custom = { meatlytics_id: token };
  const events = {
    stripe: { type: 'checkout.session.completed', created: ts, livemode: true, data: { object: {
      payment_intent: 'pi_preflight', payment_status: 'paid', currency: 'eur', amount_total: 1500,
      client_reference_id: token,
    } } },
    paddle: { event_type: 'transaction.completed', occurred_at: iso, data: {
      id: 'txn_preflight', status: 'completed', currency_code: 'EUR', custom_data: custom,
      details: { totals: { grand_total: '1500' } },
    } },
    lemonsqueezy: { meta: { event_name: 'order_created', custom_data: custom }, data: {
      type: 'orders', id: '123', attributes: { status: 'paid', total: 1500, currency: 'EUR', created_at: iso },
    } },
  };
  const body = JSON.stringify(events[provider]);
  const sign = prefix => createHmac('sha256', secrets[provider]).update(prefix + body).digest('hex');
  const headers = {
    stripe: { 'Stripe-Signature': 't=' + ts + ',v1=' + sign(ts + '.') },
    paddle: { 'Paddle-Signature': 'ts=' + ts + ';h1=' + sign(ts + ':') },
    lemonsqueezy: { 'X-Signature': sign('') },
  };
  for (let attempt = 0; attempt < 2; attempt++) {
    const result = await request(app, '/gm/webhooks/' + provider,
      { method: 'POST', body, headers: { ...headers[provider], 'Content-Type': 'application/json' } });
    assert.equal(result.status, 200, provider + ' webhook failed with HTTP ' + result.status);
  }
}

async function main() {
  console.log('Local synthetic checkout check. No real provider connections or charges.');
  // Suppress the one-time setup link for this disposable dashboard.
  const log = console.log;
  let app;
  try {
    console.log = () => {};
    app = analytics({ siteId: 'shop.test', dbPath: ':memory:', payments: secrets });
  } finally { console.log = log; }
  try {
    const script = await request(app, '/gm.js');
    assert.equal(script.status, 200);
    for (const [index, provider] of providers.entries()) {
      const token = await visit(app, script.text, provider, index);
      await deliver(app, provider, token);
      const report = await request(app, '/gm/api/revenue?tag=preflight', {
        headers: { Authorization: 'Bearer ' + app.auth.makeSession() },
      });
      assert.equal(report.status, 200);
      const [eur] = JSON.parse(report.text);
      assert.equal(eur?.currency, 'EUR');
      assert.equal(eur.orders, index + 1);
      assert.equal(eur.providers.find(p => p.provider === provider)?.orders, 1);
      const campaign = eur.campaigns.find(c => c.campaign === provider);
      assert.equal(campaign?.netMinor, 1500);
      assert.equal(campaign.channels[0].source, 'news');
      assert.equal(campaign.channels[0].medium, 'email');
      console.log('PASS ' + provider + ' · tagged checkout attributed once across two deliveries');
    }
  } finally {
    app.stop();
    app.store.db.close();
  }
}

main().catch(error => {
  console.error('Attribution check failed:', error.message);
  process.exitCode = 1;
});
