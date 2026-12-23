'use strict';

const { createSettings } = require('./settings');
const { linkStripe } = require('./stripe-links');
const { linkLemonSqueezy } = require('./lemonsqueezy-links');
const { randomBytes } = require('node:crypto');
const { digest, HISTORY } = require('../revenue');
const adapters = new Map([
  ['stripe', require('./stripe')],
  ['paddle', require('./paddle')],
  ['lemonsqueezy', require('./lemonsqueezy')],
]);
const MAX_BYTES = 1024 * 1024;

function configure(payments = {}) {
  if (payments === true) {
    payments = {};
    for (const name of adapters.keys()) {
      const secret = process.env['MEATLYTICS_' + name.toUpperCase() + '_WEBHOOK_SECRET'];
      if (secret) payments[name] = secret;
    }
    if (!Object.keys(payments).length) throw new TypeError('Set a MEATLYTICS_<PROVIDER>_WEBHOOK_SECRET');
  }
  const configured = new Map();
  for (const [provider, value] of Object.entries(payments)) {
    if (!adapters.has(provider)) throw new TypeError('Unknown payment provider: ' + provider);
    const config = typeof value === 'string' ? { webhookSecret: value } : value;
    if (typeof config?.webhookSecret !== 'string' || !config.webhookSecret.trim())
      throw new TypeError('Missing webhookSecret for ' + provider);
    if (config.testMode !== undefined && typeof config.testMode !== 'boolean')
      throw new TypeError('Expected boolean testMode for ' + provider);
    configured.set(provider, config);
  }
  return configured;
}

// Paddle uses separate destination secrets for sandbox and live traffic.
function testEvent(provider, event) {
  if (provider === 'stripe') return event.livemode === false;
  if (provider === 'lemonsqueezy') return !!(event.meta?.test_mode || event.data?.attributes?.test_mode);
  return null;
}

function createPayments(store, siteId, configured, capture, ledger) {
  const db = store.db;
  const save = db.prepare('INSERT INTO checkout_context(site_id, provider, token_hash, ts, attribution) VALUES (?,?,?,?,?)');
  const lookup = db.prepare('SELECT attribution FROM checkout_context WHERE site_id=? AND provider=? AND token_hash=? AND ts>=?');
  const settings = createSettings(store, siteId);
  const lastKey = provider => (configured.has(provider) ? 'webhook:' : 'dashboardWebhook:') + siteId + ':' + provider;
  const resolve = provider => configured.get(provider) || settings.get(provider);
  const enabled = () => configured.size > 0 || Array.from(adapters.keys()).some(settings.has);

  // The dashboard never receives a secret (or any substring of it).
  function describe(provider) {
    const server = configured.has(provider);
    let config;
    try {
      config = resolve(provider);
    } catch (error) {
      if (error.code !== 'PAYMENT_SETTINGS_UNAVAILABLE') throw error;
      return { provider, source: 'unavailable', revision: null, testMode: false, lastReceived: null };
    }
    return {
      provider, source: server ? 'server' : config ? 'dashboard' : 'none',
      revision: server ? null : config?.revision || null,
      testMode: !!config?.testMode,
      lastReceived: config ? Number(store.metaGet(lastKey(provider))) || null : null,
    };
  }
  const dashboard = () => ({ providers: Array.from(adapters.keys(), describe) });

  // Compare revisions and replace credentials under a single writer lock.
  const change = db.transaction(body => {
    const { provider, action, revision, testMode, webhookSecret } = body || {};
    if (!adapters.has(provider) || !['save', 'disconnect'].includes(action)) return 400;
    if (configured.has(provider)) return 409;
    const current = settings.get(provider);
    if ((current?.revision ?? null) !== revision) return 409;
    if (action === 'disconnect') {
      if (!current) return 409;
      settings.remove(provider);
    } else {
      if (typeof testMode !== 'boolean' || typeof webhookSecret !== 'string') return 400;
      const secret = webhookSecret.trim();
      const pattern = {
        stripe: /^whsec_[A-Za-z0-9_-]{12,240}$/,
        paddle: /^pdl_ntfset_[A-Za-z0-9_-]{12,240}$/,
        lemonsqueezy: /^[^\x00-\x1f\x7f]{6,40}$/,
      }[provider];
      if (!pattern.test(secret)) return 400;
      settings.set(provider, { webhookSecret: secret, testMode });
    }
    db.prepare('DELETE FROM meta WHERE key=?').run(lastKey(provider));
    return 200;
  });

  // Only a random reference, never visit metadata, goes to the checkout.
  function reference(provider, context) {
    const token = randomBytes(24).toString('hex');
    save.run(siteId, provider, digest(siteId, provider, token), Date.now(), JSON.stringify(context));
    return token;
  }

  const saveReferences = db.transaction((providers, context) =>
    Object.fromEntries(providers.map(provider => [provider, reference(provider, context)])));

  // The landing beacon has already passed the collector's privacy and rate
  // checks. Bind references only to our own stored visit, never a client ID.
  function references(req) {
    const providers = [...adapters.keys()].filter(provider => {
      if (configured.has(provider)) return true;
      try {
        return settings.get(provider)?.testMode === false;
      } catch (error) {
        if (error.code !== 'PAYMENT_SETTINGS_UNAVAILABLE') throw error;
        return false;
      }
    });
    if (!providers.length) return;
    const context = capture(req);
    if (!context) return;
    return saveReferences(providers, context);
  }

  function checkout(req, provider, options) {
    if (!adapters.has(provider)) throw new TypeError('Unknown payment provider');
    // Disconnecting analytics must not disable checkout on a merchant's site.
    try {
      if (!resolve(provider)) return {};
    } catch (error) {
      if (error.code === 'PAYMENT_SETTINGS_UNAVAILABLE') return {};
      throw error;
    }
    const context = capture(req);
    if (!context) return {};
    return adapters.get(provider).checkout(reference(provider, context), options);
  }

  const apply = db.transaction((provider, entries, config, event) => {
    // Rotation or disconnect may have happened while reading the request.
    if (config.revision && settings.get(provider)?.revision !== config.revision) return 401;
    // Dashboard test connections are verification-only, even for Paddle
    // simulations (which use the same event shape as live transactions).
    const verificationOnly = !configured.has(provider) && config.testMode;
    if (verificationOnly) entries = [];
    for (const entry of entries) {
      if (entry.type === 'sale') {
        if (typeof entry.token === 'string' && /^[a-f0-9]{48}$/.test(entry.token)) {
          const saved = lookup.get(siteId, provider, digest(siteId, provider, entry.token), Date.now() - HISTORY);
          if (saved) entry.attribution = JSON.parse(saved.attribution);
        }
        ledger.sale(entry, provider);
      } else {
        ledger.adjustment(entry, provider);
      }
    }
    if (provider === 'stripe' && !verificationOnly) linkStripe(db, siteId, event);
    if (provider === 'lemonsqueezy' && !verificationOnly) linkLemonSqueezy(db, siteId, event, entries);
    store.metaSet(lastKey(provider), String(Date.now()));
    return 200;
  });

  function webhook(req, res, provider) {
    const finish = code => {
      if (!res.writableEnded) res.writeHead(code).end();
    };
    const adapter = adapters.get(provider);
    if (!adapter) return finish(404);
    let config;
    try {
      config = resolve(provider);
    } catch {
      return finish(503);
    }
    if (!config) return finish(404);
    const received = Date.now();
    function processBody(raw) {
      if (raw.length > MAX_BYTES) return finish(413);
      if (!adapter.verify(raw, req.headers, config.webhookSecret, received)) return finish(401);
      try {
        const event = JSON.parse(raw.toString('utf8'));
        if (!event || typeof event !== 'object' || Array.isArray(event)) return finish(400);
        const test = testEvent(provider, event);
        if (test !== null && test !== !!config.testMode) return finish(200);
        finish(apply.immediate(provider, adapter.parse(event), config, event));
      } catch (error) {
        // Do not log request data, provider secrets or customer information.
        finish(error instanceof TypeError || error instanceof SyntaxError ? 400 : 500);
      }
    }
    if (Buffer.isBuffer(req.body)) return processBody(req.body);
    if (req.readableEnded || req.body != null || req.readableEncoding) return finish(400);
    const chunks = [];
    let size = 0;
    req.on('data', chunk => {
      size += chunk.length;
      if (size > MAX_BYTES) return finish(413);
      chunks.push(chunk);
    });
    req.on('error', () => finish(400));
    req.on('end', () => {
      if (size <= MAX_BYTES && !res.writableEnded) processBody(Buffer.concat(chunks));
    });
  }

  function status() {
    return dashboard().providers.filter(p => p.source === 'dashboard' || p.source === 'server')
      .map(({ provider, testMode, lastReceived }) => ({ provider, testMode, lastReceived }));
  }
  return { checkout, enabled, references, webhook, status, dashboard, change: change.immediate };
}

module.exports = { createPayments, configure };
