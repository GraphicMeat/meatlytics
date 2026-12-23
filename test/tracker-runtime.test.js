/*
 * Executes src/tracker/gm.js inside a node:vm context against a hand-rolled
 * DOM/BOM stub -- no browser, no jsdom. sendBeacon is stubbed to record what
 * would have gone over the wire; a fake Blob keeps the raw string so the
 * test can inspect it. Date.now() is replaced by a controllable fake clock
 * since the tracker never calls `new Date()`, only Date.now().
 */
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');

const SRC = path.join(__dirname, '..', 'src', 'tracker', 'gm.js');
const SRC_TEXT = fs.readFileSync(SRC, 'utf8');

// Build a fresh sandbox. Nothing runs the tracker yet -- call .load() once
// all pre-load state (dataset attrs, DNT, a gm() queue stub) is set up.
function makeSandbox(opts = {}) {
  const clock = { t: opts.now || 1700000000000 };
  const beacons = [];

  function eventTarget() {
    const listeners = {};
    return {
      _listeners: listeners,
      addEventListener(type, fn) {
        (listeners[type] = listeners[type] || []).push(fn);
      },
    };
  }

  const doc = Object.assign(eventTarget(), {
    currentScript: {
      src: opts.scriptSrc,
      dataset: { site: opts.site || 'site.test', respectDnt: opts.respectDnt, tag: opts.tag },
    },
    querySelector(sel) {
      return sel === 'meta[name="gm-tag"]' && opts.metaTag != null ? { content: opts.metaTag } : null;
    },
    documentElement: { scrollHeight: opts.scrollHeight || 1000 },
    referrer: opts.referrer || '',
    hidden: false,
  });

  const win = Object.assign(eventTarget(), {
    innerWidth: opts.innerWidth || 1000,
    innerHeight: opts.innerHeight || 100,
    scrollY: 0,
    gm: opts.gmStub,
  });

  const nav = {
    doNotTrack: opts.doNotTrack,
    sendBeacon(url, blob) {
      beacons.push({ url, body: JSON.parse(blob._data) });
      return true;
    },
  };

  const loc = {
    hostname: opts.hostname || 'site.test',
    pathname: opts.pathname || '/',
    search: opts.search || '',
    href: opts.href || 'http://site.test/',
    origin: opts.origin || 'http://site.test',
  };

  const hist = {
    pushState(state, title, url) {
      if (url) loc.pathname = url;
    },
    replaceState(state, title, url) {
      if (url) loc.pathname = url;
    },
  };

  function Blob(parts) {
    this._data = parts.join('');
  }

  // Minimal localStorage: property access + removeItem is all the tracker uses.
  win.localStorage = Object.assign(
    { removeItem(k) { delete this[k]; } },
    opts.localStorage,
  );

  const sandbox = {
    document: doc,
    window: win,
    navigator: nav,
    location: loc,
    history: hist,
    URL,
    URLSearchParams,
    Blob,
    Date: { now: () => clock.t },
    fetch: () => beacons.push({ url: undefined, body: undefined, viaFetch: true }),
    setInterval: () => 0,
    console,
  };
  vm.createContext(sandbox);

  return {
    sandbox,
    doc,
    win,
    nav,
    loc,
    hist,
    clock,
    beacons,
    advance(ms) {
      clock.t += ms;
    },
    fire(targetName, type, payload = {}) {
      const t = targetName === 'window' ? win : doc;
      (t._listeners[type] || []).forEach((fn) => fn(payload));
    },
    load(source = SRC_TEXT) {
      vm.runInContext(source, sandbox, { filename: 'gm.js' });
    },
    // Flush the buffer: hide the doc, fire visibilitychange, return the
    // most recent sendBeacon payload's events array.
    flush() {
      doc.hidden = true;
      this.fire('document', 'visibilitychange');
      const last = beacons[beacons.length - 1];
      return last ? last.body.e : [];
    },
  };
}

function anchor(href) {
  return {
    closest(sel) {
      return sel === 'a[href]' ? { href } : null;
    },
  };
}

const plainTarget = { closest: () => null };

// 1. pageview on load ------------------------------------------------------
test('tracker: pageview emitted on load with t/p/w/r/u fields', () => {
  const s = makeSandbox({
    pathname: '/start',
    referrer: 'http://ref.example/',
    search: '?utm_source=google&utm_medium=cpc&utm_campaign=summer',
    innerWidth: 1234,
  });
  s.load();
  const e = s.flush();
  const pv = e.find((ev) => ev.t === 'pageview');
  assert.ok(pv, 'pageview event present');
  assert.equal(pv.p, '/start');
  assert.equal(pv.r, 'http://ref.example/');
  assert.equal(pv.w, 1234);
  assert.deepEqual(pv.u, { s: 'google', m: 'cpc', c: 'summer' });
});

// 2. pushState / popstate trigger new pageviews ----------------------------
test('tracker: pushState and popstate each trigger a new pageview', () => {
  const s = makeSandbox({ pathname: '/a' });
  s.load();

  s.sandbox.history.pushState({}, '', '/b');
  s.loc.pathname = '/c';
  s.fire('window', 'popstate');

  const e = s.flush();
  const paths = e.filter((ev) => ev.t === 'pageview').map((ev) => ev.p);
  assert.deepEqual(paths, ['/a', '/b', '/c']);
});

// 3. scroll thresholds ------------------------------------------------------
test('tracker: scroll emits each of 25/50/75/100 once, no dupes', () => {
  const s = makeSandbox({ scrollHeight: 1000, innerHeight: 100 });
  s.load();
  [150, 400, 650, 900].forEach((y) => {
    s.win.scrollY = y;
    s.fire('document', 'scroll');
  });
  // repeat the same position -- must not duplicate
  s.fire('document', 'scroll');

  const e = s.flush();
  const hits = e.filter((ev) => ev.t === 'scroll').map((ev) => ev.d);
  assert.deepEqual(hits, [25, 50, 75, 100]);
});

// 4. click: coordinates, outbound, download --------------------------------
test('tracker: click emits x/y percentages', () => {
  const s = makeSandbox({ innerWidth: 1000, scrollHeight: 2000 });
  s.load();
  s.fire('document', 'click', { pageX: 500, pageY: 1000, target: plainTarget });
  const e = s.flush();
  const click = e.find((ev) => ev.t === 'click');
  assert.equal(click.x, 50);
  assert.equal(click.y, 50);
});

test('tracker: click on cross-origin anchor also emits outbound', () => {
  const s = makeSandbox({ href: 'http://site.test/', origin: 'http://site.test' });
  s.load();
  s.fire('document', 'click', {
    pageX: 1,
    pageY: 1,
    target: anchor('http://other.test/page'),
  });
  const e = s.flush();
  const out = e.find((ev) => ev.t === 'outbound');
  assert.ok(out, 'outbound event present');
  assert.equal(out.h, 'other.test');
  assert.ok(!e.find((ev) => ev.t === 'download'), 'no spurious download event');
});

test('tracker: click on /file.dmg link emits download with filename', () => {
  const s = makeSandbox({ href: 'http://site.test/', origin: 'http://site.test' });
  s.load();
  s.fire('document', 'click', {
    pageX: 1,
    pageY: 1,
    target: anchor('/downloads/file.dmg'),
  });
  const e = s.flush();
  const dl = e.find((ev) => ev.t === 'download');
  assert.ok(dl, 'download event present');
  assert.equal(dl.f, 'file.dmg');
  assert.ok(!e.find((ev) => ev.t === 'outbound'), 'no spurious outbound event (same origin)');
});

// 5. form submit never leaks field values -----------------------------------
test('tracker: submit emits form id, payload never contains planted field value', () => {
  const s = makeSandbox();
  s.load();
  s.fire('document', 'submit', {
    target: { id: 'signupForm', name: '', password: 'PlantedSecretValue123' },
  });
  const e = s.flush();
  const sub = e.find((ev) => ev.t === 'submit');
  assert.ok(sub);
  assert.equal(sub.f, 'signupForm');
  assert.ok(!JSON.stringify(e).includes('PlantedSecretValue123'), 'planted secret never sent');
});

// 6. mousemove sampling + grid accumulation ----------------------------------
test('tracker: mousemove sampling throttles within 500ms, accumulates per cell, flushed on hidden', () => {
  const s = makeSandbox();
  s.load();
  s.clock.t = 1000;
  s.fire('document', 'mousemove', { pageX: 10, pageY: 10 }); // grid[0:0] = 1

  s.advance(300); // < 500ms -- ignored
  s.fire('document', 'mousemove', { pageX: 15, pageY: 15 });

  s.advance(600); // >= 500ms since lastM -- counted, same 40px cell
  s.fire('document', 'mousemove', { pageX: 20, pageY: 20 }); // grid[0:0] = 2

  const e = s.flush();
  const mouse = e.find((ev) => ev.t === 'mouse');
  assert.ok(mouse, 'mouse event present');
  assert.deepEqual(mouse.g, { '0:0': 2 });
});

// 7. buffer cap: oldest dropped past 50 --------------------------------------
test('tracker: buffer caps at 50 events, drops oldest', () => {
  const s = makeSandbox({ innerWidth: 100000 });
  s.load(); // 1 pageview already queued
  for (let i = 1; i <= 60; i++) {
    s.fire('document', 'click', { pageX: i * 100, pageY: 1, target: plainTarget });
  }
  const e = s.flush();
  assert.equal(e.length, 50);
  assert.ok(!e.some((ev) => ev.t === 'pageview'), 'pageview (oldest) was dropped');
  const xs = e.filter((ev) => ev.t === 'click').map((ev) => ev.x);
  assert.ok(!xs.includes(1), 'click #10 (x=1.0) was dropped');
  assert.ok(xs.includes(1.1), 'click #11 (x=1.1) survived');
  assert.ok(xs.includes(6), 'click #60 (x=6.0) survived');
});

// 8. visibilitychange batches + duration -------------------------------------
test('tracker: visibilitychange hidden sends batched {s,v,e} with a duration event', () => {
  const s = makeSandbox({ site: 'site.test', now: 5000 });
  s.load();
  s.advance(4000);
  s.doc.hidden = true;
  s.fire('document', 'visibilitychange');

  assert.equal(s.beacons.length, 1);
  const { url, body } = s.beacons[0];
  assert.equal(url, '/gm/e');
  assert.equal(body.s, 'site.test');
  assert.equal(body.v, 1);
  assert.ok(Array.isArray(body.e));
  const dur = body.e.find((ev) => ev.t === 'duration');
  assert.ok(dur, 'duration event present');
  assert.ok(dur.ms > 0, 'duration ms > 0');
  assert.equal(dur.ms, 4000);
});

// 8b. base path derived from the tracker's own script src -------------------
test('tracker: posts to base derived from script src', () => {
  const s = makeSandbox({ site: 'shop.example', scriptSrc: 'https://shop.example/apps/meatlytics/gm.js' });
  s.load();
  s.flush();
  assert.equal(s.beacons[0].url, '/apps/meatlytics/gm/e');
});

test('tracker: posts to /gm/e when served from root', () => {
  const s = makeSandbox({ site: 'shop.example', scriptSrc: 'https://shop.example/gm.js' });
  s.load();
  s.flush();
  assert.equal(s.beacons[0].url, '/gm/e');
});

// 9. custom events: pre-load queue drained + post-load gm() -----------------
test('tracker: pre-load gm.q queue drained after load, gm() after load emits custom events', () => {
  function gmStub() {
    (gmStub.q = gmStub.q || []).push(arguments);
  }
  const s = makeSandbox({ gmStub });
  s.sandbox.window.gm('pre1', { a: 1 });
  s.sandbox.window.gm('pre2', { b: 2 });
  s.load();
  s.sandbox.window.gm('post1', { c: 3 });

  const e = s.flush();
  const custom = e.filter((ev) => ev.t === 'custom');
  const names = custom.map((ev) => ev.n);
  assert.ok(names.includes('pre1') && names.includes('pre2') && names.includes('post1'));
  const post1 = custom.find((ev) => ev.n === 'post1');
  assert.deepEqual(post1.pr, { c: 3 });
});

// 10. Do Not Track opt-in ----------------------------------------------------
test('tracker: data-respect-dnt + DNT=1 -> no listeners, window.gm is a no-op', () => {
  const s = makeSandbox({ respectDnt: 'true', doNotTrack: '1' });
  s.load();

  assert.equal(typeof s.sandbox.window.gm, 'function');
  assert.doesNotThrow(() => s.sandbox.window.gm('x', { y: 1 }));

  assert.equal(Object.keys(s.doc._listeners).length, 0, 'no document listeners registered');
  assert.equal(Object.keys(s.win._listeners).length, 0, 'no window listeners registered');

  s.fire('document', 'click', { pageX: 1, pageY: 1, target: plainTarget });
  s.fire('document', 'scroll');
  s.doc.hidden = true;
  s.fire('document', 'visibilitychange');
  assert.equal(s.beacons.length, 0, 'nothing ever sent');
});

// 11. ?gm-ignore self-exclusion ---------------------------------------------
test('tracker: ?gm-ignore=1 sets flag, no listeners, nothing sent', () => {
  const s = makeSandbox({ search: '?gm-ignore=1' });
  s.load();

  assert.equal(s.win.localStorage.gm_ignore, 'true');
  assert.equal(typeof s.sandbox.window.gm, 'function');
  assert.doesNotThrow(() => s.sandbox.window.gm('x', { y: 1 }));
  assert.equal(Object.keys(s.doc._listeners).length, 0, 'no document listeners');
  assert.equal(Object.keys(s.win._listeners).length, 0, 'no window listeners');

  s.doc.hidden = true;
  s.fire('document', 'visibilitychange');
  assert.equal(s.beacons.length, 0, 'nothing ever sent');
});

test('tracker: pre-existing gm_ignore flag -> tracker is a no-op', () => {
  const s = makeSandbox({ localStorage: { gm_ignore: 'true' } });
  s.load();

  assert.equal(Object.keys(s.doc._listeners).length, 0, 'no document listeners');
  s.doc.hidden = true;
  s.fire('document', 'visibilitychange');
  assert.equal(s.beacons.length, 0, 'nothing ever sent');
});

test('tracker: ?gm-ignore=0 clears flag and tracking resumes', () => {
  const s = makeSandbox({ search: '?gm-ignore=0', localStorage: { gm_ignore: 'true' } });
  s.load();

  assert.equal(s.win.localStorage.gm_ignore, undefined, 'flag cleared');
  const e = s.flush();
  assert.ok(e.some((ev) => ev.t === 'pageview'), 'pageview tracked again');
});

test('tracker: broken localStorage -> tracking still works', () => {
  const s = makeSandbox();
  Object.defineProperty(s.win, 'localStorage', {
    get() { throw new Error('denied'); },
  });
  s.load();

  const e = s.flush();
  assert.ok(e.some((ev) => ev.t === 'pageview'), 'pageview tracked');
});

// data-tag / <meta name="gm-tag"> label the whole batch as `g` ----------------
test('tracker: data-tag is sent batch-level as g', () => {
  const s = makeSandbox({ tag: 'redesign-2026-09', metaTag: 'ignored' });
  s.load();
  s.flush();
  assert.equal(s.beacons[0].body.g, 'redesign-2026-09');
});

test('tracker: <meta name="gm-tag"> is the fallback when data-tag is absent', () => {
  const s = makeSandbox({ metaTag: 'v2' });
  s.load();
  s.flush();
  assert.equal(s.beacons[0].body.g, 'v2');
});

test('tracker: no tag -> payload has no g key', () => {
  const s = makeSandbox();
  s.load();
  s.flush();
  assert.ok(!('g' in s.beacons[0].body));
});

test('data-attribution sends the landing page before the normal batching interval', () => {
  const s = makeSandbox({ search: '?utm_source=news' });
  s.doc.currentScript.dataset.attribution = '';
  s.load();
  assert.equal(s.beacons.length, 1);
  assert.equal(s.beacons[0].body.e[0].u.s, 'news');
});

const connected = require('../scripts/build').build().connected;
const refs = { stripe: 'a1'.repeat(24), paddle: 'b2'.repeat(24), lemonsqueezy: 'c3'.repeat(24) };
function element(kind, attrs = {}) {
  return {
    ...attrs,
    matches(selector) { return selector.split(',').includes(kind); },
    hasAttribute(name) { return name in this; },
    getAttribute(name) { return this[name] ?? null; },
    setAttribute(name, value) { this[name] = value; },
  };
}

async function startCheckout(nodes, options = {}, tokens = refs) {
  const s = makeSandbox({ scriptSrc: 'https://site.test/shop/gm.js', search: '?utm_source=social', ...options });
  s.doc.querySelectorAll = () => nodes;
  s.sandbox.MutationObserver = class {
    constructor(observer) { s.observe = observer; }
    observe() {}
  };
  s.sandbox.fetch = async (path, req) => {
    s.beacons.push({ path, req, body: JSON.parse(req.body) });
    return { headers: { get: name => name === 'X-GM-Checkout' && tokens && JSON.stringify(tokens) } };
  };
  s.load(connected);
  await new Promise(resolve => setImmediate(resolve));
  return s;
}

test('connected tracker sends one immediate landing and fills supported links and widgets', async () => {
  const link = href => element('a[href]', { href });
  const a = link('https://buy.stripe.com/test_abc?offer=two%20months#deal');
  const b = link('https://shop.lemonsqueezy.com/checkout/buy/slug?checkout[custom][coupon]=abc');
  const button = element('stripe-buy-button');
  const table = element('stripe-pricing-table');
  const paddle = element('.paddle_button[data-items]', { 'data-custom-data': '{"existing":1}' });
  const s = await startCheckout([a,b,button,table,paddle]);
  assert.equal(s.beacons.length, 1);
  const { path, req, body } = s.beacons[0];
  assert.equal(path, '/shop/gm/e');
  assert.equal(req.mode, 'same-origin');
  assert.equal(req.headers['X-GM-Checkout'], '1');
  assert.equal(body.e[0].u.s, 'social');
  assert.equal(a.href, 'https://buy.stripe.com/test_abc?offer=two%20months&client_reference_id=' + refs.stripe + '#deal');
  const q = new URL(b.href).searchParams;
  assert.equal(q.get('checkout[custom][coupon]'), 'abc');
  assert.equal(q.get('checkout[custom][meatlytics_id]'), refs.lemonsqueezy);
  assert.equal(button['client-reference-id'], refs.stripe);
  assert.equal(table['client-reference-id'], refs.stripe);
  assert.deepEqual(JSON.parse(paddle['data-custom-data']), { existing: 1, meatlytics_id: refs.paddle });
  const late = link('https://buy.stripe.com/new');
  s.observe([{ addedNodes: [late, a, b] }]);
  assert.equal(late.href, 'https://buy.stripe.com/new?client_reference_id=' + refs.stripe);
  assert.equal(new URL(a.href).searchParams.getAll('client_reference_id').length, 1);
  s.advance(2000);
  assert.equal(s.flush().some(e => e.t === 'pageview'), false);
});

test('automatic links preserve merchant IDs and skip unrelated hosts, malformed fields and existing sessions', async () => {
  const addresses = [
    'https://buy.stripe.com/x?client_reference_id=merchant',
    'https://checkout.stripe.com/c/pay/cs_existing',
    'http://buy.stripe.com/x',
    'https://buy.stripe.com.example.org/x',
    'https://buy.stripe.com@evil.example/x',
    'https://shop.lemonsqueezy.com/checkout/buy/x?checkout%5Bcustom%5D%5Bmeatlytics_id%5D=own',
    'https://shop.lemonsqueezy.com/checkout/pay/123',
    'https://shop.lemonsqueezy.com.example.org/checkout/buy/x',
    'javascript:void(0)',
  ];
  const nodes = addresses.map(href => element('a[href]', { href }));
  nodes.push(element('stripe-buy-button', { 'client-reference-id': 'merchant' }));
  for (const attrs of [{ 'data-transaction-id': 'txn_123' }, { 'data-custom-data': 'bad' },
    { 'data-custom-data': '[]' }, { 'data-custom-data': '{"meatlytics_id":"existing"}' }]) {
    nodes.push(element('.paddle_button[data-items]', attrs));
  }
  const before = JSON.stringify(nodes);
  await startCheckout(nodes);
  assert.equal(JSON.stringify(nodes), before);
});

test('connected tracker leaves excluded browsers and unconnected providers alone', async () => {
  const a = element('a[href]', { href: 'https://buy.stripe.com/test' });
  for (const options of [{ search: '?gm-ignore=1' }, { respectDnt: 'true', doNotTrack: '1' }]) {
    const s = await startCheckout([a], options);
    assert.equal(s.beacons.length, 0);
    assert.equal(s.observe, undefined);
  }
  await startCheckout([a], {}, null);
  await startCheckout([a], {}, { paddle: refs.paddle });
  assert.equal(a.href, 'https://buy.stripe.com/test');
});

test('late SDKs preserve arguments, return values, this, errors and merchant metadata', async () => {
  const s = await startCheckout([]);
  const api = s.win.Paddle = { Checkout: {
    open(options, extra) {
      assert.equal(this, api.Checkout);
      if (extra === 'throw') throw Error('provider error');
      return { options, extra, length: arguments.length };
    },
  } };
  const lemon = s.win.LemonSqueezy = { Url: { Open(url) { return url; } } };
  s.fire('document', 'load', { target: { tagName: 'SCRIPT' } });
  const wrapped = api.Checkout.open;
  s.fire('document', 'click', { target: plainTarget });
  assert.equal(api.Checkout.open, wrapped);
  const opts = Object.freeze({ items: [{}], customData: Object.freeze({ code: 123 }) });
  const result = api.Checkout.open(opts, 'extra');
  assert.equal(result.options.customData.meatlytics_id, refs.paddle);
  assert.equal(result.options.customData.code, 123);
  assert.equal(result.extra, 'extra');
  assert.equal(api.Checkout.open().length, 0);
  assert.throws(() => api.Checkout.open(opts, 'throw'), /provider error/);
  for (const options of [{ ...opts, transactionId: 'txn_old' }, { ...opts, customData: { meatlytics_id: 'merchant' } }])
    assert.equal(api.Checkout.open(options).options, options);
  const url = lemon.Url.Open('https://store.lemonsqueezy.com/checkout/buy/overlay');
  assert.equal(new URL(url).searchParams.get('checkout[custom][meatlytics_id]'), refs.lemonsqueezy);
});
