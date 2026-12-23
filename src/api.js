'use strict';
const Q = require('./queries');
const hub = require('./hub');
const { currencies } = require('./revenue');
const { acquisition } = require('./acquisition');
const { retention } = require('./retention');

// Parse ?steps=path:/a,event:signup,path:/b into [{type,value}].
function parseSteps(raw) {
  if (!raw) return [];
  return raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => {
      const i = s.indexOf(':');
      if (i < 0) return { type: 'path', value: s };
      const type = s.slice(0, i);
      const value = s.slice(i + 1);
      return { type: type === 'event' ? 'event' : 'path', value };
    });
}

// Owner-managed lists in meta (Settings > Excluded paths / Purchase pages, Funnels > Goals); already normalized on save.
function metaList(store, key) {
  try {
    return JSON.parse(store.metaGet(key) || '[]');
  } catch {
    return [];
  }
}
const excludePaths = (store) => metaList(store, 'excludePaths');

function json(res, obj, code = 200) {
  res.statusCode = code;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(obj));
}

// ctx: { store, siteId, auth }. Returns true if it handled the request.
function handle(req, res, url, ctx) {
  const p = url.pathname;
  if (!p.startsWith('/gm/api/')) return false;
  const sp = url.searchParams;
  const db = ctx.store.db;
  // tag: '' / absent = all traffic, 'none' = untagged only, else exact match (see queries.tagWhere).
  const base = {
    siteId: ctx.siteId,
    from: sp.get('from') || undefined,
    to: sp.get('to') || undefined,
    tag: sp.get('tag') || undefined,
  };
  const exclude = excludePaths(ctx.store);
  const purchaseList = metaList(ctx.store, 'purchasePaths');

  switch (p) {
    case '/gm/api/token':
      return json(res, { token: ctx.auth.makeHeatToken() }), true;
    case '/gm/api/overview':
      return json(res, Q.overview(db, { ...base, exclude, purchaseList, compare: sp.get('compare') === 'prev' })), true;
    case '/gm/api/pages':
      return json(res, Q.pages(db, base)), true;
    case '/gm/api/payments':
      return json(res, ctx.payments.status()), true;
    case '/gm/api/retention':
      return json(res, retention(db, base)), true;
    case '/gm/api/acquisition': {
      const currency = (sp.get('currency') || '').toUpperCase();
      if (!currencies.has(currency)) return json(res, { error: 'Invalid currency' }, 400), true;
      return json(res, acquisition(db, { ...base, ...Q.range(base), currency })), true;
    }
    case '/gm/api/revenue':
      return json(res, Q.revenue(db, base)), true;
    case '/gm/api/sources':
      return json(res, Q.sources(db, base)), true;
    case '/gm/api/flows':
      return json(res, Q.flows(db, { ...base, depth: Math.max(2, Math.min(6, +sp.get('depth') || 3)) })), true;
    case '/gm/api/funnel':
      return json(res, Q.funnel(db, { ...base, steps: parseSteps(sp.get('steps')) })), true;
    case '/gm/api/autofunnels':
      return json(res, Q.autoFunnels(db, { ...base, purchaseList, goalList: metaList(ctx.store, 'funnelGoals') })), true;
    case '/gm/api/heatmap':
      return json(res, Q.heatmap(db, {
        siteId: ctx.siteId,
        path: sp.get('path') || '/',
        vwBucket: sp.get('vw') || 'desktop',
        kind: sp.get('type') === 'mouse' ? 'mouse' : 'click',
      })), true;
    case '/gm/api/realtime':
      return json(res, Q.realtime(db, { siteId: ctx.siteId })), true;
    case '/gm/api/events': {
      // ?by=<prop key> splits names into 'name:value'. The key goes into a JSON path, so it is validated here.
      const by = sp.get('by') || undefined;
      if (by !== undefined && !Q.PROP_KEY.test(by)) return json(res, { error: 'by must be a prop key: [A-Za-z0-9_]{1,32}' }, 400), true;
      return json(res, Q.eventsList(db, { ...base, by })), true;
    }
    case '/gm/api/outbound':
      return json(res, Q.outbound(db, base)), true;
    case '/gm/api/conversions':
      return json(res, Q.conversions(db, { ...base, exclude })), true;
    case '/gm/api/releases':
      // from/to bound the daily series; release rows keep their own latest-release windows; tag doesn't apply.
      ctx.github.report(db, { siteId: ctx.siteId, exclude, from: base.from, to: base.to }).then((data) => json(res, data));
      return true;
    case '/gm/api/countries':
      return json(res, Q.countries(db, { ...base, exclude })), true;
    case '/gm/api/platforms':
      return json(res, Q.platforms(db, base)), true;
    case '/gm/api/tags':
      return json(res, Q.tags(db, base)), true;
    case '/gm/api/compare': {
      // Segments carry their own tag; ?tag= is ignored here, ?from/&to bound tag segments.
      // ?all=1: untagged + every tag instead of a/b; &min= hides versions under that many visitors (default 50, 0 = all).
      const by = sp.get('by') || undefined;
      const min = sp.has('min') ? Math.max(0, parseInt(sp.get('min'), 10) || 0) : undefined;
      const r = sp.get('all') === '1'
        ? Q.compareAll(db, { ...base, by, purchaseList, min })
        : Q.compare(db, { ...base, a: sp.get('a'), b: sp.get('b'), by, purchaseList });
      return json(res, r, r.error ? 400 : 200), true;
    }
    case '/gm/api/hub/overview':
      hub.overview({ store: ctx.store, siteId: ctx.siteId, peers: ctx.peers, purchaseList }, sp.toString()).then((data) => json(res, data));
      return true;
    default:
      return json(res, { error: 'not found' }, 404), true;
  }
}

module.exports = { handle, parseSteps, excludePaths, metaList };
