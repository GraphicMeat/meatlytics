/*
 * Runs drawTS from src/dashboard/index.html against a recording canvas stub.
 * No browser: the function source is sliced out of the page and evaluated in
 * a node:vm context.
 */
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');

const HTML = fs.readFileSync(path.join(__dirname, '..', 'src', 'dashboard', 'index.html'), 'utf8');

function slice(name) {
  const i = HTML.indexOf('function ' + name + '(');
  assert.ok(i >= 0, name + ' exists');
  return HTML.slice(i, HTML.indexOf('\n}\n', i) + 3);
}

function makeCtx() {
  const calls = { fillRect: [], strokeRect: [], lineTo: 0 };
  const ctx = new Proxy({}, {
    get(t, k) {
      if (k === 'fillRect' || k === 'strokeRect') return (...a) => calls[k].push(a);
      if (k === 'lineTo') return () => calls.lineTo++;
      return () => {};
    },
    set() { return true; },
  });
  return { ctx, calls };
}

// Returns the draw calls recorded per canvas id.
function draw(args, from = '2026-10-01', to = '2026-10-02') {
  const canvases = {};
  const sandbox = {
    state: { from, to },
    window: { devicePixelRatio: 1 },
    $: (sel) => canvases[sel.slice(1)],
  };
  for (const id of ['ts', 'vs']) {
    const { ctx, calls } = makeCtx();
    canvases[id] = { clientWidth: 400, getContext: () => ctx, calls };
  }
  vm.createContext(sandbox);
  vm.runInContext(slice('dayList') + slice('drawTS') + 'drawTS(...ARGS)', Object.assign(sandbox, { ARGS: args }));
  return canvases;
}

const DATA = [
  { date: '2026-10-01', visitors: 10, pageviews: 100 },
  { date: '2026-10-02', visitors: 5, pageviews: 90 },
];
const CH = 220 - 28 * 2; // plot height inside the canvas
const GRID = 5; // gridlines are drawn with lineTo too

test('visitors chart draws bars scaled by visitors, not pageviews, on its own canvas', () => {
  const c = draw([DATA, null, 'vs', 'visitors']);
  const heights = c.vs.calls.fillRect.map((r) => r[3]);
  assert.deepEqual(heights, [CH, CH / 2]);
  assert.equal(c.ts.calls.fillRect.length, 0, 'traffic canvas untouched');
});

test('visitors chart has no overlay line (the bars already are the visitors)', () => {
  const c = draw([DATA, null, 'vs', 'visitors']);
  assert.equal(c.vs.calls.lineTo, GRID);
});

test('traffic chart keeps pageview bars and the visitors line', () => {
  const c = draw([DATA, null, 'ts', 'pageviews', true]);
  const heights = c.ts.calls.fillRect.map((r) => r[3]);
  assert.deepEqual(heights, [CH, CH * 0.9]);
  assert.equal(c.ts.calls.lineTo, GRID + 1, 'moveTo day 1, lineTo day 2');
});

test('visitors chart previous-period overlay outlines previous visitors', () => {
  const prev = { from: '2026-09-29', to: '2026-09-30', timeseries: [{ date: '2026-09-29', visitors: 20, pageviews: 1 }] };
  const c = draw([DATA, prev, 'vs', 'visitors']);
  assert.equal(c.vs.calls.strokeRect.length, 1);
  // prev max (20) rescales the current bars too
  assert.deepEqual(c.vs.calls.fillRect.map((r) => r[3]), [CH / 2, CH / 4]);
});

test('overview renders a Visitors panel below Traffic, single-site and hub', () => {
  const below = HTML.match(/<h3>Traffic<\/h3><canvas id="ts" height="220"><\/canvas><\/div>'\+\n\s*'<div class="panel"><h3>Visitors<\/h3><canvas id="vs" height="220"><\/canvas><\/div>'/g) || [];
  assert.equal(below.length, 2, 'both overview branches');
  assert.equal((HTML.match(/drawTS\(o\.timeseries,o\.previous,'vs','visitors'\)/g) || []).length, 2);
  assert.equal((HTML.match(/drawTS\(o\.timeseries,o\.previous,'ts','pageviews',true\)/g) || []).length, 2);
});

function run(names, expr) {
  const sandbox = {};
  vm.createContext(sandbox);
  return vm.runInContext(names.map(slice).join('') + expr, sandbox);
}

test('sumSites adds purchases; a peer without the field (older version) counts as 0', () => {
  const site = (visitors, purchases) => ({ visitors, pageviews: visitors, avgDuration: 0, bounceRate: 0, purchases, timeseries: [] });
  const o = run(['sumSites'], 'sumSites(' + JSON.stringify([site(10, 2), site(5), site(1, 1)]) + ')');
  assert.equal(o.purchases, 3);
  assert.equal(o.visitors, 16);
});

test('before/after windows: B = the version capped at 28 days, A = equal length right before it', () => {
  const w = (a, b) => JSON.parse(JSON.stringify(run(['beforeAfter'], 'beforeAfter(' + JSON.stringify(a) + ',' + JSON.stringify(b) + ')')));
  assert.deepEqual(w('2026-10-10', '2026-10-12'), ['2026-10-07', '2026-10-09', '2026-10-10', '2026-10-12']);
  assert.deepEqual(w('2026-10-01', '2026-12-01'), ['2026-09-03', '2026-09-30', '2026-10-01', '2026-10-28']);
  assert.deepEqual(w('2026-10-01', '2026-10-01'), ['2026-09-30', '2026-09-30', '2026-10-01', '2026-10-01']);
});
