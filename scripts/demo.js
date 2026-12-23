'use strict';
// Separate loopback-only sample. Never opens a site's database.
const http = require('node:http');
const analytics = require('../src');
const siteId = 'demo';
const app = analytics({ siteId, dbPath: ':memory:' });
const fs = require('node:fs');
const ledger = require('../src/revenue').createLedger(app.store.db, siteId);
const returning = app.store.db.prepare('INSERT INTO returning_sessions VALUES (?,?,?,?)');
const now = Date.now();
const countries = ['US','GB','US','DE','FR','CA','LT','AU','JP','BR','US','IN'];
const sources = [['search','google.com'],['direct',null],['social','reddit.com'],['referral','github.com'],['search','bing.com']];
for (let day = 59; day >= 0; day--) {
  const events = [];
  const count = Math.round((340 - day * 3) * (1 + .26 * Math.cos(day * 2.4) + .17 * Math.sin(day)));
  for (let i = 0; i < count; i++) {
    const visitor = day + '-' + i;
    const [ref_class, ref_domain] = sources[(i * 7 % 13) % sources.length];
    const mobile = i % 3 === 0;
    const campaign = ref_domain && i % 2 ? {
      utm_source: ref_domain.split('.')[0], utm_medium: ref_class === 'search' ? 'cpc' : 'social',
      utm_campaign: ref_class === 'search' ? 'Studio search' : day < 14 ? 'Studio launch' : 'Early access',
    } : {};
    const base = { site_id: siteId, visitor, session_id: visitor, ref_class, ref_domain,
      country: countries[i % countries.length], tag: day < 14 ? 'v2' : 'v1',
      device: mobile ? 'Mobile' : 'Desktop', os: mobile ? 'iOS' : 'Windows',
      browser: mobile ? 'Safari' : 'Chrome', lang: 'en' };
    let ts = now - day * 86400000 - i * 12000 - 40000;
    function add(path, type = 'pageview', extra = {}) {
      events.push({ ...base, ts: ts++, path, type, ...extra });
    }
    const start = i % 7 ? '/' : '/blog/launch';
    if (i % 3) {
      // A portion of each week's sample visitors returns in later weeks.
      const week = Math.floor(day / 7);
      const first = i % 4 === 1 ? week + 1 : i % 4 === 2 ? week + 2 : week;
      returning.run(siteId, visitor, (i % 4 === 3 ? first : Math.floor(first / 3)) + '-' + i, ts);
    }
    add(start, 'pageview', campaign);
    add(start, 'duration', { value_int: 8000 + i * 191 % 90000 });
    if (i % 4 === 0) add(start, 'click', { x_pct: 47 + i % 7, y_pct: 25 + i % 5, viewport_w: mobile ? 390 : i % 8 ? 900 : 1440 });
    if (i % 5 < 3) {
      add('/pricing');
      add('/pricing', 'duration', { value_int: 11000 + i * 251 % 70000 });
    }
    if (i % 11 === 0) {
      add('/download');
      add('/download', 'download', { name: 'studio.zip' });
    }
    if (i % 5 === 0) {
      add('/checkout');
      add('/checkout', 'duration', { value_int: 35000 + i * 331 % 60000 });
      if (i % (day < 14 ? 3 : 4) === 0) {
        add('/purchase-success');
        const provider = ['stripe', 'paddle', 'lemonsqueezy'][(i + day) % 3];
        ledger.sale({ orderId: visitor, amountMinor: i % 4 ? 2900 : 7900,
          currency: i % 7 ? 'EUR' : 'USD', paidAt: ts,
          attribution: i % 17 ? { source: campaign.utm_source || ref_domain || 'Direct',
            medium: campaign.utm_medium, campaign: campaign.utm_campaign, tag: base.tag, sessionId: visitor } : null }, provider);
        if (i % 13 === 0 || (i % 19 === 0 && provider === 'stripe')) {
          ledger.adjustment({ orderId: visitor, amountMinor: 1900, adjustmentId: 'adj-' + visitor,
            type: i % 13 === 0 ? 'refund' : 'chargeback', currency: i % 7 ? 'EUR' : 'USD', occurredAt: ts }, provider);
        }
      }
    }
    if (i % 8 === 0) add('/docs');
  }
  app.store.insertEvents(events);
}
const server = http.createServer((req, res) => {
  const path = req.url.split('?')[0];
  if (req.method !== 'GET') return res.writeHead(405).end();
  if (path === '/_analytics') {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    const template = fs.readFileSync(require.resolve('../src/dashboard/index.html'), 'utf8');
    return res.end(template.replace('%TOKEN%', JSON.stringify(app.auth.makeSession()))
      .replace('%PEERS%', '[]').replace('%BASE%', '').replace('%PREVIEW%', '')
      .replace('%GEARCLASS%', 'hidden')
      .replace('<span class="brand">', '<span class="brand">Sample · '));
  }
  if (path === '/' || path === '/blog/launch') {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    return res.end(`<body style="text-align:center;margin:20vh auto;font:18px system-ui">
      <h1>Studio</h1><button>Download Studio</button>
      <script type="module">import {init} from '/gm-overlay.js';
      init(new URLSearchParams(location.search).get('gm-overlay'))</script>`);
  }
  if (!['/gm/world.svg', '/gm/payment-logos.svg', '/gm-overlay.js'].includes(path) && !path.startsWith('/gm/api/')) {
    return res.writeHead(404).end('Sample dashboard only');
  }
  app(req, res);
});
server.listen(Number(process.env.PORT || 4173), '127.0.0.1', () => {
  console.log('No passkey setup needed for this read-only sample.');
  console.log('Sample dashboard at http://127.0.0.1:' + server.address().port + '/_analytics');
});
