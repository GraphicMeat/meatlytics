# Connect payments to traffic

Connect Stripe, Paddle Billing or Lemon Squeezy to see which sources,
campaigns and software releases generate paid orders. If your site already
serves the current same-origin `/gm.js`, [supported checkouts](#automatic-checkout-references)
need no JavaScript changes. Start with one provider in a sandbox.
Meatlytics records signed payment events. Your store still creates checkouts,
fulfills orders and handles refunds.

## Connect from the dashboard

On a deployed Meatlytics site with a public HTTPS address, an owner can
connect payments without editing code, setting environment variables or
restarting the server. Have the provider dashboard open in another tab.

![Payment integrations in the dashboard](payment-integrations.png)

1. Sign in to your site's dashboard. Open **Revenue → Payment integrations** or **Settings → Payment integrations**. Choose **Connect** beside the provider.
2. Select **Copy URL**. In the provider's account, create a webhook destination, paste the URL and subscribe to the events shown in Meatlytics. Use a dedicated destination for this store.
3. Save the destination. Enter its **signing secret** in Meatlytics. Use the instructions below for Lemon Squeezy, where you choose the secret yourself. Keep payment API keys out of this form.
4. Choose **Test** for a test destination, or **Live** for a production destination. Select **Save connection**. Saved connections initially show **Waiting for a signed event**.
5. Send an event in the provider account. Select **Refresh status** to check the latest signed delivery. A timestamp confirms receipt. Check Revenue separately for live orders. The provider may also send signed events that do not represent a payment.

| Provider | Where to create the destination | How to test |
| --- | --- | --- |
| [Stripe](https://docs.stripe.com/webhooks) | Workbench → Webhooks. Create a snapshot destination for your account. Reveal its signing secret beginning with `whsec_`. | Complete a sandbox checkout. |
| [Paddle Billing](https://developer.paddle.com/webhooks/about/notification-destinations/) | Events → Notifications → New destination → URL. Copy the destination secret beginning with `pdl_ntfset_`. | Use a simulation-enabled test destination. Run a `transaction.completed` simulation under Events → Simulations. |
| [Lemon Squeezy](https://docs.lemonsqueezy.com/guides/developer-guide/webhooks) | Settings → Webhooks → +. In Meatlytics choose **Generate and copy secret** and paste it into Lemon Squeezy before saving both forms. | [Simulate an order](https://docs.lemonsqueezy.com/help/webhooks/simulate-webhook-events) on a test order. |

**Dashboard test mode** verifies delivery and leaves the sales ledger unchanged.
When you're ready, create a live destination, choose **Manage**, select
**Live**, enter the live signing secret and select **Replace secret**. Use
platform events only for live Paddle destinations. Paddle simulation events
have the same shape as live events and must use a separate secret.

**Check attribution after going live.** Look for a new paid order under
**Revenue**. If the order appears under **Unattributed**, check whether
the checkout received a reference from the tracker. If the order is absent,
check webhook delivery, the selected events, the connection mode and the
date range. Connecting a provider does not import historical orders.

**Managing connections.** Replacing a secret takes effect immediately and
resets the last delivery time. **Disconnect** removes the saved credential
and stops accepting new deliveries. Revenue already recorded stays in
reports. Remove the destination in the provider account to stop retries.
A configuration supplied by the server takes precedence and is read-only
in the dashboard. Removing that override restores any previously saved
dashboard connection. The demo, API-only and proxy-mounted dashboards
show setup instructions only. Use your site's own signed-in dashboard to
make changes.

## Automatic checkout references

The tracker needs to run on the landing page and the page that opens
checkout. When a provider is connected, the tracker sends the first pageview
promptly to the same-origin `/gm/e` endpoint. The server returns a separate
random reference for each live or server-managed test connection. Dashboard
**Test** connections receive none. Meatlytics stores the source,
campaign, medium, release tag and credited session locally. Only the random
reference goes into checkout. A link click alone never records a sale.

| Checkout | How the tracker links a visit |
| --- | --- |
| Stripe [Payment Links](https://docs.stripe.com/payment-links/url-parameters) | Adds `client_reference_id` to `https://buy.stripe.com/…` when the field is free. |
| Stripe [buy buttons](https://docs.stripe.com/payment-links/buy-button) and [pricing tables](https://docs.stripe.com/payments/checkout/pricing-table) | Sets `client-reference-id` on the web component. The reference must be ready before the widget initializes. |
| Paddle Billing [HTML buttons](https://developer.paddle.com/paddle-js/about/html-data-attributes/) | Adds `meatlytics_id` to the JSON in `data-custom-data` on `.paddle_button[data-items]` launchers. |
| Paddle Billing [Paddle.js](https://developer.paddle.com/paddle-js/methods/paddle-checkout-open/) | Adds `customData.meatlytics_id` to calls to the global `Paddle.Checkout.open({ items })` for new transactions. |
| Lemon Squeezy [checkout links](https://docs.lemonsqueezy.com/help/checkout/passing-custom-data) and [Lemon.js](https://docs.lemonsqueezy.com/help/lemonjs/methods) | Adds `checkout[custom][meatlytics_id]` to `https://*.lemonsqueezy.com/checkout/buy/…` links, including those opened by the global `LemonSqueezy.Url.Open`. |

The tracker also handles supported links and launchers added after page
load. It preserves existing references and merchant fields. It does not
wait for a reference before letting a customer check out.

**When to use a [manual hook](#manual-checkout-integration).** Use one for
custom checkout domains, private or module-scoped SDKs, unsupported widgets,
or checkout sessions and transactions created by your server. Paddle
[hosted checkout URLs](https://developer.paddle.com/paddle-js/about/hosted-checkout/)
and links with `_ptxn` require metadata on the underlying transaction.
If the provider already uses the reference field, merge the Meatlytics
token into a separate supported metadata field when creating the checkout.
If customers can click before a reference arrives, pass the reference
server-side when a visit is available.

Tracking exclusions, blocked requests, a missing visit or an expired
reference can leave a payment unattributed. Supported signed live payments
still count. Dashboard **Test** verifies delivery only. To check campaign
credit with simulated orders, use a [separate server-managed sandbox](#verify-a-sandbox-sale).

## Storage and deployment

The first dashboard save creates a private key file named
`<dbPath>.payments.key` beside the SQLite database. Preserve it across
deployments. Back it up separately using owner-only access. The service
account needs permission to create the file in the database directory.
All workers serving that database need the same key. If the file is lost,
unreadable or incorrect, affected endpoints fail closed. Restore the matching
key and permissions to resume. Never publish or serve the database directory.
In-memory databases keep the key and settings only for the process lifetime.

Meatlytics encrypts dashboard credentials before saving them in SQLite.
The dashboard returns status and a revision identifier only. Do not log
request bodies on signing-secret or payment routes. When using a reverse
proxy, preserve the public Host, Origin and original protocol using
`X-Forwarded-Proto` so same-origin checks work.

Let browsers revalidate `/gm.js` after a connection changes. A page loaded
before a provider was connected needs a refresh. For automatic attribution,
pass `X-GM-Checkout: 1` through to `POST /gm/e` and preserve the
`X-GM-Checkout` response header on HTTP 204. Its JSON value contains only
provider names and random references. Honor `Cache-Control: no-store` on
these responses and keep the header out of proxy logs.

## Optional server-managed configuration

Mount Meatlytics before a JSON body parser. Use a separate database, signing secrets and site ID for test traffic. Set only the variables for providers you use. Each value is the destination's **webhook signing secret**. No payment API keys are needed.

| Provider | Environment variable | POST path on your public HTTPS origin |
| --- | --- | --- |
| Stripe | `MEATLYTICS_STRIPE_WEBHOOK_SECRET` | `/gm/webhooks/stripe` |
| Paddle Billing | `MEATLYTICS_PADDLE_WEBHOOK_SECRET` | `/gm/webhooks/paddle` |
| Lemon Squeezy | `MEATLYTICS_LEMONSQUEEZY_WEBHOOK_SECRET` | `/gm/webhooks/lemonsqueezy` |

```js
const analytics = require('meatlytics');
const track = analytics({
  siteId: 'shop',
  dbPath: '/var/lib/shop/analytics.db',
  payments: true,
});
app.use(track);
app.use(express.json());
```

`payments: true` loads the environment variables above and requires at least one secret. Omitting `payments` allows dashboard-managed connections. Unconfigured webhooks return 404. For sandbox testing, replace `true` with an object like this, using the sandbox database and site ID.

```js
payments: {
  stripe: { webhookSecret: process.env.STRIPE_TEST_SECRET, testMode: true },
  paddle: { webhookSecret: process.env.PADDLE_SANDBOX_SECRET, testMode: true },
  lemonsqueezy: { webhookSecret: process.env.LEMON_TEST_SECRET, testMode: true },
}
```

A secret string is shorthand for live configuration. Server-managed test mode writes simulated orders to the specified test database so you can verify reports end to end. Stripe and Lemon Squeezy events marked for the other mode are ignored. Paddle isolates environments by destination secret. The Paddle test flag labels the endpoint. Switching a flag does not delete previous orders or change the database.

Open **Revenue → Payment integrations** for endpoint URLs and the most recent accepted delivery. Register the URL with each provider and select the events below. Use a dedicated endpoint per store and site. Every supported signed payment sent there counts, including sales with no visit. The dashboard's last delivery time includes ignored event types, so confirm the order total too.

Forward the original body bytes and signature headers. A raw Buffer from earlier middleware also works. The limit is 1 MiB. Keep server time synchronized. Return codes are 200 for accepted, duplicate or ignored deliveries, 400 for invalid payloads, 401 for a bad signature, 404 for an inactive endpoint, 413 for a large payload, 500 for a storage failure and 503 for unavailable credentials.

## Manual checkout integration

For a checkout outside the automatic coverage above, call
`track.checkout(req, provider)` on the **visitor's request** before creating
the checkout. It returns provider fields containing a random reference,
or an empty object if no visit matched. Keep existing metadata and reserve
`meatlytics_id` for this integration. Never render a per-visitor token into
a shared cached page. The webhook handler already records the payment.

### Stripe

Create a [snapshot webhook destination](https://docs.stripe.com/webhooks) for `checkout.session.completed`, `checkout.session.async_payment_succeeded`, `payment_intent.succeeded`, `invoice.paid`, `invoice_payment.paid`, `refund.created`, `refund.updated` and `charge.dispute.closed`. If you already connected Stripe, check that both [invoice events](https://docs.stripe.com/api/events/types) are selected.

```js
// In the server handler, with your existing Checkout Session parameters.
const mode = params.mode; // 'payment' or 'subscription'
const fields = track.checkout(req, 'stripe', { mode });
const nested = mode === 'subscription' ? 'subscription_data' : 'payment_intent_data';
if (fields.metadata) {
  params.metadata = { ...params.metadata, ...fields.metadata };
  params[nested] = {
    ...params[nested],
    metadata: { ...params[nested]?.metadata, ...fields[nested].metadata },
  };
}
const session = await stripe.checkout.sessions.create(params);
```

For direct PaymentIntents merge `fields.metadata` into intent metadata.
For a manually constructed Payment Link, set `client_reference_id` to
`fields.metadata?.meatlytics_id` when available and only if the field is free.

**Subscriptions.** Stripe puts the Payment Link reference on Checkout.
Meatlytics links the Checkout Session to its subscription, the subscription
to a paid invoice and the [invoice payment](https://docs.stripe.com/api/invoice-payment/object)
to a successful PaymentIntent. It can also read [subscription metadata](https://docs.stripe.com/metadata)
on the invoice. The events can arrive in any order. A later match can fill in
missing attribution while the original checkout reference and links are
retained for 90 days. A successful PaymentIntent supplies the amount collected
once, even when it pays several invoices. Payments without a
match, including renewals after the reference expires, remain unattributed.

Free sessions, setup events and offline invoices are excluded. Refunds count
on success, disputes on final loss. Legacy payments with no PaymentIntent
are outside this integration.

### Paddle Billing

Use a [notification destination](https://developer.paddle.com/webhooks/about/signature-verification/) subscribed to `transaction.completed`, `adjustment.created` and `adjustment.updated`.

```js
// Merge into the body of the Paddle API transaction creation request.
const fields = track.checkout(req, 'paddle');
body.custom_data = { ...body.custom_data, ...fields.custom_data };
```

For Paddle.js, return the merged object from your checkout handler and pass it as `customData` to `Paddle.Checkout.open`. Paddle [copies custom data](https://developer.paddle.com/build/transactions/custom-data/) to related subscription transactions. Completed transactions use the grand total after credits, with the latest capture time when supplied. [Approved adjustments](https://developer.paddle.com/build/transactions/create-transaction-adjustments/) include cash refunds, chargebacks, chargeback warnings and their reversals. The five-second signature window requires accurate server time.

### Lemon Squeezy

For existing stores, [Lemon Squeezy ends transaction processing on March 31, 2027](https://docs.lemonsqueezy.com/migration). Plan the migration before that date.

Register a [signed webhook](https://docs.lemonsqueezy.com/help/webhooks/signing-requests) for `order_created`, `order_refunded`, `subscription_created`, `subscription_payment_success` and `subscription_payment_refunded`.

Include `subscription_created` so renewal invoices that omit checkout custom
data can inherit the original campaign. The join uses a hashed subscription
ID and works in either delivery order within the 90-day retention window.

```js
// Merge into data.attributes of a JSON:API checkout creation request.
const fields = track.checkout(req, 'lemonsqueezy');
const attrs = body.data.attributes;
attrs.checkout_data ??= {};
attrs.checkout_data.custom = {
  ...attrs.checkout_data.custom, ...fields.checkout_data?.custom,
};
```

For hosted checkouts use [checkout custom data](https://docs.lemonsqueezy.com/help/checkout/passing-custom-data) with `checkout[custom][meatlytics_id]` set to the returned token when present. The first subscription charge comes from the order event. Renewals and paid updates use invoice IDs. The largest cumulative refund per order or invoice wins. No dispute outcome is inferred. Amounts use the [order currency and total in cents](https://docs.lemonsqueezy.com/api/orders/the-order-object), normalized to currency minor units.

## Verify a sandbox sale

1. Visit your site outside the dashboard owner session with `?utm_source=news&utm_medium=email&utm_campaign=launch`. Start checkout after the landing beacon reaches your server.
2. Complete a sandbox payment. Refresh Revenue. Check the right provider, currency, campaign and one additional paid order. A dashboard-generated test webhook without checkout metadata can only verify receipt.
3. Resend the same event. The order total must stay the same. Issue a sandbox partial refund. Gross should remain unchanged and net should decrease for the original payment date.
4. Switch to a separate live destination, secret and database. Do not send the same payment through both the manual recording hook and provider integration. Their order namespaces are independent.

The integration discards raw bodies, customer details and original order IDs. Server-managed secrets stay in server configuration. Dashboard credentials are encrypted as described above. The database keeps hashed order and adjustment IDs, amounts, attribution snapshots and hashed checkout references for 90 days. Renewals without a valid reference count as unattributed. Net is gross less refunds and chargebacks, before taxes or processing fees are separately accounted for. It does not represent a bank payout. Existing purchase page visits cannot reconstruct past payments.

The dashboard uses provider brand marks from [Simple Icons](https://github.com/simple-icons/simple-icons/tree/develop/icons).
