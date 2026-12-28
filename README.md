# meatlytics

See where visitors drop off before a download, signup or purchase. Compare
releases and explore the paths people took, all on your own Node server.

![Meatlytics dashboard with sample traffic and goal conversions](docs/overview.png)

## Try the dashboard

From a checkout, run `npm ci` and `npm run demo`. Open the
[local demo](http://127.0.0.1:4173/_analytics). It uses 60 days of generated
events in memory. No account or tracker installation is needed. Settings and
writes are disabled. The sample resets when the process restarts.

Open **Explore funnels** to see how many sessions continued from pricing to
checkout. **Goal conversions** counts sessions that reached a goal by any route.
**Success visitors** counts each visitor once per day on success pages.
Open **Revenue** for confirmed orders by source and campaign.
Use **Compare** to check how the sample releases v1 and v2 performed.

## How it runs

One npm package, mounted as middleware on the Node server you already run.
Tracker, collector, storage and dashboard ship together. The tracker and
dashboard only request same-origin assets. Optional features include public
GitHub release counts, checkout references and a report callback you control.

[Connect Stripe, Paddle Billing or Lemon Squeezy](docs/payments.md) from the
dashboard. The existing same-origin tracker links supported checkouts to
campaigns and software releases without changes to your site's JavaScript.

```
tracker         3 KB gzip budget for each variant, including automatic checkout linking
dashboard      72 KB raw HTML budget, no framework, same-origin map and payment icons
dependencies    1                (better-sqlite3)
collect
throughput      ~139,000 req/s   measured on a laptop, sub-ms latency
```

## What it captures — automatically

Add one script tag. No configuration, no event wiring:

- **Pageviews** — including SPA route changes (History API)
- **Sessions, flows** — entry → path → exit chains with drop-off counts
- **Funnels** — an automatic funnel to every goal (purchase, download, your busiest custom events) from the paths converting sessions share, plus an ad-hoc builder for pages or custom events, all computed retroactively with no pre-registration
- **Purchases** — views of checkout/billing/donation success pages, auto-detected (or listed in Settings), as Success visitors in Overview
- **Click + mouse heatmaps** — rendered as an overlay on your live page, per viewport class (mobile/tablet/desktop)
- **Outbound links, file downloads, form submits** (form id only — never field values)
- **New users vs updates** — opt-in: GitHub release download counts against website download clicks, per release and per day, plus an estimate of active installs from updates and update checks, in the Downloads tab
- **Download conversions** — daily success rate (visitors who asked for a file ÷ visitors who saw the page), per page and per file, in the Downloads tab
- **Scroll depth, time on page** (visible time, not wall-clock)
- **Traffic sources** — referrer classification (search/social/direct) + UTM campaigns
- **Countries** — visitor country per date range + live world map, read at ingest from Cloudflare's `CF-IPCountry` edge header (no geo database, no external API, IP still never stored; deployments not behind Cloudflare record no country)
- **Daily averages** — visitors and pageviews per day for the selected range, in Overview. Quiet days count; days before the first retained event and after today do not. Today counts as a full day
- **Previous-period comparison** — range presets Day / Week / Month / 3M / Year, and a "vs previous" toggle that shows the change against the equal-length period before (this week vs last week) on every overview card and as a dashed overlay on the traffic chart. Raw events are kept 90 days, so a previous period older than that shows no data
- **Realtime** — who's on the site right now, with a pulsing world map

Custom events when you need precision:

```html
<script>window.gm=window.gm||function(){(gm.q=gm.q||[]).push(arguments)}</script>
```
```js
gm('pricing-viewed', { plan: 'pro' });
```

(The stub queues calls made before the tracker loads; drop it if you only call
`gm()` from user interactions.)

### Server-side conversions

The tracker only sees links whose href ends in a file extension. If your
download CTA goes through a redirect route (`/download/:app` → GitHub
releases), record it server-side instead — ad blockers, no-JS and middle-click
all still count:

```js
const analytics = require('meatlytics');
const track = analytics({ siteId: 'mysite', dbPath: '/var/lib/meatlytics/mysite.db' });
app.use(track);

app.get('/download/:app', async (req, res) => {
  track.track(req, { name: req.params.app });   // { type = 'download', name, path, props }
  res.redirect(302, await latestDmg(req.params.app));
});
```

It reuses the beacon's identity, bot filter and DNT rule, and attributes the
conversion to the same-origin `Referer` page — the page the visitor clicked
from, not the redirect route — so the Downloads tab reads as a per-page
conversion rate. A "download" means the visitor asked for the file; whether the
bytes landed isn't observable when the asset is hosted elsewhere.

### Revenue attribution

[Revenue](http://127.0.0.1:4173/_analytics#revenue) shows gross sales, order
count and average order value by currency. The source and campaign tables
describe the same orders. The linked order count shows how many payments
matched a visit. Expand a campaign to see its source and medium.
Select a date range by payment date (UTC) or filter by the landing page tag.

![Revenue dashboard with generated sales](docs/revenue.png)

Connect Stripe, Paddle Billing or Lemon Squeezy from **Revenue → Payment
integrations**. Copy your webhook URL into the provider dashboard and save the
signing secret in Meatlytics. The [no-code setup guide](docs/payments.md)
covers testing, replacing a secret, disconnecting, and backup of the private
`<dbPath>.payments.key` file. No restart is required.

**Automatic campaign credit.** On connected sites, the existing `/gm.js`
sends the landing page promptly. The server returns random references that
the tracker attaches to supported checkouts, including links added after
page load. This preserves existing reference fields and custom metadata.
Only signed provider events record payments and supported adjustments.
Dashboard **Test** verifies delivery without adding orders to Revenue.

| Provider | [Automatic checkout coverage](docs/payments.md#automatic-checkout-references) |
| --- | --- |
| Stripe | `buy.stripe.com` Payment Links, plus buy buttons and pricing tables when the reference is ready before initialization |
| Paddle Billing | `.paddle_button[data-items]` and global `Paddle.Checkout.open({ items })` for new transactions |
| Lemon Squeezy | `*.lemonsqueezy.com/checkout/buy/…` links and the global `LemonSqueezy.Url.Open` method for those links |

For custom checkout domains, private SDKs, unsupported widgets, pre-created
sessions or transactions, use the [server checkout helper](docs/payments.md#manual-checkout-integration).
Customers can always proceed before the tracker is ready. An order without
a matching visit appears under **Unattributed**. On existing Stripe
destinations, enable both `invoice.paid` and `invoice_payment.paid` for
[subscription matching](docs/payments.md#stripe).

**Other payment systems.** Use the manual hooks below when your own server
records a sale. Choose one recording path per order.

**1. Send the first pageview promptly.** If you use only manual hooks, add
`data-attribution` to the tracker script to send the landing page immediately.
Connected providers already trigger this behavior. It adds no cookie.

```html
<script defer src="/gm.js" data-attribution></script>
```

**2. Capture the visit when creating the order.** On the application server,
save the result with your pending order before sending the customer to checkout.
Here `track` is the middleware returned by `analytics(...)` and `orders` is
your own order store.

```js
const attribution = track.captureAttribution(req);
await orders.saveAttribution(order.id, attribution);
```

**3. Record payment once confirmed.** Run this inside your existing verified
payment handler. Read the order and amount from trusted server data. Do not
accept a browser-supplied amount, attribution object or success URL as proof
of payment. A payment webhook has the provider's network identity, so use the
saved context from checkout.

```js
const order = await orders.findById(paidOrderId);
if (order.status === 'paid') {
  track.recordSale({
    orderId: String(order.id),
    amountMinor: order.paidAmountMinor, // 2999 for EUR 29.99, 2999 for JPY 2999
    currency: order.currency,           // ISO code, e.g. EUR
    paidAt: new Date(order.paidAt).getTime(),
    attribution: order.attribution
  });
}
```

Use a stable opaque order ID (1–255 characters) and the original payment time
on every retry. The site and hashed ID identify one order. The first insert
returns true. Duplicates and payments older than 90 days return false. Sales
and their deduplication keys expire with the 90-day raw data window. Omitting
`paidAt` uses receipt time. Invalid amounts, currencies, IDs or future times
throw. Handle reporting errors separately from payment fulfillment. Apply
individual successful refunds with a stable adjustment ID per refund.

```js
track.recordRefund({
  orderId: String(order.id), adjustmentId: String(refund.id),
  amountMinor: refund.amountMinor, currency: order.currency,
  occurredAt: new Date(refund.createdAt).getTime(),
});
```

Net revenue deducts refunds and chargebacks from the original paid order.
Adjustments can arrive before payment. Repeated adjustment IDs count once.
Fees, foreign exchange and payouts are outside this report.

**How attribution works.** By default the first recorded pageview of the current
session supplies the UTM source, medium, campaign and tag. Source falls back
to the external referring domain. Direct means no external referrer or UTM
signal. A campaign without a source or referrer has an unknown source.
No matching visit yields null, which puts the paid order in Unattributed
if recorded. This can happen when tracking is blocked, excluded, delayed,
or the visitor changes network or browser. The existing session ends after
30 minutes of inactivity or at UTC midnight. A saved snapshot can still be
used after that point. Keep personal details out of campaign parameters.
Respect your tracking preferences when deciding whether to record unmatched sales.

The authenticated `GET /gm/api/revenue?from=YYYY-MM-DD&to=YYYY-MM-DD&tag=v1`
returns one entry per currency with `orders`, `revenueMinor` (gross),
`refundedMinor`, `chargebackMinor`, `netMinor`, `sources`, `campaigns`,
`providers` and `versions`. Each named campaign includes `channels` with
its source and medium. The Versions and Before / after views in Compare
show orders and net revenue in each currency. The tag is the credited
landing version. Success pages and custom events cannot backfill revenue.

**Conversion by visit date** groups visits that started in the chosen period.
It includes later paid orders that link to those sessions. A visitor counts
once per day per source. Paid visitors divided by visitors gives conversion
rate. Gross per visitor includes repeat orders. Unmatched sales contribute
only to the payment-date report. Use the authenticated
`GET /gm/api/acquisition?currency=EUR` with optional `from`, `to` and `tag`.

### Returning visitors and retention

Cross-session tracking is off by default. To enable it, use a synchronous
callback that reads a consented, opaque ID from your own server session.
Make the session available on the beacon and checkout routes before mounting
Meatlytics. Return null for everyone else. Never use an email or IP address.

```js
const track = analytics({
  siteId, dbPath,
  returningVisitor: req => req.session?.analyticsConsent ? req.session.analyticsId : null,
  attributionModel: 'lastNonDirect', // or 'first'
});
```

The callback links consented visits using a keyed digest stored locally.
`lastNonDirect` credits the most recent non-direct landing in the past
30 days, falling back to the latest direct visit. `first` credits the
earliest recorded landing in those 30 days. Without a linked visit, checkout
can still match the current anonymous session. The Retention tab groups
consenting visitors by the Monday of their first observed visit in the
retained history. Each of the next four columns shows the share returning
in that week. Incomplete weeks show a dash. Choose 3M to see more cohorts.
The report is site-wide and ignores release tags.

### Scheduled reports and threshold alerts

Pass a host delivery callback to opt in. This example logs locally. Supply
your own mail or notification transport to deliver the digest elsewhere.

```js
const track = analytics({
  siteId, dbPath,
  reports: {
    cadence: 'weekly', // or 'daily'
    minVisitors: 100, minOrders: 2,
    send: async digest => console.log(digest),
  },
});
```

On startup and hourly, the running process checks the latest completed UTC
day or Monday–Sunday week. A successful delivery is remembered in SQLite.
If delivery fails, throw or reject to allow a retry. The callback receives
site ID, dates, cadence, visitors, pageviews, sessions, orders, gross and
net totals per currency, and `alerts` for counts below either minimum.
Alerts are part of scheduled reports. No visitor IDs or campaign labels
are sent. `track.reports.run()` checks immediately. A stopped service skips
older missed periods and resumes with the latest completed one.

### Purchases (success page views)

A purchase is a visitor-day with a view of a success page, so a refresh on the
same day counts once. No site code is needed: any page whose last path segments
look like `purchase-success`, `billing-success.html`, `checkout/complete`,
`order-confirmed`, `payment_thanks` or `donate/thanks` counts (`-`, `_` or `/`
between the words, optional `.html`), and locale copies such as
`/ja/billing-success.html` count too. A download `/thank-you.html` does not.
If auto-detect picks the wrong pages, list your own under Settings > Purchase
pages (one path per line, empty = auto-detect); an entry also matches any path
that ends with it. `overview` returns `purchases` (current, `previous` and
`filtered`, plus one per `timeseries` day) and `purchasePaths`, the pages it
counted. It sees page views only: not refunds, not amounts, and not a buyer who
closes the tab before the success page loads. In hub mode a peer on an older
version that sends no `purchases` counts as 0.

### Automatic funnels

The Funnels tab opens with one funnel per goal, no builder needed: purchase,
download, then the custom events the most sessions fired (up to 4). The Goals
control in the Funnels tab (dashboard session only) lets you tick which custom
events get a funnel instead, up to 8; picked events replace the top 4, and
`Automatic` goes back to it. A goal, picked or not, needs 3 or more converting
sessions in the range; a picked one under that shows a one-line note. Its
steps are the pages and events that converting sessions hit before their first
goal hit, kept when at least 30% of them (and 2 or more) did, up to 3, in the
order they usually happen. A step is added only while that share of converting
sessions still walks the whole path, so two popular pages from different
visitors never form one. Every
session in the range is then walked through `All sessions -> steps -> goal`.
`converted` counts sessions that reached the goal by any route; `coverage` is
the share of those that followed the whole typical path, which is never all of
them. `GET /gm/api/autofunnels` returns the same data and takes `from`, `to`
and `tag`.

### New users vs updates (GitHub releases)

GitHub counts every fetch of a release installer, whether it came from your
website, an in-app updater or a link straight to GitHub. Your website counts
only the visitors it sent. Give meatlytics the repo and it subtracts one from
the other, release by release:

```js
analytics({
  siteId: 'mysite', dbPath: '...',
  github: 'GraphicMeat/MeatPad',                 // or the releases page URL
  // several products on one site: one entry each, joined to the event your
  // /download/:app route records with track()
  // github: [
  //   { repo: 'GraphicMeat/MeatPad',   site: 'download:meatpad' },
  //   { repo: 'GraphicMeat/PhotoBooks', site: 'download:photobooks' },
  // ],
});
```

Each stable release counts as "the latest" from its publish time until the
next one — the window in which your site sends people to it. Within that
window: `newUsers = min(site, github)` and `updates = github − newUsers`.
`updates` is everything the site did not send: in-app updaters and anyone who
went straight to GitHub. Drafts and prereleases (nightlies) are ignored.
Each release also carries `platforms` (its installer downloads by macOS,
Windows and Linux, from the file extension) and `perHour` (its GitHub downloads
over that window; `null` under an hour), and the dashboard shows both.

| Entry field | Meaning |
|---|---|
| `repo` | `owner/name` or a `github.com` URL |
| `site` | What counts as "asked for the app": `download` (default — every file-download event), `download:<name>` (e.g. a `track()` call) or `event:<name>` (a custom event). Pick one signal per product; counting two double-counts |
| `assets` | Regex of release files that count as installs. Default: `.dmg .exe .msi .deb .snap .rpm .AppImage`. Update-check files (`appcast.xml`, `latest.json`, `.sig`) never count |
| `feeds` | Regex of the update-check files your in-app updater fetches. Default: `appcast.xml` (Sparkle) and `latest.json` (Tauri) |

Both sides are estimates: GitHub counts fetches, the site counts visitor-days.
Read the split as a trend: a click on an old version's file is counted in the
window it happened in, while GitHub credits it to that old release. A release shows `null` site numbers (and `—` in the
dashboard) when its window opened before website tracking began or before the
90-day raw retention, because the site count would read low and make every
download look like an update.

**Daily series and active users.** GitHub's counters are lifetime totals, so the
server snapshots them every hour (and once shortly after boot) and stores the
growth per release per day (tables `gh_seen` and `gh_daily`). The first
snapshot is only a baseline: history starts that day (`since`), not with one
spike of every past download, and the baseline day itself is never shown as a
data day. A re-uploaded asset restarts its counter; that drop is clamped to 0.
For the requested `from`/`to`, each app returns `daily`
(`{date, installs, checks, site, newUsers, updates}`, split the same way per
day) and `range` (their sums). `active` holds two estimates of the installed
base:

- `byUpdates`, `release`: the largest `updates` among the 5 newest releases with
  website data. Every running install pulls each release once, so the
  best-adopted recent release is a floor, not a count.
- `checksPerDay`, `source`: update-check fetches (`feeds` files) a day, the mean
  over the complete days of the last week (`source: 'daily'`), or before there
  is one, the newest release open at least a day (`source: 'release'`). With
  default updater settings each running install checks about once a day.
  `null` when the repo publishes no feed file.

Each release row also carries `checks` and `checksPerDay` over its window
(`null` under a day). All of these count fetches, not people: a user with two
Macs counts twice, a disabled updater counts zero.

This is the one place the backend talks to a third party: it GETs public
release metadata from `api.github.com`, at most once an hour per repo, and only
when `github` is set. Nothing about your visitors is sent. `githubFetch` swaps
in your own `fetch` (proxy, token for a private repo, tests).

### Tags: compare a redesign against the old site

Label a version of the site with a tag and every event from those pages carries
it. Set it on the script tag:

```html
<script defer src="/gm.js" data-tag="redesign-2026-09"></script>
```

or, when the script tag is shared across templates, with a meta tag (the
tracker reads it once at load, so keep `defer` or put the meta first):

```html
<meta name="gm-tag" content="redesign-2026-09">
```

A tag is up to 64 characters of `A-Z a-z 0-9 . _ : -`. Anything else (and the
reserved word `none`) is stored as untagged. Pages without a tag send none.

**Every deploy as a version, automatically.** Have your deploy write the commit
into the service's environment and the server stamps it on every event whose
page set no tag, `track()` included:

```bash
MEATLYTICS_VERSION=${GITHUB_SHA}    # e.g. in the systemd EnvironmentFile your CI writes
```

or pass `version` in the options (`version: false` turns it off). A full
40-character SHA is shortened to 7. A page's own tag still wins, so a redesign
tag runs on top of deploy versions. Each deploy then shows up in the tag menus
(deploys under 50 visitors in a trailing "Small deploys" group) and as a row in
Compare's **Versions**, and A vs B opens on the two newest versions with 50+
visitors. Two things change once it's on: untagged
now means traffic from before the upgrade (so `a=untagged` and `?tag=none` stop
covering new data), and a tab left open across a deploy is counted as the new
version, because the server stamps the version it is running.

- **Filter:** every stats endpoint takes `?tag=`. Leave it out for all traffic,
  use `tag=none` for untagged traffic only, or pass a tag name for an exact match.
  The dashboard's tag menu applies it to every range view. Compare, Heatmaps and
  Realtime don't use it.
- **`GET /gm/api/tags`** lists each tag in the retained raw events (all time,
  so the last 90 days), newest first. Untagged traffic is always included as
  `tag: null`:

  ```json
  [
    { "tag": "redesign-2026-09", "visitors": 412, "pageviews": 1033, "first": "2026-09-10", "last": "2026-09-25" },
    { "tag": null, "visitors": 2210, "pageviews": 5120, "first": "2026-06-27", "last": "2026-09-10" }
  ]
  ```

- **`GET /gm/api/compare?a=<segment>&b=<segment>[&by=<propKey>]`** returns
  visitors, pageviews, sessions, bounce rate, engagement rate and the custom events of two
  segments side by side. A segment is one of:
  - `untagged`
  - `tag:<name>`
  - `date:YYYY-MM-DD..YYYY-MM-DD` (inclusive UTC days, any tag)

  Tag segments cover all retained data unless the request adds `from`/`to`.
  An event's `rate` is the visitors who fired it divided by the segment's
  visitors. Both counts are visitor-days, because the identity salt rotates
  daily. `by=<propKey>` splits each event by that prop, so `home_cta` becomes
  `home_cta:demo`, `home_cta:download` and so on. Events without the prop keep
  their bare name. A malformed segment returns `400 {"error": ...}`.
  Each segment also has `goals.download` and `goals.purchase`
  (`{uniques, rate}`: visitor-days with a download event, or a purchase page
  view, over segment visitors). The top-level `goals` array and every event row
  compare the two: `delta` (b.rate - a.rate), `lift` (delta / a.rate, `null`
  from 0) and `sig`, a two-proportion z-test at 95% that is `false` whenever
  either side has under 30 visitors.

- **`GET /gm/api/compare?all=1[&min=50][&by=<propKey>]`** compares every version
  at once: `untagged` first (left out when it has no traffic), then each tag,
  oldest first. Versions with fewer than `min` visitors (default 50, `0` = all)
  are left out and counted in `hidden`, because deploy auto-tags make many tiny
  ones. It returns `segments` (the per-segment stats above plus `first`/`last`
  day), and `rows`, where each event carries one `cells` entry (`count`,
  `uniques`, `rate`, `sig`) per segment in the same order, zero-filled when that
  version never fired it. Each goal and cell's `sig` is against the previous
  (older) segment returned.

The redesign workflow: ship the new site with `data-tag="redesign-2026-09"` and
fire the same CTA events on both versions (`gm('home_cta', { cta: 'demo' })`).
Then compare the old site with the new one:

```
GET /gm/api/compare?a=untagged&b=tag:redesign-2026-09&by=cta
```

```json
{
  "a": { "segment": "untagged", "visitors": 2210, "pageviews": 5120, "sessions": 2398, "bounceRate": 0.61,
         "engagementRate": 0.48,
         "events": [{ "name": "home_cta:demo", "count": 150, "uniques": 132, "rate": 0.0597 }], "...": "..." },
  "b": { "segment": "tag:redesign-2026-09", "visitors": 412, "...": "..." },
  "rows": [
    { "name": "home_cta:demo",
      "a": { "count": 150, "uniques": 132, "rate": 0.0597 },
      "b": { "count": 41, "uniques": 37, "rate": 0.0898 },
      "delta": 0.0301, "lift": 0.504, "sig": false }
  ],
  "goals": [{ "goal": "download", "label": "Download rate", "a": { "uniques": 98, "rate": 0.0443 },
              "b": { "uniques": 31, "rate": 0.0752 }, "delta": 0.0309, "lift": 0.698, "sig": true }, "..."]
}
```

`delta` is `b.rate - a.rate`, and rows are sorted by combined uniques. If the
old site never set a tag, compare date ranges on either side of the launch
instead: `a=date:2026-08-10..2026-09-09&b=date:2026-09-10..2026-10-09`. The
dashboard's **Compare** view (`/_analytics#compare`) opens on **Versions**:
one row per version, newest first, with download, purchase and top-event rates,
each with its change against the older version, coloured only when `sig`.
A row's **Before / after** button compares all traffic in that version's first
days (up to 28) with as many days before it, which is the honest answer on a
site that deploys often. **A vs B** picks two segments and leads with a verdict
per goal and event: better, worse or no clear change.

Tags live on raw events only, not in the daily rollups, so both sides of a
comparison must fall inside the 90-day raw retention. Events recorded with
`track()` carry the deploy version, never a page tag. With a page tag selected,
the Downloads rate therefore leaves out server-side downloads.

## Install

```
npm install meatlytics                          # once published to npm
npm install github:GraphicMeat/meatlytics       # straight from GitHub, no publish needed
```

The GitHub install works as soon as the repo is pushed — npm's `prepare`
lifecycle script builds `dist/` automatically after cloning.

For local development against a checkout on disk:

```json
{ "dependencies": { "meatlytics": "file:../analytics" } }
```

## Quickstart

```js
const express = require('express');
const analytics = require('meatlytics');

const app = express();

app.use(analytics({
  siteId: 'mysite',
  dbPath: '/var/lib/meatlytics/mysite.db',
}));

// ... your other routes ...
app.listen(3000);
```

Mount it **before** body parsers, static handlers, and catch-alls — it reads
`/gm/e`'s raw body itself and claims its own paths (`/gm.js`, `/gm/e`,
`/_analytics`, `/gm/api/*`), passing everything else through untouched.

Add one tag to every page you want tracked:

```html
<script defer src="/gm.js" data-site="mysite"></script>
```

`data-site` is optional — the tracker falls back to `location.hostname` — but
set it when the hostname doesn't match your `siteId` (local dev, staging,
multiple domains).

Human login is a WebAuthn passkey (Apple Passwords, 1Password, a platform
authenticator — anything supporting ES256/`alg:-7`), not a password. On a
fresh install there are no passkeys yet, so the first boot prints a one-time
setup link to the console:

```
[meatlytics] mysite: no passkey registered — open /_analytics?setup=<code> on the dashboard origin to register one
```

Open that link, name the passkey (defaults to "Owner"), and register it —
you're logged in immediately after. From then on `/_analytics` shows a plain
"Sign in with passkey" button. Add more passkeys (other devices) from the
settings pane (gear icon in the dashboard header) once you're signed in.

`apiKey` no longer needs to be set — it's minted once on first boot and
stored in the SQLite `meta` table, surviving restarts. Pass `apiKey` in
`opts` yourself only if you need to pin it (e.g. migrating an existing
deployment); when set this way it overrides the stored value and can't be
rotated from the dashboard.

**Direct login link:** `GET /_analytics/login?key=<apiKey>` — logs straight into the
dashboard (302 + session cookie), for bookmarks or internal dashboards. Same
brute-force throttle as passkey login. Treat the URL as a secret.

**Lost every passkey?** SSH into the box and run:

```
sqlite3 /var/lib/meatlytics/mysite.db "DELETE FROM passkeys;"
```

then restart the process — it boots with zero passkeys again and prints a
fresh setup link.

There's no Express dependency: the middleware is a plain `(req, res, next)`
handler over `node:http`, so it composes with Express, or any router with the
same middleware shape, or a bare `http.createServer`.

## Options

```js
analytics({
  siteId,             // required. identifies this site's rows in the DB
  dbPath,             // required. SQLite file path (directory created if missing, 0700;
                      //   the db + its -wal/-shm are forced to 0600 on every open — they
                      //   hold visitor data, the api key and the dashboard HMAC secret)
  apiKey,             // optional override. otherwise minted once and persisted in the DB
  peers,              // optional. [{ name, url, apiKey }] — see Hub mode
  respectDNT,         // optional, default false. if true, tracker no-ops when the browser signals Do Not Track
  version,            // optional. deploy version stamped on untagged events; default env MEATLYTICS_VERSION; false = off
  payments,           // optional. server overrides for dashboard-managed payment credentials
  clientIP,           // optional. req => visitor IP as determined by your trusted reverse proxy
  returningVisitor,   // optional. consented, opaque identity from the host
  attributionModel,   // optional. 'lastNonDirect' or 'first' for linked visits
  reports,            // optional. { send, cadence, minVisitors, minOrders }
  github,             // optional. GitHub releases to split new users from updates — see above
  githubFetch,        // optional. fetch implementation for `github` (proxy, auth, tests)
})
```

Middleware exposes tracking hooks plus `middleware.store` (the
SQLite-backed store) and `middleware.stop()` (stops collection, reports and background timers).

### Routes it mounts

| Route | Purpose | Auth |
|---|---|---|
| `GET /gm.js` | Tracker script, includes checkout linking on connected sites | public |
| `POST /gm/e` | Collect events. Eligible same-origin landing requests can receive opaque references in the `X-GM-Checkout` response header | public, rate-limited, always 204 |
| `GET /gm/payment-logos.svg` | Payment provider icons | public |
| `POST /gm/webhooks/:provider` | Configured payment provider | Provider signature |
| `GET /_analytics` | Dashboard | passkey login, HttpOnly session cookie |
| `GET /_analytics/login?key=` | Direct login link (magic link) via `apiKey` | throttled |
| `POST /_analytics/webauthn/auth-options` | Start a sign-in ceremony | public, throttled (409 if no passkeys yet) |
| `POST /_analytics/webauthn/authenticate` | Complete a sign-in ceremony | public, throttled |
| `POST /_analytics/webauthn/reg-options` | Start a passkey registration | session, or one-time setup code |
| `POST /_analytics/webauthn/register` | Complete a passkey registration | session, or one-time setup code |
| `GET /_analytics/api/passkeys` | List registered passkeys | dashboard session |
| `POST /_analytics/api/passkeys/rename` | Rename a passkey | dashboard session |
| `POST /_analytics/api/passkeys/delete` | Delete a passkey (refuses the last one) | dashboard session |
| `GET /_analytics/api/payments` | Connection status and revisions, no secrets | Dashboard session |
| `POST /_analytics/api/payments` | Connect, rotate or disconnect a dashboard-managed provider | Dashboard session, same-origin JSON |
| `GET /_analytics/api/key` | Read the current `apiKey` | dashboard session |
| `POST /_analytics/api/key/rotate` | Mint a new `apiKey` (400 if `opts.apiKey` overrides it) | dashboard session |
| `GET /_analytics/api/purchases` | Purchase pages override: `{paths, detected}` (`detected` = pages counted now) | dashboard session |
| `POST /_analytics/api/purchases` | Save the override (`{paths: [...]}`, empty = auto-detect) | dashboard session |
| `GET /_analytics/api/goals` | Funnel goals: `{goals, events}` (`events` = custom events in `from`/`to` by sessions, plus saved goals not seen) | dashboard session |
| `POST /_analytics/api/goals` | Save the picked goals (`{goals: [...]}`, max 8, empty = top 4 automatic) | dashboard session |
| `GET /gm-overlay.js` | Heatmap overlay module (lazy-loaded, dashboard preview only) | public |
| `GET /gm/api/overview` | Totals, bounce + engagement rate, purchases, timeseries; `?compare=prev` adds `previous` (same stats for the equal-length period before `from`) | Bearer `apiKey` or dashboard session |
| `GET /gm/api/pages` | Top pages | " |
| `GET /gm/api/revenue` | Gross, net, adjustments and orders per currency, source, campaign, provider and version | " |
| `GET /gm/api/payments` | Configured providers and last webhook delivery | " |
| `GET /gm/api/acquisition` | Visit-date conversion and gross revenue per visitor by source, requires currency | " |
| `GET /gm/api/retention` | Weekly return rates for linked visits | " |
| `GET /gm/api/sources` | Referrer classes, domains, campaigns | " |
| `GET /gm/api/flows` | Session path chains | " |
| `GET /gm/api/funnel` | Ad-hoc funnel: `?steps=/,/pricing,signup` | " |
| `GET /gm/api/autofunnels` | A funnel per goal (purchase, download, then the picked goals or else the top 4 custom events; each needs 3+ converting sessions): `[{goal, label, sessions, converted, rate, coverage, steps}]` | " |
| `GET /gm/api/heatmap` | Click/mouse density per page + viewport | " (or short-lived overlay token) |
| `GET /gm/api/realtime` | Active visitors, last 5 min | " |
| `GET /gm/api/events` | Custom event counts; `?by=prop` splits names into `name:value` (400 on a bad key) | " |
| `GET /gm/api/outbound` | Cross-origin link clicks: `[{host, path, count, uniques}]`, top 200 by count | " |
| `GET /gm/api/conversions` | Download success rate: daily counts, per page, per file | " |
| `GET /gm/api/releases` | New users vs updates per GitHub release, daily series for `from`/`to`, active-install estimates (needs `github`; ignores `tag`) | " |
| `GET /gm/api/countries` | Visitors per country | " |
| `GET /gm/api/platforms` | Browsers, OS, devices, languages | " |
| `GET /gm/api/tags` | Tags seen (all retained data) + untagged, with visitors/pageviews/first/last day | " |
| `GET /gm/api/compare` | Two segments side by side: `?a=untagged&b=tag:x[&by=prop]`, or every version: `?all=1[&min=50]` | " |
| `GET /gm/world.svg` | World map asset for the dashboard | public |
| `GET /gm/api/hub/overview` | All sites (local + peers) | " |

All stats endpoints take `?from=YYYY-MM-DD&to=YYYY-MM-DD` and an optional
`&tag=` (`none` = untagged only). `tags` ignores both. `compare` ignores `tag`
and applies `from`/`to` to tag segments only.

**Bounce vs engagement.** `bounceRate` is the share of sessions with exactly one
pageview, which counts a visitor who read for three minutes and then clicked
Download as a bounce. `overview` (and each `compare` segment) therefore also
returns `engagedSessions` and `engagementRate = engagedSessions / sessions`. A
session is engaged if it has 2 or more pageviews, or at least 10 s of visible
time (the summed `duration` events), or any `outbound`, `download`, `custom` or
`submit` event. Plain clicks, scrolls and mouse samples do not count. Sessions
are the same ones `bounceRate` divides by, under the same `tag` and excluded-path
filters, and the "All sites" view weights each peer by its sessions (peers on an
older version that do not send the field are left out, not counted as 0).

## Privacy

Default tracking and optional data flows

- **No cookies, no localStorage, no fingerprinting** for visitors. The only
  cookie is the dashboard owner's own login session, scoped to `/_analytics`
  (plus a signed `gm_owner` marker, see Owner exclusion below).
  (One localStorage exception: the self-exclusion flag below — an opt-out,
  never visitor data.)
- **Self-exclusion:** visit any page with `?gm-ignore=1` to stop counting
  that browser (yours), `?gm-ignore=0` to resume. Persisted in
  `localStorage.gm_ignore`. Do it once per browser/device you use.
- **Owner exclusion:** while you are logged in to the dashboard, your visits
  to the site are not counted, in the browser beacon or in `analytics.track()`.
  Login sets a signed, HttpOnly `gm_owner` cookie (site-wide, 7 days, same
  lifetime as the session) that the collector checks; opening the dashboard
  with a live session refreshes it. Visitors never get it.
- **Default daily identity:** `visitor = SHA256(dailySalt + ip + userAgent + siteId)`,
  truncated to 16 bytes. The salt rotates at UTC midnight and the old salt is
  discarded. Opt-in returning visitors also have a separate keyed digest.
- **Proxy identity:** if the first forwarded address is a proxy, use the
  `clientIP(req)` option to return the visitor address. Only trust a header
  when the proxy overwrites it and direct access to the origin is blocked.
- **Raw IP and user-agent never touch disk.** Used in memory for the hash and
  rate limiting, then gone. A session = same hash, <30 min gap.
- **Zero third-party requests** from the tracker and dashboard, enforced at
  build time: `scripts/build.js` fails if an external URL appears in either
  bundle. The one backend exception is opt-in: `github` GETs public release
  counts from `api.github.com` — nothing about your visitors is sent.
- **Retention:** raw events, sales, adjustments, checkout references and linked sessions are pruned after 90 days. Daily aggregates are retained.
- **Bots** filtered by user-agent at collect time, never stored.
- **Form tracking records the form's id — never its values.**

When enabled, payment integrations send an opaque provider-specific reference
through checkout and receive signed events. References can appear in
checkout URLs. Meatlytics keeps the associated campaign and visit details
on your server. Report delivery uses your callback.
Adapt site disclosures and consent controls to these optional data flows.

## Hub mode (multi-site dashboard)

Run meatlytics on several sites; make any one of them the hub. Its dashboard
gains a site switcher (Local / each peer / All sites) and pulls peer stats
**server-side** — peer API keys never reach the browser.

```js
app.use(analytics({
  siteId: 'graphicmeat',
  dbPath: '/var/lib/meatlytics/graphicmeat.db',
  peers: [
    { name: 'mailvault', url: 'https://mailvaultapp.com', apiKey: process.env.MAILVAULT_ANALYTICS_KEY },
  ],
}));
```

`peer.url` is the origin the peer's middleware is mounted on. A dead peer
returns `{ name, ok: false }` and never breaks the rest; peer requests time
out after 5 s. Peer and "All sites" views are overview-only — flows, funnels,
heatmaps, and realtime stay on each site's own dashboard. Setup is symmetric:
add a mirror `peers` entry on the other side to hub from there too.

## Serving behind nginx (static-page sites)

Pages served as static HTML by nginx, Node only running an API? meatlytics
must stay same-origin — the tracker posts to `/gm/e` with no CORS by design
(cross-origin analytics writes are deliberately not a feature). Proxy its
paths to the Node process in your existing server block:

```nginx
# Preserve the public origin for dashboard settings.
proxy_set_header Host $http_host;
proxy_set_header X-Forwarded-Proto $scheme;
# When nginx is the public edge, replace client-supplied forwarding headers.
# Behind a CDN, first configure real_ip for the trusted CDN addresses.
proxy_set_header X-Forwarded-For $remote_addr;
location = /gm.js         { proxy_pass http://127.0.0.1:3000; }
location = /gm-overlay.js { proxy_pass http://127.0.0.1:3000; }
location /gm/             { proxy_pass http://127.0.0.1:3000; }
location = /_analytics    { proxy_pass http://127.0.0.1:3000; }
location /_analytics/     { proxy_pass http://127.0.0.1:3000; }
```

Proxy the whole `/gm/` prefix — don't enumerate subpaths. An enumerated list
goes stale the moment an update adds an asset (e.g. `/gm/world.svg`), and with
an `/index.html` catch-all below it the failure is silent: the dashboard gets
your homepage instead of a 404. Keep these above any catch-all regex
locations. The script tag on the static pages stays a plain relative `/gm.js`.
Allow `/gm.js` to revalidate when a connection changes. Keep the public
`Host`, `Origin` and `X-GM-Checkout` headers intact. Forward the checkout
header on both the landing request and the HTTP 204 response, which must
remain uncached. See [payment deployment notes](docs/payments.md#storage-and-deployment).

**Deploying with `rsync --delete`?** Exclude the SQLite files (`analytics.db`,
`-wal`, `-shm`) and `analytics.db.payments.key` or every deploy silently wipes your history — and the
registered passkeys with it.

## How it stays fast

- The tracker batches events in memory and flushes with `navigator.sendBeacon`
  on tab hide or close and every 15 seconds. On connected sites it sends the
  first pageview via same-origin `fetch` to read checkout references.
- The collector writes ordinary batches to SQLite in a transaction every two
  seconds. When issuing checkout references it flushes pending events first
  so the landing visit is available immediately.
- The dashboard bundles styles, scripts and canvas charts in one HTML file.
  The map and payment icons load from the same origin.
- Rollups + pruning run in-process nightly. No cron, no workers, no queue —
  nothing to operate besides your existing Node process.

## Development

```
npm test          # node:test — unit + integration, no external services
npm run build     # builds both tracker variants and the dashboard, enforces size gates
npm run verify:attribution   # synthetic signed checkouts in a disposable database
```

Each tracker variant has a 3072-byte gzip limit. The dashboard HTML has a
72 KB raw limit. The dashboard uses payment provider brand marks from
[Simple Icons](https://github.com/simple-icons/simple-icons/tree/develop/icons).

## License

AGPL-3.0. Free to use, self-host, and modify. If you distribute a modified
version or offer it to others as a service, the AGPL requires you to publish
your modifications under the same license.

Need to embed meatlytics in a closed product without AGPL obligations?
Commercial licenses are available - open an issue or contact GraphicMeat.
