'use strict';
const path = require('node:path');
const fs = require('node:fs');
const crypto = require('node:crypto');
const { openStore } = require('./store');
const { createCollector } = require('./collect');
const { createAuth } = require('./auth');
const webauthn = require('./webauthn');
const api = require('./api');
const { normalizeExcludes, purchasePaths, goalEvents } = require('./queries');
const { createLedger } = require('./revenue');
const { createPayments, configure } = require('./payments');
const { createReports } = require('./reports');
const { createGithub } = require('./github');

const PLACEHOLDER_JS = '/* meatlytics: tracker not built yet (run `npm run build`) */\n';
const DASH_MISSING = '<!doctype html><p>meatlytics: dashboard not built yet (run <code>npm run build</code>)</p>';
const NIGHTLY_MS = 60 * 60 * 1000; // hourly tick; catch-up is idempotent

function sendJson(res, obj, code = 200) {
  res.statusCode = code;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(JSON.stringify(obj));
}

function unauthorized(res) {
  sendJson(res, { error: 'unauthorized' }, 401);
}

// rpId = Host header minus port.
function rpIdOf(req) {
  return (req.headers.host || '').split(':')[0];
}

// Expected origin: same https-detection as the session cookie's Secure flag.
function originOf(req) {
  const https =
    req.headers['x-forwarded-proto'] === 'https' || !!(req.socket && req.socket.encrypted);
  return (https ? 'https://' : 'http://') + (req.headers.host || '');
}

function getUserId(store) {
  let uid = store.metaGet('ownerUserId');
  if (!uid) {
    uid = crypto.randomBytes(16).toString('base64url');
    store.metaSet('ownerUserId', uid);
  }
  return uid;
}

// Registration is allowed with a valid session (adding another passkey) or a
// valid one-time setup code (bootstrapping the first passkey).
function regGate(auth, req, body) {
  if (auth.isSession(req)) return { ok: true, viaSetupCode: false };
  if (body && typeof body.setupCode === 'string' && auth.checkSetupCode(body.setupCode)) {
    return { ok: true, viaSetupCode: true };
  }
  return { ok: false, viaSetupCode: false };
}

// Reject + record the failure against the shared throttle, replying 429 once
// the IP is throttled and 401 otherwise.
function regGateFail(auth, req, res) {
  const ip = auth.ipOf(req);
  auth.recordFail(ip);
  sendJson(res, { ok: false }, auth.throttled(ip) ? 429 : 401);
}

function dateStr(ms) {
  return new Date(ms).toISOString().slice(0, 10);
}

function addDays(d, n) {
  return dateStr(Date.parse(d + 'T00:00:00Z') + n * 86400000);
}

// Roll up every complete day since the last recorded rollup, then prune.
// Idempotent: safe to run on every boot and on a coarse timer.
function runCatchup(store) {
  const yesterday = dateStr(Date.now() - 86400000);
  let last = store.metaGet('lastRollupDate');
  if (!last) {
    const row = store.db.prepare("SELECT MIN(date(ts/1000,'unixepoch')) d FROM events").get();
    if (!row || !row.d) {
      store.metaSet('lastRollupDate', yesterday);
      return;
    }
    last = addDays(row.d, -1);
  }
  let cur = addDays(last, 1);
  while (cur <= yesterday) {
    store.rollupDay(cur);
    cur = addDays(cur, 1);
  }
  if (yesterday > last) store.metaSet('lastRollupDate', yesterday);
  store.prune(90);
}

module.exports = function analytics(opts) {
  if (!opts || !opts.siteId || !opts.dbPath) {
    throw new Error('meatlytics: opts.siteId and opts.dbPath are required');
  }
  if (opts.basePath && !/^\/[A-Za-z0-9/._~-]*$/.test(opts.basePath)) {
    throw new Error('meatlytics: opts.basePath must start with "/" and contain only URL path characters');
  }
  if (opts.previewPath && !/^\/[A-Za-z0-9/._~-]*$/.test(opts.previewPath)) {
    throw new Error('meatlytics: opts.previewPath must start with "/" and contain only URL path characters');
  }
  const providers = configure(opts.payments);
  if (opts.clientIP !== undefined && typeof opts.clientIP !== 'function')
    throw new TypeError('clientIP must be a function');
  if (opts.attributionModel !== undefined && !['first', 'lastNonDirect'].includes(opts.attributionModel))
    throw new TypeError('attributionModel must be first or lastNonDirect');
  if (opts.returningVisitor !== undefined && typeof opts.returningVisitor !== 'function')
    throw new TypeError('returningVisitor must be a function');
  const github = createGithub(opts); // throws on a bad opts.github before the DB is touched
  const store = openStore(opts.dbPath);
  const auth = createAuth(store, opts);
  const collector = createCollector(store, opts, auth.isOwner);
  const ledger = createLedger(store.db, opts.siteId);
  const payments = createPayments(store, opts.siteId, providers, collector.captureAttribution, ledger);
  const reports = createReports(store, opts);
  const distGm = path.join(__dirname, '..', 'dist', 'gm.js');
  const distPayments = path.join(__dirname, '..', 'dist', 'gm-payments.js');
  const distDash = path.join(__dirname, '..', 'dist', 'dashboard.html');
  const srcDash = path.join(__dirname, 'dashboard', 'index.html');
  const overlayJs = path.join(__dirname, 'tracker', 'gm-overlay.js');

  function readBody(req, cb) {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > 16 * 1024) req.destroy();
      else chunks.push(c);
    });
    req.on('end', () => {
      try {
        cb(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        cb(null);
      }
    });
    req.on('error', () => cb(null));
  }

  function serveFile(res, file, type, fallback) {
    let body = fallback;
    try {
      if (fs.existsSync(file)) body = fs.readFileSync(file);
    } catch {
      /* fallback */
    }
    res.setHeader('Content-Type', type);
    res.statusCode = 200;
    res.end(body);
  }

  try {
    runCatchup(store);
  } catch (e) {
    console.error('[meatlytics] rollup catch-up failed:', e.message);
  }
  const nightly = setInterval(() => {
    try {
      runCatchup(store);
    } catch (e) {
      console.error('[meatlytics] nightly rollup failed:', e.message);
    }
  }, NIGHTLY_MS);
  nightly.unref && nightly.unref();
  // GitHub download history: hourly snapshots (the releases cache TTL) plus one
  // shortly after boot, so the daily series fills without the dashboard open.
  const ghTimers = [];
  if (github.apps.length) {
    const poll = () => github.poll(store.db).catch((e) => console.error('[meatlytics] github poll failed:', e.message));
    // A minute past the cache TTL: on the TTL itself every other tick would hit the cache.
    ghTimers.push(setTimeout(poll, 5000), setInterval(poll, NIGHTLY_MS + 60 * 1000));
    for (const t of ghTimers) t.unref && t.unref();
  }

  // Purchase pages setting: the owner's list plus the paths it currently counts.
  const purchaseBody = (paths) => ({ paths, detected: purchasePaths(store.db, { siteId: opts.siteId, list: paths }) });
  // Funnels > Goals: custom event names exactly as collected (untrimmed, up to 255), deduped, max 8.
  const normalizeGoals = (list) =>
    list.filter((v, i, a) => typeof v === 'string' && v.trim() && v.length <= 255 && a.indexOf(v) === i).slice(0, 8);

  function mw(req, res, next) {
    const p = (req.url || '').split('?')[0];
    const m = req.method;

    if (m === 'POST' && p.startsWith('/gm/webhooks/')) {
      return payments.webhook(req, res, p.slice('/gm/webhooks/'.length));
    }
    if (m === 'POST' && p === '/gm/e') {
      const checkout = req.headers['x-gm-checkout'] === '1' &&
        req.headers.origin === originOf(req) &&
        (!req.headers['sec-fetch-site'] || req.headers['sec-fetch-site'] === 'same-origin');
      if (checkout) res.setHeader('Cache-Control', 'no-store');
      return collector.middleware(req, res, checkout ? payments.references : undefined);
    }

    if (m === 'GET' && p === '/gm.js') {
      // The URL stays the same when the owner connects or disconnects.
      const file = payments.enabled() && fs.existsSync(distPayments) ? distPayments : distGm;
      // Some CDNs add a multi-hour browser TTL to public JS even with
      // no-cache. Revalidate the browser copy against the current variant.
      res.setHeader('Cache-Control', 'private, no-cache, must-revalidate');
      res.setHeader('CDN-Cache-Control', 'no-store');
      const stat = fs.statSync(file, { throwIfNoEntry: false });
      if (stat) {
        const tag = 'W/"' + path.basename(file) + '-' + stat.size + '-' + stat.mtimeMs + '"';
        res.setHeader('ETag', tag);
        if (req.headers['if-none-match'] === tag) return res.writeHead(304).end();
      }
      return serveFile(res, file, 'application/javascript; charset=utf-8', PLACEHOLDER_JS);
    }

    if (m === 'GET' && p === '/gm-overlay.js') {
      return serveFile(res, overlayJs, 'application/javascript; charset=utf-8', '');
    }

    if (m === 'GET' && (p === '/gm/world.svg' || p === '/gm/payment-logos.svg')) {
      const svg = path.join(__dirname, 'dashboard', path.basename(p));
      if (!fs.existsSync(svg)) {
        res.statusCode = 404;
        return res.end();
      }
      res.setHeader('Content-Type', 'image/svg+xml');
      res.setHeader('Cache-Control', 'public, max-age=86400');
      res.statusCode = 200;
      return res.end(fs.readFileSync(svg));
    }

    if (m === 'GET' && p === '/_analytics/login') {
      return auth.loginByKey(req, res, new URL(req.url, 'http://localhost'));
    }

    if (m === 'POST' && p === '/_analytics/webauthn/auth-options') {
      const ip = auth.ipOf(req);
      if (auth.throttled(ip)) return sendJson(res, { ok: false }, 429);
      if (store.passkeyCount() === 0) return sendJson(res, { error: 'no-passkeys' }, 409);
      const { id, challenge } = auth.newChallenge();
      const allowCredentials = store.passkeyList().map((pk) => ({ id: pk.credId }));
      return sendJson(res, { challengeId: id, challenge, rpId: rpIdOf(req), allowCredentials });
    }

    if (m === 'POST' && p === '/_analytics/webauthn/authenticate') {
      return readBody(req, (body) => {
        const ip = auth.ipOf(req);
        if (auth.throttled(ip)) {
          auth.recordFail(ip);
          return sendJson(res, { ok: false }, 429);
        }
        const fail = () => {
          auth.recordFail(ip);
          sendJson(res, { ok: false }, auth.throttled(ip) ? 429 : 401);
        };
        if (!body || typeof body.challengeId !== 'string' || typeof body.credId !== 'string') {
          return fail();
        }
        const challenge = auth.takeChallenge(body.challengeId);
        if (!challenge) return fail();
        const pk = store.passkeyGet(body.credId);
        if (!pk) return fail();
        let result;
        try {
          result = webauthn.verifyAssertion({
            authenticatorDataB64u: body.authenticatorData,
            clientDataJSONB64u: body.clientDataJSON,
            signatureB64u: body.signature,
            publicKeyJwk: pk.publicKey,
            expectedChallenge: challenge,
            expectedOrigin: originOf(req),
            expectedRpId: rpIdOf(req),
            storedCounter: pk.counter,
          });
        } catch {
          return fail();
        }
        store.passkeyUpdateCounter(pk.credId, result.counter);
        auth.clearFail(ip);
        const tok = auth.setSessionCookie(req, res);
        sendJson(res, { ok: true, token: tok });
      });
    }

    if (m === 'POST' && p === '/_analytics/webauthn/reg-options') {
      return readBody(req, (body) => {
        const gate = regGate(auth, req, body);
        if (!gate.ok) return regGateFail(auth, req, res);
        const { id, challenge } = auth.newChallenge();
        const excludeCredentials = store.passkeyList().map((pk) => ({ id: pk.credId }));
        sendJson(res, {
          challengeId: id,
          challenge,
          rpId: rpIdOf(req),
          userId: getUserId(store),
          excludeCredentials,
        });
      });
    }

    if (m === 'POST' && p === '/_analytics/webauthn/register') {
      return readBody(req, (body) => {
        const gate = regGate(auth, req, body);
        if (!gate.ok) return regGateFail(auth, req, res);
        if (!body || typeof body.challengeId !== 'string') return sendJson(res, { error: 'bad-request' }, 400);
        const challenge = auth.takeChallenge(body.challengeId);
        if (!challenge) return sendJson(res, { error: 'bad-challenge' }, 400);
        let result;
        try {
          result = webauthn.verifyRegistration({
            attestationObjectB64u: body.attestationObject,
            clientDataJSONB64u: body.clientDataJSON,
            expectedChallenge: challenge,
            expectedOrigin: originOf(req),
            expectedRpId: rpIdOf(req),
          });
        } catch {
          return sendJson(res, { error: 'verify-failed' }, 400);
        }
        store.passkeyAdd({
          credId: result.credId,
          publicKey: result.publicKeyJwk,
          counter: result.counter,
          name: (body.name || '').toString().slice(0, 64),
        });
        if (gate.viaSetupCode) {
          auth.clearSetupCode(body.setupCode);
          const tok = auth.setSessionCookie(req, res);
          return sendJson(res, { ok: true, token: tok });
        }
        sendJson(res, { ok: true });
      });
    }

    if (m === 'POST' && p === '/_analytics/api/passkeys/invite') {
      if (!auth.isSession(req)) return unauthorized(res);
      return readBody(req, (body) => {
        const name = ((body && body.name) || '').toString().slice(0, 64);
        sendJson(res, { code: auth.newInvite(name) });
      });
    }

    if (m === 'GET' && p === '/_analytics/api/passkeys/invites') {
      if (!auth.isSession(req)) return unauthorized(res);
      return sendJson(res, { invites: store.inviteList() });
    }

    if (m === 'GET' && p === '/_analytics/api/passkeys') {
      if (!auth.isSession(req)) return unauthorized(res);
      return sendJson(res, { passkeys: store.passkeyList() });
    }

    if (m === 'POST' && p === '/_analytics/api/passkeys/rename') {
      if (!auth.isSession(req)) return unauthorized(res);
      return readBody(req, (body) => {
        if (!body || typeof body.credId !== 'string') return sendJson(res, { error: 'bad-request' }, 400);
        store.passkeyRename(body.credId, (body.name || '').toString().slice(0, 64));
        sendJson(res, { ok: true });
      });
    }

    if (m === 'POST' && p === '/_analytics/api/passkeys/delete') {
      if (!auth.isSession(req)) return unauthorized(res);
      return readBody(req, (body) => {
        if (!body || typeof body.credId !== 'string') return sendJson(res, { error: 'bad-request' }, 400);
        if (store.passkeyCount() <= 1) return sendJson(res, { error: 'last-passkey' }, 400);
        store.passkeyDelete(body.credId);
        sendJson(res, { ok: true });
      });
    }

    if (p === '/_analytics/api/payments') {
      res.setHeader('Cache-Control', 'no-store');
      if (!auth.isSession(req)) return unauthorized(res);
      if (m === 'GET') return sendJson(res, payments.dashboard());
      if (m !== 'POST') return sendJson(res, { error: 'method' }, 405);
      const origin = req.headers.origin;
      const site = req.headers['sec-fetch-site'];
      if ((origin && origin !== originOf(req)) || (site && site !== 'same-origin'))
        return sendJson(res, { error: 'origin' }, 403);
      if (!/^application\/json(?:;|$)/i.test(req.headers['content-type'] || ''))
        return sendJson(res, { error: 'json-required' }, 415);
      return readBody(req, body => {
        try {
          const status = payments.change(body);
          if (status !== 200) return sendJson(res, { error: status === 409 ? 'conflict' : 'invalid' }, status);
          return sendJson(res, payments.dashboard());
        } catch {
          return sendJson(res, { error: 'storage-unavailable' }, 503);
        }
      });
    }

    if (m === 'GET' && p === '/_analytics/api/key') {
      if (!auth.isSession(req)) return unauthorized(res);
      return sendJson(res, { apiKey: auth.apiKey, overridden: auth.apiKeyOverridden });
    }

    if (m === 'POST' && p === '/_analytics/api/key/rotate') {
      if (!auth.isSession(req)) return unauthorized(res);
      const newKey = auth.rotateApiKey();
      if (newKey === null) return sendJson(res, { error: 'overridden' }, 400);
      return sendJson(res, { apiKey: newKey });
    }

    if (m === 'GET' && p === '/_analytics/api/excludes') {
      if (!auth.isSession(req)) return unauthorized(res);
      return sendJson(res, { paths: api.excludePaths(store) });
    }

    if (m === 'POST' && p === '/_analytics/api/excludes') {
      if (!auth.isSession(req)) return unauthorized(res);
      return readBody(req, (body) => {
        if (!body || !Array.isArray(body.paths)) return sendJson(res, { error: 'bad-request' }, 400);
        const paths = normalizeExcludes(body.paths);
        store.metaSet('excludePaths', JSON.stringify(paths));
        sendJson(res, { paths });
      });
    }

    if (m === 'GET' && p === '/_analytics/api/purchases') {
      if (!auth.isSession(req)) return unauthorized(res);
      return sendJson(res, purchaseBody(api.metaList(store, 'purchasePaths')));
    }

    if (m === 'POST' && p === '/_analytics/api/purchases') {
      if (!auth.isSession(req)) return unauthorized(res);
      return readBody(req, (body) => {
        if (!body || !Array.isArray(body.paths)) return sendJson(res, { error: 'bad-request' }, 400);
        const paths = normalizeExcludes(body.paths).filter(Boolean); // '/' would match every page
        store.metaSet('purchasePaths', JSON.stringify(paths));
        sendJson(res, purchaseBody(paths));
      });
    }

    if (m === 'GET' && p === '/_analytics/api/goals') {
      if (!auth.isSession(req)) return unauthorized(res);
      const sp = new URL(req.url, 'http://localhost').searchParams;
      const goals = api.metaList(store, 'funnelGoals');
      const events = goalEvents(store.db, { siteId: opts.siteId, from: sp.get('from') || undefined, to: sp.get('to') || undefined });
      for (const name of goals) if (!events.some((e) => e.name === name)) events.push({ name, sessions: 0 });
      return sendJson(res, { goals, events });
    }

    if (m === 'POST' && p === '/_analytics/api/goals') {
      if (!auth.isSession(req)) return unauthorized(res);
      return readBody(req, (body) => {
        if (!body || !Array.isArray(body.goals)) return sendJson(res, { error: 'bad-request' }, 400);
        const goals = normalizeGoals(body.goals);
        store.metaSet('funnelGoals', JSON.stringify(goals));
        sendJson(res, { goals });
      });
    }

    // Dashboard shell (public). If the owner already has a valid session cookie,
    // inject a fresh in-memory bearer so reloads don't force re-login.
    if (m === 'GET' && p === '/_analytics') {
      let html;
      try {
        html = fs.readFileSync(fs.existsSync(distDash) ? distDash : srcDash, 'utf8');
      } catch {
        html = DASH_MISSING;
      }
      const tok = auth.isSession(req) ? JSON.stringify(auth.makeSession()) : 'null';
      if (tok !== 'null') auth.setOwnerCookie(req, res);
      html = html.replace('%TOKEN%', tok);
      html = html.replace('%PEERS%', JSON.stringify((opts.peers || []).map((p) => p.name)));
      html = html.replace('%BASE%', () => opts.basePath || '');
      html = html.replace('%PREVIEW%', () => opts.previewPath || '');
      // Settings (passkeys/invites/API key) hits absolute /_analytics/webauthn|api
      // paths with cookie-auth that don't exist under a sub-path mount — mounted
      // deployments authenticate externally via the ticket, so hide the entry point.
      html = html.replace('%GEARCLASS%', () => (opts.basePath ? 'hidden' : ''));
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.setHeader('Cache-Control', 'no-store');
      res.statusCode = 200;
      return res.end(html);
    }

    if (p.startsWith('/gm/api/')) {
      const url = new URL(req.url, 'http://localhost');
      if (!auth.apiAllowed(req, url)) {
        res.statusCode = 401;
        res.setHeader('Content-Type', 'application/json');
        return res.end('{"error":"unauthorized"}');
      }
      return api.handle(req, res, url, { store, siteId: opts.siteId, auth, peers: opts.peers, github, payments });
    }

    if (next) return next();
    res.statusCode = 404;
    res.end();
  }

  mw.store = store;
  mw.collector = collector;
  // Server-side conversion hook: analytics.track(req, { name: 'meatpad' })
  mw.track = (req, ev) => collector.track(req, ev);
  mw.captureAttribution = collector.captureAttribution;
  mw.recordSale = sale => ledger.sale(sale);
  mw.recordRefund = refund => ledger.adjustment({ ...refund, type: 'refund' });
  mw.checkout = payments.checkout;
  mw.reports = reports;
  mw.auth = auth;
  mw.github = github;
  mw.stop = () => {
    reports.stop();
    collector.stop();
    clearInterval(nightly);
    for (const t of ghTimers) clearTimeout(t);
  };
  return mw;
};

module.exports.runCatchup = runCatchup;
