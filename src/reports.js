'use strict';
const { overview, revenue } = require('./queries');

const DAY = 86400000;
const HOUR = 3600000;

function lastPeriod(nowMs, cadence) {
  const end = new Date(nowMs);
  end.setUTCHours(0, 0, 0, 0);
  if (cadence === 'weekly') end.setUTCDate(end.getUTCDate() - (end.getUTCDay() + 6) % 7);
  const date = days => new Date(end.getTime() - days * DAY).toISOString().slice(0, 10);
  return { from: date(cadence === 'weekly' ? 7 : 1), to: date(1) };
}

function createReports(store, opts) {
  if (!opts.reports) return { stop() {}, async run() { return false; } };
  const { siteId } = opts;
  const { send, cadence = 'weekly', minVisitors, minOrders } = opts.reports;
  if (typeof send !== 'function' || !['daily', 'weekly'].includes(cadence))
    throw new TypeError('reports requires a send callback and daily or weekly cadence');
  for (const n of [minVisitors, minOrders]) {
    if (n !== undefined && (!Number.isSafeInteger(n) || n < 0))
      throw new TypeError('reports thresholds must be nonnegative integers');
  }

  const key = 'report:' + cadence + ':' + siteId;
  const lease = 'report-lease:' + cadence + ':' + siteId;
  // Two workers can start against one database. Claim a bounded delivery
  // window atomically, without holding the SQLite lock over an async send.
  const claim = store.db.transaction(to => {
    if (store.metaGet(key) >= to || Number(store.metaGet(lease)) > Date.now()) return false;
    const expires = Date.now() + HOUR;
    store.metaSet(lease, expires);
    return expires;
  });
  const release = store.db.transaction((expires, delivered) => {
    if (Number(store.metaGet(lease)) !== expires) return;
    if (delivered) store.metaSet(key, delivered);
    store.metaSet(lease, 0);
  });
  let stopped = false;
  let pending = false;
  async function run(nowMs = Date.now()) {
    const { from, to } = lastPeriod(nowMs, cadence);
    if (stopped || pending) return false;
    const expires = claim.immediate(to);
    if (!expires) return false;
    pending = true;
    let delivered;
    try {
      const range = { siteId, from, to };
      const { visitors, pageviews, sessions } = overview(store.db, range);
      // Only include aggregate counts and money, never referrers, IDs, paths
      // or campaign names supplied by visitors.
      const totals = revenue(store.db, range).map(({ currency, orders, revenueMinor, netMinor }) =>
        ({ currency, orders, revenueMinor, netMinor }));
      const orders = totals.reduce((sum, item) => sum + item.orders, 0);
      const alerts = [];
      if (visitors < minVisitors) alerts.push({ metric: 'visitors', value: visitors, minimum: minVisitors });
      if (orders < minOrders) alerts.push({ metric: 'orders', value: orders, minimum: minOrders });
      await send({ ...range, cadence, visitors, pageviews, sessions, orders, revenue: totals, alerts });
      delivered = to;
      return true;
    } finally {
      pending = false;
      release.immediate(expires, delivered);
    }
  }
  // Keep callback failures out of application logs (transport errors may
  // contain secrets). The next hourly tick will attempt delivery again.
  const tick = () => run().catch(() => console.error('[meatlytics] report delivery failed; will retry hourly'));
  const boot = setTimeout(tick, 0).unref();
  const hourly = setInterval(tick, HOUR).unref();
  function stop() {
    stopped = true;
    clearTimeout(boot);
    clearInterval(hourly);
  }
  return { run, stop };
}

module.exports = { createReports };
