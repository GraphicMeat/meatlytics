'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { Worker } = require('node:worker_threads');
const { openStore } = require('../src/store');
const { createSettings } = require('../src/payments/settings');
const { tmpDbPath, dumpAll } = require('./helpers');

const config = { webhookSecret: 'whsec_private-example', testMode: true };
function fixture(t, filename = tmpDbPath()) {
  const store = openStore(filename);
  t.after(() => { if (store.db.open) store.close(); });
  return { store, filename, keyFile: filename + '.payments.key', settings: createSettings(store, 'shop') };
}

function unavailable(fn) {
  assert.throws(fn, error => {
    assert.equal(error.code, 'PAYMENT_SETTINGS_UNAVAILABLE');
    assert.equal(error.message, 'Payment settings unavailable');
    assert.ok(!error.stack.includes(config.webhookSecret));
    return true;
  });
}

test('payment settings are lazy, private and durable, with a fresh revision on every save', t => {
  const { store, filename, keyFile, settings } = fixture(t);
  assert.equal(settings.get('stripe'), null);
  settings.remove('paddle');
  assert.equal(fs.existsSync(keyFile), false);
  const previous = settings.set('stripe', config);
  const revision = settings.set('stripe', config);
  assert.match(revision, /^[0-9a-f]{24}$/);
  assert.notEqual(previous, revision);
  assert.ok(!dumpAll(store.db).includes(config.webhookSecret));
  assert.equal(fs.statSync(keyFile).size, 32);
  if (process.getuid) assert.equal(fs.statSync(keyFile).mode & 0o777, 0o600);
  store.close();
  assert.ok(!fs.readFileSync(filename).includes(config.webhookSecret));
  assert.deepEqual(fixture(t, filename).settings.get('stripe'), { ...config, revision });
});

test('payment settings share only the same in-memory DB and bind ciphertext to site and provider', t => {
  const { store, settings } = fixture(t, ':memory:');
  const same = createSettings(store, 'shop');
  const other = createSettings(store, 'shop-two');
  const revision = settings.set('paddle', config);
  assert.deepEqual(same.get('paddle'), { ...config, revision });
  assert.equal(other.get('paddle'), null);
  assert.equal(settings.get('stripe'), null);
  const row = store.db.prepare('SELECT key,val FROM meta').get();
  settings.set('stripe', config);
  other.set('paddle', config);
  store.db.prepare('UPDATE meta SET val=? WHERE key<>?').run(row.val, row.key);
  unavailable(() => settings.get('stripe'));
  unavailable(() => other.get('paddle'));
  settings.remove('stripe');
  assert.equal(same.get('stripe'), null);
  assert.deepEqual(same.get('paddle'), { ...config, revision });
  const bytes = Buffer.from(row.val, 'base64');
  bytes[bytes.length - 1] ^= 1;
  store.metaSet(row.key, bytes.toString('base64'));
  unavailable(() => same.get('paddle'));
});

test('a missing or incorrect key fails closed across all sites without generating a replacement', t => {
  const { store, keyFile, settings } = fixture(t);
  const revision = settings.set('stripe', config);
  const backup = fs.readFileSync(keyFile);
  const other = createSettings(store, 'another-site');
  fs.renameSync(keyFile, keyFile + '.backup');
  unavailable(() => settings.get('stripe'));
  unavailable(() => other.set('paddle', config));
  assert.equal(fs.existsSync(keyFile), false);
  fs.writeFileSync(keyFile, Buffer.alloc(32), { mode: 0o600 });
  unavailable(() => settings.get('stripe'));
  unavailable(() => settings.set('stripe', config));
  fs.writeFileSync(keyFile, backup);
  assert.deepEqual(settings.get('stripe'), { ...config, revision });
  if (process.getuid) {
    fs.chmodSync(keyFile, 0o644);
    unavailable(() => settings.get('stripe'));
  }
});

test('concurrent first saves in separate workers use a single key', async t => {
  const { store, filename } = fixture(t);
  const providers = ['stripe', 'paddle', 'lemonsqueezy'];
  await Promise.all(providers.map(provider => new Promise((resolve, reject) => {
    const worker = new Worker(`
      const { workerData: w } = require('node:worker_threads');
      const store = require(w.store).openStore(w.filename);
      require(w.settings).createSettings(store, w.provider).set(w.provider, w.config);
      store.close();
    `, { eval: true, workerData: { provider, filename, config, store: require.resolve('../src/store'),
      settings: require.resolve('../src/payments/settings') } });
    worker.on('error', reject);
    worker.on('exit', code => code ? reject(new Error('Worker exited ' + code)) : resolve());
  })));
  for (const provider of providers) {
    assert.equal(createSettings(store, provider).get(provider).webhookSecret, config.webhookSecret);
  }
});
