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
  const below = slice('renderOverview').match(/trafficChart\(\)[\s\S]*?<h3>Visitors<\/h3><canvas id="vs" height="220"><\/canvas>/g) || [];
  assert.match(slice('trafficChart'), /<canvas id="ts"/);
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

test('cards show visitors and pageviews per day; All sites adds them up', () => {
  const site = (v, p) => ({ visitors: 9, pageviews: 9, avgDuration: 0, bounceRate: 0, visitorsPerDay: v, pageviewsPerDay: p, timeseries: [] });
  const html = (datas) => run(['sumSites', 'num', 'perDay', 'pct', 'pctOrDash', 'fmtDur', 'card', 'delta', 'cards'],
    'cards(sumSites(' + JSON.stringify(datas) + '))');
  const both = html([site(1.24, 1000), site(2, 234.5)]);
  assert.match(both, /Visitors \/ day<\/div><div class="v">3\.2</);
  assert.match(both, /Pageviews \/ day<\/div><div class="v">1,234\.5</);
  // a peer on an older version sends no averages: unknown, not a low number
  assert.match(html([site(1, 1), site()]), /Visitors \/ day<\/div><div class="v">–</);
});

test('before/after windows: B = the version capped at 28 days, A = equal length right before it', () => {
  const w = (a, b) => JSON.parse(JSON.stringify(run(['beforeAfter'], 'beforeAfter(' + JSON.stringify(a) + ',' + JSON.stringify(b) + ')')));
  assert.deepEqual(w('2026-10-10', '2026-10-12'), ['2026-10-07', '2026-10-09', '2026-10-10', '2026-10-12']);
  assert.deepEqual(w('2026-10-01', '2026-12-01'), ['2026-09-03', '2026-09-30', '2026-10-01', '2026-10-28']);
  assert.deepEqual(w('2026-10-01', '2026-10-01'), ['2026-09-30', '2026-09-30', '2026-10-01', '2026-10-01']);
});

test('funnels tab: Goals details sits between the automatic funnels and the custom builder', () => {
  const src = slice('renderFunnels');
  assert.match(src, /id="autof"[\s\S]*<details class="panel[^"]*" id="goalf"[^>]*><summary>Goals<\/summary>[\s\S]*id="custf"/);
  assert.match(src, /call\('GET','\/_analytics\/api\/goals\?'\+qs\(\)\)/);
  // quirks mode: no two-letter ids in the funnels/goals code
  for (const m of (src + slice('drawGoals') + slice('goalRows')).matchAll(/id="([^"]*)"/g)) assert.ok(m[1].length > 2, m[1]);
});

const AUTO = [{ goal: 'purchase', label: 'Purchase' }, { goal: 'event:signup', label: 'signup' }, { goal: 'event:<b>', label: '<b>' }];
const EVENTS = [{ name: 'signup', sessions: 9 }, { name: '<b>', sessions: 4 }, { name: 'rare"x', sessions: 1 }];
const ticked = (html) => [...html.matchAll(/<input type="checkbox"[^>]*value="([^"]*)"([^>]*)>/g)].filter((m) => / checked/.test(m[2])).map((m) => m[1]);

test('goalRows: nothing saved ticks the event goals shown now; saved ticks exactly the saved list', () => {
  const auto = run(['esc', 'goalRows'], 'goalRows(' + JSON.stringify([EVENTS, [], AUTO]).slice(1, -1) + ')');
  assert.deepEqual(ticked(auto), ['signup', '&lt;b&gt;']);
  const saved = run(['esc', 'goalRows'], 'goalRows(' + JSON.stringify([EVENTS, ['rare"x'], AUTO]).slice(1, -1) + ')');
  assert.deepEqual(ticked(saved), ['rare&quot;x']);
});

test('goalRows: a ticked name missing from the listed events still gets a row', () => {
  const html = run(['esc', 'goalRows'], 'goalRows(' + JSON.stringify([EVENTS, ['signup', 'far'], AUTO]).slice(1, -1) + ')');
  assert.deepEqual(ticked(html), ['signup', 'far']);
  assert.strictEqual([...html.matchAll(/<input /g)].length, 4);
});

test('goalRows: event names are escaped, never raw markup', () => {
  const html = run(['esc', 'goalRows'], 'goalRows(' + JSON.stringify([EVENTS, [], AUTO]).slice(1, -1) + ')');
  assert.ok(!html.includes('<b>'));
  assert.ok(!html.includes('rare"x'));
  assert.match(html, /&lt;b&gt;/);
});

test('goalGaps: saved goals the automatic view has no funnel for, in saved order', () => {
  const gaps = run(['goalGaps'], 'goalGaps(' + JSON.stringify([['rare', 'signup', 'ghost'], AUTO]).slice(1, -1) + ')');
  assert.deepEqual(JSON.parse(JSON.stringify(gaps)), ['rare', 'ghost']);
});

test('funnels + goals code parses', () => {
  run(['esc', 'goalRows', 'goalGaps', 'drawGoals', 'renderFunnels'], '0');
});

test('overview distinguishes all conversions from the ordered path and escapes event labels', () => {
  const summary = goals => run(['esc', 'pct', 'num', 'goalSummary'], 'goalSummary(' + JSON.stringify(goals) + ')');
  const html = summary([{ label: '<signup>', sessions: 100, converted: 25, rate: .25,
    steps: [{ entered: 100 }, { step: '/<start>', entered: 55 }, { step: 'signup', entered: 20 }] }]);
  assert.match(html, /25.0%/);
  assert.match(html, /35 sessions/);
  assert.match(html, /&lt;signup&gt;/);
  assert.match(html, /&lt;start&gt;/);
  assert.match(summary([]), /custom funnel/);
});
