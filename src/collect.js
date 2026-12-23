'use strict';
const { getSalt, visitorHash, resolveSession, SESSION_GAP_MS } = require('./identity');

const { createHmac, randomBytes } = require('node:crypto');

const MAX_EVENTS = 50;
const MAX_BODY = 32 * 1024;
const FLUSH_MS = 2000;

const BOT_RE =
  /bot|crawl|spider|slurp|headless|crawler|bing|google|yahoo|duckduck|baidu|yandex|facebookexternalhit|preview|monitor|scanner|curl|wget|python-requests|node-fetch|axios|okhttp|phantom|puppeteer|playwright|lighthouse|pingdom|uptime/i;

const TYPES = new Set([
  'pageview', 'click', 'outbound', 'download', 'submit', 'scroll', 'duration', 'custom', 'mouse',
]);

const SEARCH = /(^|\.)(google|bing|duckduckgo|yahoo|baidu|yandex|ecosia|ask|aol)\./i;
const SOCIAL =
  /(^|\.)(facebook|instagram|twitter|x\.com$|t\.co$|linkedin|reddit|youtube|pinterest|tiktok|mastodon|threads|news\.ycombinator)\b/i;

function classifyRef(refUrl) {
  let domain = null;
  try {
    domain = new URL(refUrl).hostname.replace(/^www\./, '');
  } catch {
    return { domain: null, cls: 'direct' };
  }
  if (!domain) return { domain: null, cls: 'direct' };
  if (SEARCH.test(domain)) return { domain, cls: 'search' };
  if (SOCIAL.test(domain)) return { domain, cls: 'social' };
  return { domain, cls: 'other' };
}

// ponytail: iPadOS Safari masquerades as Macintosh -> counted macOS desktop; unfixable server-side.
function parseUA(ua) {
  const s = typeof ua === 'string' ? ua : '';
  let os = null;
  if (/Windows/.test(s)) os = 'Windows';
  else if (/iPhone|iPad|iPod/.test(s)) os = 'iOS';
  else if (/Macintosh|Mac OS X/.test(s)) os = 'macOS';
  else if (/Android/.test(s)) os = 'Android';
  else if (/CrOS/.test(s)) os = 'ChromeOS';
  else if (/Linux/.test(s)) os = 'Linux';

  let browser = null;
  if (/Edg\/|EdgiOS\//.test(s)) browser = 'Edge';
  else if (/OPR\//.test(s)) browser = 'Opera';
  else if (/SamsungBrowser\//.test(s)) browser = 'Samsung Internet';
  else if (/Firefox\/|FxiOS\//.test(s)) browser = 'Firefox';
  else if (/Chrome\/|CriOS\//.test(s)) browser = 'Chrome';
  else if (/Safari\//.test(s)) browser = 'Safari';

  let device = 'desktop';
  if (/iPad/.test(s) || (/Android/.test(s) && !/Mobile/.test(s))) device = 'tablet';
  else if (/iPhone|iPod/.test(s) || /Mobile/.test(s)) device = 'mobile';

  return { browser, os, device };
}

// First primary subtag of Accept-Language, lowercased, max 8 chars; null if absent/garbage.
function parseLang(header) {
  if (typeof header !== 'string') return null;
  const primary = header.split(',')[0].split(';')[0].split('-')[0].trim().toLowerCase();
  return /^[a-z]+$/.test(primary) ? primary.slice(0, 8) : null;
}

// ISO-2 country from Cloudflare's CF-IPCountry edge header; every deployment
// sits behind Cloudflare, so no local IP database is needed. XX (unknown) and
// T1 (Tor) count as no country. Header absent (non-CF deploy) -> null.
function resolveCountry(header) {
  const c = typeof header === 'string' ? header.trim().toUpperCase() : '';
  return /^[A-Z]{2}$/.test(c) && c !== 'XX' && c !== 'T1' ? c : null;
}

// Site-set batch label (data-tag / <meta name="gm-tag">), e.g. 'redesign-2026-09'.
// Trimmed, <=64 chars of [A-Za-z0-9._:-]; anything else -> null (untagged).
// 'none' is reserved: ?tag=none filters for untagged rows.
function cleanTag(v) {
  const t = typeof v === 'string' ? v.trim() : '';
  return /^[A-Za-z0-9._:-]{1,64}$/.test(t) && t !== 'none' ? t : null;
}

// Deploy version for batches whose page set no tag: opts.version, else the
// MEATLYTICS_VERSION env the deploy writes; false opts out. A full git SHA is
// shortened to 7 so the tag menu stays readable.
function deployVersion(opts) {
  if (opts.version === false) return null;
  const v = opts.version !== undefined ? opts.version : process.env.MEATLYTICS_VERSION;
  const t = cleanTag(v);
  return t && /^[0-9a-f]{40}$/.test(t) ? t.slice(0, 7) : t;
}

function num(v) {
  return Number.isFinite(v) ? v : null;
}

function str(v, max) {
  return typeof v === 'string' ? v.slice(0, max) : null;
}

function mapEvent(ev, stamp) {
  if (!ev || typeof ev !== 'object' || !TYPES.has(ev.t)) return null;
  const t = ev.t;
  const row = {
    ts: stamp.ts,
    site_id: stamp.siteId,
    visitor: stamp.visitor,
    session_id: stamp.session,
    country: stamp.country,
    browser: stamp.browser,
    os: stamp.os,
    device: stamp.device,
    lang: stamp.lang,
    tag: stamp.tag || null,
    type: t,
    path: str(ev.p, 512),
    name: null,
    props_json: null,
    ref_domain: null,
    ref_class: null,
    utm_source: str(ev.u && ev.u.s, 128),
    utm_medium: str(ev.u && ev.u.m, 128),
    utm_campaign: str(ev.u && ev.u.c, 128),
    x_pct: num(ev.x),
    y_pct: num(ev.y),
    viewport_w: Number.isFinite(ev.w) ? ev.w | 0 : null,
    doc_h: Number.isFinite(ev.dh) ? ev.dh | 0 : null,
    value_int: null,
  };

  if (typeof ev.r === 'string' && ev.r) {
    const c = classifyRef(ev.r);
    row.ref_domain = c.domain;
    row.ref_class = c.cls;
  } else if (t === 'pageview') {
    row.ref_class = 'direct';
  }

  if (t === 'scroll') row.value_int = Number.isFinite(ev.d) ? ev.d | 0 : null;
  if (t === 'duration') row.value_int = Number.isFinite(ev.ms) ? ev.ms | 0 : null;
  if (t === 'outbound') row.name = str(ev.h, 255);
  if (t === 'download' || t === 'submit') row.name = str(ev.f, 255);
  if (t === 'custom') {
    row.name = str(ev.n, 255);
    if (ev.pr && typeof ev.pr === 'object') row.props_json = JSON.stringify(ev.pr).slice(0, 2048);
  }
  if (t === 'mouse' && ev.g && typeof ev.g === 'object') {
    row.props_json = JSON.stringify(ev.g).slice(0, 4096);
  }
  return row;
}

function createCollector(store, opts, isOwner = () => false) {
  const siteId = opts.siteId;
  const version = deployVersion(opts);
  const queue = [];
  const buckets = new Map(); // ip -> { tokens, last }
  // ponytail: in-memory token bucket, generous for humans; per-process only.
  const BURST = 60;
  const REFILL = 20; // tokens/sec

  function allow(ip) {
    const now = Date.now();
    let b = buckets.get(ip);
    if (!b) {
      b = { tokens: BURST, last: now };
      buckets.set(ip, b);
    }
    b.tokens = Math.min(BURST, b.tokens + ((now - b.last) / 1000) * REFILL);
    b.last = now;
    if (b.tokens < 1) return false;
    b.tokens -= 1;
    return true;
  }

  // Only an explicit host callback can enable linking. The beacon cannot
  // supply a persistent identifier. The daily session ID still rotates.
  let personKey;
  if (opts.returningVisitor) {
    store.db.prepare("INSERT OR IGNORE INTO meta(key,val) VALUES ('cohortKey',?)").run(randomBytes(32).toString('hex'));
    personKey = store.metaGet('cohortKey');
  }
  function personFor(req) {
    if (!personKey) return null;
    const value = opts.returningVisitor(req);
    if (typeof value !== 'string' || !value.trim() || value.length > 255) return null;
    return createHmac('sha256', personKey).update(siteId + '\0' + value).digest('hex');
  }
  function remember(stamp) {
    if (stamp.person) store.db.prepare(`INSERT OR IGNORE INTO returning_sessions
      (site_id, session_id, person, ts) VALUES (?,?,?,?)`).run(siteId, stamp.session, stamp.person, stamp.ts);
  }
  function dailyVisitor(salt, ip, ua, person) {
    return person ? visitorHash({ salt, ip: 'member:', ua: person, siteId }) : visitorHash({ salt, ip, ua, siteId });
  }

  // Identity + request context shared by the beacon and by server-side track(),
  // so a redirect hit and a browser beacon resolve to the same visitor.
  function stampFor(ip, ua, lang, countryHeader, req) {
    const ts = Date.now();
    const dateStr = new Date(ts).toISOString().slice(0, 10);
    const salt = getSalt(store.db, dateStr);
    const person = personFor(req);
    const visitor = dailyVisitor(salt, ip, ua, person);
    const session = resolveSession(store.db, visitor, ts);
    const plat = parseUA(ua);
    return {
      ts, siteId, visitor, session, person,
      country: resolveCountry(countryHeader),
      browser: plat.browser, os: plat.os, device: plat.device,
      lang: parseLang(lang),
      tag: version,
    };
  }

  function ingest(body, ip, ua, lang, countryHeader, req) {
    if (!body || typeof body !== 'object' || !Array.isArray(body.e)) return;
    const stamp = stampFor(ip, ua, lang, countryHeader, req);
    stamp.tag = cleanTag(body.g) || version; // batch-level: one page load, one tag
    const host = String(req.headers.host || '').toLowerCase().split(':')[0].replace(/^www\./, '');
    let pageview = false;
    for (const ev of body.e.slice(0, MAX_EVENTS)) {
      const row = mapEvent(ev, stamp);
      if (!row) continue;
      if (row.type === 'pageview') {
        pageview = true;
        if (row.ref_domain === host) {
          row.ref_domain = null;
          row.ref_class = 'direct';
        }
        remember(stamp);
      }
      queue.push(row);
    }
    return pageview;
  }

  // Behind multiple proxies the host can supply a trusted visitor address.
  // Use it consistently for the beacon, server events and checkout lookup.
  function ipOf(req) {
    if (opts.clientIP) {
      const address = opts.clientIP(req);
      if (typeof address === 'string' && address.trim()) return address.trim();
    }
    const xff = req.headers['x-forwarded-for'];
    return (xff ? String(xff).split(',')[0].trim() : '') || (req.socket && req.socket.remoteAddress) || '';
  }

  // Same-host Referer pathname, else the request's own path. A conversion is
  // most useful attributed to the page the visitor clicked FROM, not to the
  // /download redirect route they were sent through.
  function sourcePath(req) {
    const self = String(req.url || '/').split('?')[0];
    const ref = req.headers.referer || req.headers.referrer;
    if (typeof ref !== 'string' || !ref) return self;
    try {
      const u = new URL(ref);
      const host = String(req.headers.host || '').toLowerCase();
      return host && u.host.toLowerCase() === host ? u.pathname : self;
    } catch {
      return self;
    }
  }

  // Server-side conversion recording, e.g. from a /download/:app redirect route:
  //   analytics.track(req, { name: req.params.app })
  // Survives ad blockers and no-JS, and counts middle-click/direct-link hits.
  // Same bot + DNT rules as the beacon. Returns whether it recorded.
  function track(req, ev) {
    if (!req || !req.headers) return false;
    const ua = req.headers['user-agent'] || '';
    if (!ua || BOT_RE.test(ua)) return false;
    if (opts.respectDNT && req.headers.dnt === '1') return false;
    if (isOwner(req)) return false;
    const e = ev || {};
    const type = TYPES.has(e.type) ? e.type : 'download';
    const stamp = stampFor(ipOf(req), ua, req.headers['accept-language'], req.headers['cf-ipcountry'], req);
    const row = mapEvent(
      { t: type, p: e.path || sourcePath(req), f: e.name, n: e.name, pr: e.props },
      stamp
    );
    if (!row) return false;
    if (row.type === 'pageview') remember(stamp);
    queue.push(row);
    return true;
  }

  // Snapshot at checkout, before the browser leaves for a payment provider.
  // Looking up a session must not create one or extend its lifetime.
  function captureAttribution(req) {
    const ua = req?.headers?.['user-agent'];
    if (!ua || BOT_RE.test(ua) || isOwner(req) || (opts.respectDNT && req.headers.dnt === '1')) return null;
    const now = Date.now();
    const salt = store.metaGet('salt:' + new Date(now).toISOString().slice(0, 10));
    const person = personFor(req);
    flush();
    // Take the first page of each visit, ignoring internal navigation. A
    // consented return can credit an earlier visit even across UTC midnight.
    const landing = store.db.prepare(`SELECT session_id, utm_source, utm_medium, utm_campaign, ref_domain, tag
      FROM events WHERE site_id=? AND session_id=? AND type='pageview'
      ORDER BY ts, id LIMIT 1`);
    let row;
    if (person) {
      const visits = store.db.prepare(`SELECT session_id FROM returning_sessions
        WHERE site_id=? AND person=? AND ts>=? ORDER BY ts DESC`).all(siteId, person, now - 30 * 86400000);
      for (const visit of visits) {
        const first = landing.get(siteId, visit.session_id);
        if (!first) continue;
        if (opts.attributionModel === 'first') row = first;
        else {
          row ||= first;
          if (first.utm_source?.trim() || first.utm_medium?.trim() || first.utm_campaign?.trim() || first.ref_domain) {
            row = first;
            break;
          }
        }
      }
    }
    // Consent may first become available at checkout. Preserve the current
    // anonymous landing without adding that visit to the returning cohort.
    if (!row && salt) {
      const visitor = dailyVisitor(salt, ipOf(req), ua, null);
      const session = store.db.prepare('SELECT session_id FROM sessions WHERE visitor=? AND last_ts>=?')
        .get(visitor, now - SESSION_GAP_MS);
      if (session) row = landing.get(siteId, session.session_id);
    }
    if (!row) return null;
    const host = String(req.headers.host || '').toLowerCase().split(':')[0].replace(/^www\./, '');
    const ref = row.ref_domain === host ? null : row.ref_domain;
    return {
      source: row.utm_source?.trim() || ref || (row.utm_campaign?.trim() || row.utm_medium?.trim() ? 'Unknown source' : 'Direct'),
      medium: row.utm_medium?.trim() || null,
      campaign: row.utm_campaign?.trim() || null,
      tag: row.tag, sessionId: row.session_id,
    };
  }

  function middleware(req, res, references) {
    // Always 204: never give a prober an oracle. Drop silently on any issue.
    const done = () => {
      res.statusCode = 204;
      res.end();
    };
    const ua = req.headers['user-agent'] || '';
    const lang = req.headers['accept-language'];
    const ip = ipOf(req);

    if (!ua || BOT_RE.test(ua)) return done();
    if (opts.respectDNT && req.headers.dnt === '1') return done();
    if (isOwner(req)) return done();
    if (!allow(ip)) return done();

    let size = 0;
    let aborted = false;
    const chunks = [];
    req.on('data', (c) => {
      if (aborted) return;
      size += c.length;
      if (size > MAX_BODY) {
        aborted = true;
        req.destroy();
        return done();
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (aborted) return;
      let body;
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch {
        return done();
      }
      try {
        const pageview = ingest(body, ip, ua, lang, req.headers['cf-ipcountry'], req);
        if (pageview && references) {
          const tokens = references(req);
          if (tokens) res.setHeader('X-GM-Checkout', JSON.stringify(tokens));
        }
      } catch {
        /* drop */
      }
      done();
    });
    req.on('error', () => {
      if (!aborted) done();
    });
  }

  function flush() {
    if (!queue.length) return;
    const batch = queue.splice(0, queue.length);
    try {
      store.insertEvents(batch);
    } catch (e) {
      try {
        store.insertEvents(batch); // retry once (spec: WAL busy is near-impossible)
      } catch (e2) {
        console.error('[meatlytics] flush failed:', e2.message);
      }
    }
  }

  const timer = setInterval(flush, FLUSH_MS);
  timer.unref && timer.unref();

  function stop() {
    clearInterval(timer);
    flush();
  }

  return { middleware, track, captureAttribution, flush, stop };
}

module.exports = { createCollector, classifyRef, mapEvent, resolveCountry, parseUA, parseLang, cleanTag };
