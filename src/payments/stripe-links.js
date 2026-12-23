'use strict';
const { digest, HISTORY } = require('../revenue');

// Run in the webhook transaction after recording any sales. Payment Links
// put client_reference_id on Checkout, not on subsequent billing objects.
// Each event fills a gap in the chain, then retries just that chain's join.
// No event below creates a sale or changes a paid amount.
function linkStripe(db, siteId, event) {
  const obj = event.data?.object;
  const ts = event.created * 1000;
  const now = Date.now(), cutoff = now - HISTORY;
  if (!obj || !Number.isSafeInteger(ts) || ts < cutoff || ts > now + 300000) return;

  const hash = value => digest(siteId, 'stripe', typeof value === 'string' ? value : value.id);
  function link(child, parent) {
    if (!child || !parent) return;
    db.prepare(`INSERT INTO stripe_links(site_id, child_hash, parent_hash, ts) VALUES (?,?,?,?)
      ON CONFLICT(site_id, child_hash) DO NOTHING`).run(siteId, hash(child), hash(parent), ts);
  }
  function checkoutToken(token) {
    return typeof token === 'string' && /^[a-f0-9]{48}$/.test(token) ? token : null;
  }

  let match, key;
  switch (event.type) {
    case 'checkout.session.completed':
    case 'checkout.session.async_payment_succeeded':
      if (obj.mode !== 'subscription' || !obj.subscription) return;
      link(obj.subscription, checkoutToken(obj.metadata?.meatlytics_id || obj.client_reference_id));
      link(obj.invoice, obj.subscription);
      match = 'sub';
      key = obj.subscription;
      break;
    case 'invoice.paid': {
      if (obj.status !== 'paid' || obj.paid_out_of_band) return;
      const details = obj.parent?.subscription_details || obj.subscription_details;
      // Some metadata-only snapshots omit subscription or invoice IDs.
      // Keep that chain local to this checkout, using the same hashed storage.
      const ref = checkoutToken(details?.metadata?.meatlytics_id);
      const subscription = details?.subscription || obj.subscription || (ref && 'subscription:' + ref);
      const invoice = obj.id || (ref && 'invoice:' + ref);
      if (!subscription || !invoice) return;
      link(subscription, ref);
      link(invoice, subscription);
      // A PaymentIntent can pay several invoices. Allocations identify a
      // payment but only the successful intent tells us how much it collected.
      link(obj.payment_intent, invoice); // pre-Basil
      for (const p of obj.payments?.data || []) {
        if (p.status === 'paid' && p.amount_paid > 0) link(p.payment?.payment_intent, invoice);
      }
      match = 'sub';
      key = subscription;
      break;
    }
    case 'invoice_payment.paid':
      if (obj.status !== 'paid' || !obj.payment?.payment_intent || !obj.invoice) return;
      match = 'pi';
      key = obj.payment.payment_intent;
      link(key, obj.invoice);
      break;
    case 'payment_intent.succeeded':
      if (obj.status !== 'succeeded') return;
      match = 'pi';
      key = obj.id;
      link(key, obj.invoice); // pre-Basil
      break;
    default: return;
  }

  // Only copied from the server's own unexpired checkout snapshot. Never
  // overwrite a direct attribution that was already present on the intent.
  db.prepare(`UPDATE sales AS s
    SET source=json_extract(c.attribution,'$.source'),
        medium=json_extract(c.attribution,'$.medium'),
        campaign=json_extract(c.attribution,'$.campaign'),
        tag=json_extract(c.attribution,'$.tag'),
        session_id=json_extract(c.attribution,'$.sessionId')
    FROM stripe_links pi
    JOIN stripe_links inv ON inv.site_id=pi.site_id AND inv.child_hash=pi.parent_hash
    JOIN stripe_links sub ON sub.site_id=pi.site_id AND sub.child_hash=inv.parent_hash
    JOIN checkout_context c ON c.site_id=pi.site_id AND c.provider='stripe' AND c.token_hash=sub.parent_hash
    WHERE pi.site_id=@siteId AND ${match}.child_hash=@key
      AND pi.ts>=@cutoff AND inv.ts>=@cutoff AND sub.ts>=@cutoff AND c.ts>=@cutoff
      AND s.site_id=pi.site_id AND s.provider='stripe' AND s.order_hash=pi.child_hash AND s.source IS NULL
  `).run({ siteId, key: hash(key), cutoff });
}

module.exports = { linkStripe };
