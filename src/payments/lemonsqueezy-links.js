'use strict';
const { digest, HISTORY } = require('../revenue');

// Subscription invoices may omit checkout custom data. Link the two signed
// events in either order, inside the webhook transaction after ledger.sale().
function linkLemonSqueezy(db, siteId, event, entries) {
  const { meta, data } = event;
  const created = meta.event_name === 'subscription_created';
  if (!created && (meta.event_name !== 'subscription_payment_success' || !entries.length)) return;
  const id = created ? data?.id : data.attributes.subscription_id;
  if (!(typeof id === 'string' && id.trim() && id.length < 230) && !(Number.isSafeInteger(id) && id > 0)) return;
  const now = Date.now(), cutoff = now - HISTORY;
  const hash = value => digest(siteId, 'lemonsqueezy', value);
  const subscription = hash('subscriptions:' + id);
  if (created) {
    const token = meta.custom_data?.meatlytics_id;
    if (data.type !== 'subscriptions' || typeof token !== 'string' || !/^[a-f0-9]{48}$/.test(token)) return;
    const ts = Date.parse(data.attributes?.created_at);
    if (!Number.isSafeInteger(ts) || ts < cutoff || ts > now + 300000) return;
    // Unknown or expired metadata must not claim a subscription.
    db.prepare(`INSERT INTO lemonsqueezy_links(site_id, child_hash, parent_hash, ts)
      SELECT site_id, ?, token_hash, ? FROM checkout_context
      WHERE site_id=? AND provider='lemonsqueezy' AND token_hash=? AND ts>=?
      ON CONFLICT(site_id, child_hash) DO NOTHING`).run(subscription, ts, siteId, hash(token), cutoff);
  } else {
    const { orderId, paidAt } = entries[0];
    if (paidAt < cutoff) return;
    db.prepare(`INSERT INTO lemonsqueezy_links(site_id, child_hash, parent_hash, ts) VALUES (?,?,?,?)
      ON CONFLICT(site_id, child_hash) DO NOTHING`).run(siteId, hash(orderId), subscription, paidAt);
  }
  // Fill missing attribution only, never modify the order amount, payment
  // date, or a campaign already captured directly on the invoice.
  db.prepare(`UPDATE sales AS s
    SET source=json_extract(c.attribution,'$.source'),
        medium=json_extract(c.attribution,'$.medium'),
        campaign=json_extract(c.attribution,'$.campaign'),
        tag=json_extract(c.attribution,'$.tag'),
        session_id=json_extract(c.attribution,'$.sessionId')
    FROM lemonsqueezy_links inv
    JOIN lemonsqueezy_links sub ON sub.site_id=inv.site_id AND sub.child_hash=inv.parent_hash
    JOIN checkout_context c ON c.site_id=sub.site_id AND c.provider='lemonsqueezy' AND c.token_hash=sub.parent_hash
    WHERE inv.site_id=@siteId AND inv.parent_hash=@subscription
      AND inv.ts>=@cutoff AND sub.ts>=@cutoff AND c.ts>=@cutoff
      AND s.site_id=inv.site_id AND s.provider='lemonsqueezy' AND s.order_hash=inv.child_hash AND s.source IS NULL
  `).run({ siteId, subscription, cutoff });
}

module.exports = { linkLemonSqueezy };
