'use strict';
const path = require('node:path');
const fs = require('node:fs');
const Database = require('better-sqlite3');

// Full event column set. insertEvents normalizes partial rows against this so
// callers only supply the fields an event actually carries.
const EVENT_COLS = [
  'ts', 'site_id', 'visitor', 'session_id', 'type', 'path', 'name', 'props_json',
  'ref_domain', 'ref_class', 'utm_source', 'utm_medium', 'utm_campaign',
  'x_pct', 'y_pct', 'viewport_w', 'doc_h', 'value_int', 'country',
  'browser', 'os', 'device', 'lang', 'tag',
];

const SCHEMA = `
CREATE TABLE IF NOT EXISTS events(
  id INTEGER PRIMARY KEY,
  ts INTEGER NOT NULL,
  site_id TEXT NOT NULL,
  visitor TEXT NOT NULL,
  session_id TEXT NOT NULL,
  type TEXT NOT NULL,
  path TEXT,
  name TEXT,
  props_json TEXT,
  ref_domain TEXT,
  ref_class TEXT,
  utm_source TEXT,
  utm_medium TEXT,
  utm_campaign TEXT,
  x_pct REAL,
  y_pct REAL,
  viewport_w INTEGER,
  doc_h INTEGER,
  value_int INTEGER,
  country TEXT,
  browser TEXT,
  os TEXT,
  device TEXT,
  lang TEXT,
  tag TEXT
);
CREATE INDEX IF NOT EXISTS idx_events_site_ts ON events(site_id, ts);
CREATE INDEX IF NOT EXISTS idx_events_session ON events(session_id);

-- Only written by the host application after payment confirmation.
CREATE TABLE IF NOT EXISTS sales(
  site_id TEXT NOT NULL, order_hash TEXT NOT NULL, ts INTEGER NOT NULL,
  amount_minor INTEGER NOT NULL CHECK(amount_minor > 0), currency TEXT NOT NULL,
  source TEXT, medium TEXT, campaign TEXT, tag TEXT, session_id TEXT, provider TEXT,
  PRIMARY KEY(site_id, order_hash)
);
CREATE INDEX IF NOT EXISTS idx_sales_site_ts ON sales(site_id, ts);

-- An adjustment may arrive before its payment. Reconcile on read by order and currency.
CREATE TABLE IF NOT EXISTS adjustments(
  site_id TEXT NOT NULL, order_hash TEXT NOT NULL, adjustment_hash TEXT NOT NULL,
  currency TEXT NOT NULL, ts INTEGER NOT NULL, kind TEXT NOT NULL, amount_minor INTEGER NOT NULL,
  PRIMARY KEY(site_id, order_hash, adjustment_hash)
);
CREATE TABLE IF NOT EXISTS checkout_context(
  site_id TEXT NOT NULL, provider TEXT NOT NULL, token_hash TEXT NOT NULL,
  ts INTEGER NOT NULL, attribution TEXT NOT NULL,
  PRIMARY KEY(site_id, provider, token_hash)
);
-- PaymentIntent -> invoice -> subscription -> checkout token. Stripe
-- delivers these links in separate snapshot events, in arbitrary order.
CREATE TABLE IF NOT EXISTS stripe_links(
  site_id TEXT NOT NULL, child_hash TEXT NOT NULL, parent_hash TEXT NOT NULL,
  ts INTEGER NOT NULL, PRIMARY KEY(site_id, child_hash)
);
CREATE INDEX IF NOT EXISTS idx_stripe_parent ON stripe_links(site_id, parent_hash);
-- Subscription invoice -> subscription -> checkout token. The incoming
-- subscription and invoice IDs share a numeric namespace, so hash typed IDs.
CREATE TABLE IF NOT EXISTS lemonsqueezy_links(
  site_id TEXT NOT NULL, child_hash TEXT NOT NULL, parent_hash TEXT NOT NULL,
  ts INTEGER NOT NULL, PRIMARY KEY(site_id, child_hash)
);
CREATE INDEX IF NOT EXISTS idx_lemonsqueezy_parent ON lemonsqueezy_links(site_id, parent_hash);
CREATE TABLE IF NOT EXISTS returning_sessions(
  site_id TEXT NOT NULL, session_id TEXT NOT NULL, person TEXT NOT NULL, ts INTEGER NOT NULL,
  PRIMARY KEY(site_id, session_id)
);
CREATE INDEX IF NOT EXISTS idx_returning_person ON returning_sessions(site_id, person, ts);

CREATE TABLE IF NOT EXISTS daily_stats(
  date TEXT, site_id TEXT, path TEXT,
  visitors INTEGER, pageviews INTEGER, total_duration INTEGER, bounces INTEGER,
  PRIMARY KEY(date, site_id, path)
);
CREATE TABLE IF NOT EXISTS daily_sources(
  date TEXT, site_id TEXT,
  ref_class TEXT, ref_domain TEXT, utm_source TEXT, utm_campaign TEXT,
  visitors INTEGER,
  PRIMARY KEY(date, site_id, ref_class, ref_domain, utm_source, utm_campaign)
);
CREATE TABLE IF NOT EXISTS daily_events(
  date TEXT, site_id TEXT, name TEXT,
  count INTEGER, uniques INTEGER,
  PRIMARY KEY(date, site_id, name)
);
CREATE TABLE IF NOT EXISTS daily_downloads(
  date TEXT, site_id TEXT, path TEXT,
  converted INTEGER, base INTEGER,
  PRIMARY KEY(date, site_id, path)
);
CREATE TABLE IF NOT EXISTS daily_countries(
  date TEXT, site_id TEXT, country TEXT,
  visitors INTEGER,
  PRIMARY KEY(date, site_id, country)
);
CREATE TABLE IF NOT EXISTS daily_platforms(
  date TEXT, site_id TEXT, browser TEXT, os TEXT, device TEXT, lang TEXT,
  visitors INTEGER,
  PRIMARY KEY(date, site_id, browser, os, device, lang)
);
CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, val TEXT);
-- GitHub release counters (github.js record): last cumulative counts per tag, and daily deltas.
CREATE TABLE IF NOT EXISTS gh_seen(repo TEXT, tag TEXT, installs INTEGER, checks INTEGER, PRIMARY KEY(repo, tag));
CREATE TABLE IF NOT EXISTS gh_daily(repo TEXT, date TEXT, tag TEXT, installs INTEGER, checks INTEGER, PRIMARY KEY(repo, date, tag));
CREATE TABLE IF NOT EXISTS sessions(visitor TEXT PRIMARY KEY, session_id TEXT, last_ts INTEGER);
CREATE TABLE IF NOT EXISTS passkeys(
  cred_id TEXT PRIMARY KEY,
  public_key TEXT NOT NULL,
  counter INTEGER NOT NULL DEFAULT 0,
  name TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS invites(
  code TEXT PRIMARY KEY,
  name TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at INTEGER
);
`;

// SQLite: convert stored ms epoch -> UTC 'YYYY-MM-DD'
const DATE_EXPR = "date(ts/1000,'unixepoch')";

class Store {
  constructor(dbPath) {
    // The DB holds visitor data, the api key and the dashboard HMAC secret
    // (anyone who reads it can mint session tokens), so it must be owner-only.
    // Default 0644 leaks it to every other local account on a shared box.
    // Touch + chmod BEFORE opening: SQLite copies the main file's mode onto
    // the -wal/-shm sidecars it creates. Existing files get fixed on next boot.
    if (dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true, mode: 0o700 });
      fs.closeSync(fs.openSync(dbPath, 'a', 0o600));
      fs.chmodSync(dbPath, 0o600);
    }
    this.db = new Database(dbPath);
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('synchronous = NORMAL');
    for (const sfx of dbPath === ':memory:' ? [] : ['-wal', '-shm']) {
      try {
        fs.chmodSync(dbPath + sfx, 0o600);
      } catch {
        /* not created yet — inherits 0600 from the main file */
      }
    }
    this.db.exec(SCHEMA);

    // migration: pre-existing DBs created before these columns existed need them added
    // (CREATE TABLE IF NOT EXISTS above is a no-op once the table already exists).
    const have = new Set(this.db.prepare("PRAGMA table_info(events)").all().map((c) => c.name));
    for (const col of ['country', 'browser', 'os', 'device', 'lang', 'tag']) {
      if (!have.has(col)) this.db.exec(`ALTER TABLE events ADD COLUMN ${col} TEXT`);
    }
    // After the migration, not in SCHEMA: on an old DB the tag column only exists from here.
    this.db.exec('CREATE INDEX IF NOT EXISTS idx_events_site_tag_ts ON events(site_id, tag, ts)');

    const saleCols = this.db.prepare('PRAGMA table_info(sales)').all().map(c => c.name);
    for (const col of ['session_id', 'provider']) {
      if (!saleCols.includes(col)) this.db.exec(`ALTER TABLE sales ADD COLUMN ${col} TEXT`);
    }
    this.db.exec('CREATE INDEX IF NOT EXISTS idx_sales_session ON sales(site_id, session_id, currency)');
    this._insert = this.db.prepare(
      `INSERT INTO events (${EVENT_COLS.join(',')}) VALUES (${EVENT_COLS.map((c) => '@' + c).join(',')})`
    );
    this._insertMany = this.db.transaction((rows) => {
      for (const r of rows) this._insert.run(normalize(r));
    });
  }

  insertEvents(rows) {
    if (!rows || !rows.length) return;
    this._insertMany(rows);
  }

  rollupDay(date) {
    const db = this.db;
    db.transaction(() => {
      db.prepare('DELETE FROM daily_stats WHERE date=?').run(date);
      db.prepare('DELETE FROM daily_sources WHERE date=?').run(date);
      db.prepare('DELETE FROM daily_events WHERE date=?').run(date);
      db.prepare('DELETE FROM daily_countries WHERE date=?').run(date);
      db.prepare('DELETE FROM daily_downloads WHERE date=?').run(date);
      db.prepare('DELETE FROM daily_platforms WHERE date=?').run(date);

      db.prepare(
        `INSERT INTO daily_stats(date, site_id, path, visitors, pageviews, total_duration, bounces)
         SELECT ?, site_id, path, COUNT(DISTINCT visitor), COUNT(*), 0, 0
         FROM events WHERE type='pageview' AND ${DATE_EXPR}=?
         GROUP BY site_id, path`
      ).run(date, date);

      // total_duration: sum duration events per path
      db.prepare(
        `UPDATE daily_stats SET total_duration = COALESCE((
           SELECT SUM(value_int) FROM events e
           WHERE e.type='duration' AND date(e.ts/1000,'unixepoch')=?
             AND e.site_id=daily_stats.site_id AND e.path=daily_stats.path
         ), 0)
         WHERE date=?`
      ).run(date, date);

      // bounces: sessions with exactly one pageview that day, attributed to that path
      const bounceRows = db
        .prepare(
          `SELECT site_id, path, COUNT(*) AS bounces FROM (
             SELECT session_id, site_id, MIN(path) AS path
             FROM events WHERE type='pageview' AND ${DATE_EXPR}=?
             GROUP BY session_id HAVING COUNT(*)=1
           ) GROUP BY site_id, path`
        )
        .all(date);
      const upd = db.prepare(
        'UPDATE daily_stats SET bounces=? WHERE date=? AND site_id=? AND path=?'
      );
      for (const b of bounceRows) upd.run(b.bounces, date, b.site_id, b.path);

      db.prepare(
        `INSERT INTO daily_sources(date, site_id, ref_class, ref_domain, utm_source, utm_campaign, visitors)
         SELECT ?, site_id,
           COALESCE(ref_class,''), COALESCE(ref_domain,''),
           COALESCE(utm_source,''), COALESCE(utm_campaign,''),
           COUNT(DISTINCT visitor)
         FROM events WHERE type='pageview' AND ${DATE_EXPR}=?
         GROUP BY site_id, COALESCE(ref_class,''), COALESCE(ref_domain,''),
                  COALESCE(utm_source,''), COALESCE(utm_campaign,'')`
      ).run(date, date);

      db.prepare(
        `INSERT INTO daily_events(date, site_id, name, count, uniques)
         SELECT ?, site_id, name, COUNT(*), COUNT(DISTINCT visitor)
         FROM events WHERE type='custom' AND name IS NOT NULL AND ${DATE_EXPR}=?
         GROUP BY site_id, name`
      ).run(date, date);

      db.prepare(
        `INSERT INTO daily_countries(date, site_id, country, visitors)
         SELECT ?, site_id, COALESCE(country,''), COUNT(DISTINCT visitor)
         FROM events WHERE type='pageview' AND ${DATE_EXPR}=?
         GROUP BY site_id, COALESCE(country,'')`
      ).run(date, date);

      // Download conversions per page: distinct visitors who asked for a file vs
      // distinct visitors who saw the page. Raw events die at prune(90); this is
      // what survives for long-range redesign comparison.
      db.prepare(
        `INSERT INTO daily_downloads(date, site_id, path, converted, base)
         SELECT ?, site_id, COALESCE(path,''),
           COUNT(DISTINCT CASE WHEN type='download' THEN visitor END),
           COUNT(DISTINCT CASE WHEN type='pageview' THEN visitor END)
         FROM events
         WHERE type IN ('pageview','download') AND ${DATE_EXPR}=?
         GROUP BY site_id, COALESCE(path,'')`
      ).run(date, date);

      db.prepare(
        `INSERT INTO daily_platforms(date, site_id, browser, os, device, lang, visitors)
         SELECT ?, site_id,
           COALESCE(browser,''), COALESCE(os,''), COALESCE(device,''), COALESCE(lang,''),
           COUNT(DISTINCT visitor)
         FROM events WHERE type='pageview' AND ${DATE_EXPR}=?
         GROUP BY site_id, COALESCE(browser,''), COALESCE(os,''),
                  COALESCE(device,''), COALESCE(lang,'')`
      ).run(date, date);
    })();
  }

  prune(retentionDays = 90) {
    const cutoff = Date.now() - retentionDays * 86400000;
    this.db.prepare('DELETE FROM events WHERE ts < ?').run(cutoff);
    for (const table of ['sales', 'adjustments', 'checkout_context', 'stripe_links', 'lemonsqueezy_links', 'returning_sessions']) {
      this.db.prepare(`DELETE FROM ${table} WHERE ts < ?`).run(cutoff);
    }
    this.db.prepare('DELETE FROM sessions WHERE last_ts < ?').run(cutoff);
  }

  metaGet(key) {
    const row = this.db.prepare('SELECT val FROM meta WHERE key=?').get(key);
    return row ? row.val : undefined;
  }

  metaSet(key, val) {
    this.db
      .prepare('INSERT INTO meta(key,val) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET val=excluded.val')
      .run(key, String(val));
  }

  passkeyAdd({ credId, publicKey, counter, name }) {
    this.db
      .prepare(
        'INSERT INTO passkeys(cred_id, public_key, counter, name, created_at) VALUES (?,?,?,?,?)'
      )
      .run(credId, JSON.stringify(publicKey), counter || 0, name || '', Date.now());
  }

  passkeyGet(credId) {
    const row = this.db.prepare('SELECT * FROM passkeys WHERE cred_id=?').get(credId);
    if (!row) return undefined;
    return {
      credId: row.cred_id,
      publicKey: JSON.parse(row.public_key),
      counter: row.counter,
      name: row.name,
      createdAt: row.created_at,
    };
  }

  passkeyList() {
    return this.db
      .prepare('SELECT cred_id, name, created_at FROM passkeys ORDER BY created_at ASC')
      .all()
      .map((r) => ({ credId: r.cred_id, name: r.name, createdAt: r.created_at }));
  }

  passkeyCount() {
    return this.db.prepare('SELECT COUNT(*) AS n FROM passkeys').get().n;
  }

  passkeyDelete(credId) {
    this.db.prepare('DELETE FROM passkeys WHERE cred_id=?').run(credId);
  }

  passkeyRename(credId, name) {
    this.db.prepare('UPDATE passkeys SET name=? WHERE cred_id=?').run(name || '', credId);
  }

  passkeyUpdateCounter(credId, counter) {
    this.db.prepare('UPDATE passkeys SET counter=? WHERE cred_id=?').run(counter, credId);
  }

  inviteAdd({ code, name, expiresAt }) {
    // ponytail: sweep unused invites 7 days past expiry here; used ones kept as a join record
    this.db.prepare('DELETE FROM invites WHERE used_at IS NULL AND expires_at < ?').run(Date.now() - 7 * 86400000);
    this.db
      .prepare('INSERT INTO invites(code, name, created_at, expires_at) VALUES (?,?,?,?)')
      .run(code, name || '', Date.now(), expiresAt);
  }

  inviteGet(code) {
    const row = this.db.prepare('SELECT * FROM invites WHERE code=?').get(code);
    if (!row) return null;
    return { code: row.code, name: row.name, createdAt: row.created_at, expiresAt: row.expires_at, usedAt: row.used_at };
  }

  inviteMarkUsed(code) {
    this.db.prepare('UPDATE invites SET used_at=? WHERE code=? AND used_at IS NULL').run(Date.now(), code);
  }

  inviteList() {
    return this.db
      .prepare('SELECT name, created_at, expires_at, used_at FROM invites ORDER BY created_at DESC')
      .all()
      .map((r) => ({ name: r.name, createdAt: r.created_at, expiresAt: r.expires_at, usedAt: r.used_at }));
  }

  close() {
    this.db.close();
  }
}

function normalize(row) {
  const out = {};
  for (const c of EVENT_COLS) out[c] = row[c] === undefined ? null : row[c];
  return out;
}

function openStore(dbPath) {
  return new Store(dbPath);
}

module.exports = { openStore, Store, EVENT_COLS };
