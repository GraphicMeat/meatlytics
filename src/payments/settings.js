'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { createCipheriv, createDecipheriv, randomBytes } = require('node:crypto');

const PREFIX = 'paymentSettings:v1:';
const memoryKeys = new WeakMap();

function unavailable() {
  return Object.assign(new Error('Payment settings unavailable'), { code: 'PAYMENT_SETTINGS_UNAVAILABLE' });
}

// Only set(), holding the SQLite writer lock on an empty settings store, may
// create the key. Keep it separate from the DB, including SQLite backups.
function getKey(db, filename, create) {
  if (db.memory) {
    if (create && !memoryKeys.has(db)) memoryKeys.set(db, randomBytes(32));
    if (!memoryKeys.has(db)) throw unavailable();
    return memoryKeys.get(db);
  }
  const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
  let fd;
  try {
    fd = fs.openSync(filename, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  } catch (error) {
    if (!create || error.code !== 'ENOENT') throw unavailable();
    const key = randomBytes(32);
    fd = fs.openSync(filename, 'wx', 0o600);
    try {
      fs.writeFileSync(fd, key);
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    return key;
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size !== 32 ||
        (process.getuid && (stat.uid !== process.getuid() || (stat.mode & 0o077)))) throw unavailable();
    return fs.readFileSync(fd);
  } finally { fs.closeSync(fd); }
}

// Envelope: 12-byte random nonce (also the public revision), 16-byte tag,
// ciphertext. The full metadata key binds each value to site and provider.
function open(key, name, value) {
  const buf = Buffer.from(value, 'base64');
  if (buf.length <= 28 || buf.toString('base64') !== value) throw unavailable();
  const nonce = buf.subarray(0, 12);
  const decipher = createDecipheriv('aes-256-gcm', key, nonce);
  decipher.setAAD(Buffer.from(name));
  decipher.setAuthTag(buf.subarray(12, 28));
  const data = Buffer.concat([decipher.update(buf.subarray(28)), decipher.final()]);
  return { ...JSON.parse(data.toString('utf8')), revision: nonce.toString('hex') };
}

function createSettings(store, siteId) {
  const { db } = store;
  const filename = db.memory ? null : path.resolve(db.name + '.payments.key');
  const name = provider => PREFIX + JSON.stringify([siteId, provider]);

  function get(provider) {
    const id = name(provider);
    const value = store.metaGet(id);
    if (value === undefined) return null;
    try {
      return open(getKey(db, filename, false), id, value);
    } catch { throw unavailable(); }
  }

  const set = db.transaction((provider, { webhookSecret, testMode }) => {
    const existing = db.prepare('SELECT key,val FROM meta WHERE key GLOB ? LIMIT 1').get(PREFIX + '*');
    const key = getKey(db, filename, !existing);
    // Refuse to mix secrets sealed with different keys after a partial restore.
    if (existing) open(key, existing.key, existing.val);
    const id = name(provider);
    const nonce = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, nonce);
    cipher.setAAD(Buffer.from(id));
    const data = Buffer.concat([cipher.update(JSON.stringify({ webhookSecret, testMode })), cipher.final()]);
    store.metaSet(id, Buffer.concat([nonce, cipher.getAuthTag(), data]).toString('base64'));
    return nonce.toString('hex');
  });

  return {
    get,
    // Choosing the public tracker bundle does not require opening credentials.
    has: provider => store.metaGet(name(provider)) !== undefined,
    set(provider, config) {
      try { return set.immediate(provider, config); } catch { throw unavailable(); }
    },
    remove(provider) {
      db.prepare('DELETE FROM meta WHERE key=?').run(name(provider));
    },
  };
}

module.exports = { createSettings };
