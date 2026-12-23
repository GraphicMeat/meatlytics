# Where Meatlytics fits

For small software teams running Node, the most useful question after a release is whether more visitors made it from the site to a download, signup or checkout. Meatlytics can answer that inside the app they already operate. Its strongest demonstration is a real path through a sample site, followed by a comparison between versions.

## What competitors sell

| Product | What a buyer sees first | What that means for Meatlytics |
| --- | --- | --- |
| [Onfus](https://onfus.com) | A funnel from visits to customers, optional revenue attribution and a 14-day trial. Its FAQ lists Solo from $9/month and Plus from $19/month. | Surface conversions alongside visits. Keep purchase-page views distinct from verified orders. A team looking for hosted revenue tracking has a reason to choose Onfus. |
| [Plausible](https://plausible.io/) | A single-page dashboard, lightweight tracking and a live demo. The site emphasizes privacy and EU hosting. | Make the first screen useful without configuring a report. Let developers run a sample before installing the tracker. |
| [Umami](https://umami.is/) | Web and product analytics together, connecting campaigns, usage and sales. | Lead with the specific workflow for shipping software. Show the common path to download, then compare versions by tag. |

These observations come from public product pages. Prices are advertised starting prices. No paid accounts or performance benchmarks were used.

## Product decisions

- **First visit.** Run the sample on loopback with an in-memory database. Try a week with and without the previous period, then open the purchase funnel.
- **Daily check.** Show visitors, views, time and engagement beside goal outcomes. A goal counts sessions reaching it. A common path covers only a subset of those sessions. A drop between steps suggests where to investigate, without implying a cause.
- **Release review.** Compare tags and check download requests against the optional GitHub release data. A file request does not prove installation.

## Functional comparison

| Decision | Meatlytics today | Where another product has an advantage |
| --- | --- | --- |
| Who operates it? | Embed in an existing Node process, with local SQLite and one runtime dependency. The dashboard and tracker ship together. | [Onfus](https://onfus.com) offers managed setup on platforms where the customer cannot run Node. |
| Which orders count? | The merchant's server records confirmed orders. A saved checkout snapshot survives delayed payment callbacks. Repeated notifications with the same order ID count once within retention. | [Plausible](https://plausible.io/docs/ecommerce-revenue-tracking) offers event-based revenue, currency conversion and revenue breakdowns by landing page, country and device. |
| Who gets credit? | The checkout session supplies the landing source by default. Opt-in linking adds first or last non-direct attribution across 30 days. Direct visits and unmatched orders remain separate. | [Umami](https://docs.umami.is/docs/attribution) offers first-click and last-click models for pages and events. [Onfus](https://onfus.com) offers optional cookie-based revenue attribution. Its public page doesn't specify its attribution window. |
| What changed after a release? | Compare deployment tags, inspect automatic goal paths, and compare website download requests with optional GitHub release counts. This is the strongest reason for a software publisher to pick Meatlytics. | [Umami](https://docs.umami.is/docs/revenue) covers a broader range of product investigations, including retention, replays, performance and error tracking. |
| What does setup cost the team? | Once the site serves `/gm.js`, an owner can connect a signed webhook and link [supported checkouts](payments.md#automatic-checkout-references) without editing the storefront. Server-created checkouts and custom domains need a manual integration. | [Umami](https://docs.umami.is/docs/revenue) supports revenue through HTML attributes or tracker calls, useful when a team can edit templates but cannot install middleware. |

The comparisons cover documented workflows. A feature absent from a competitor's public overview may still exist in its product.

## What changed after the comparison

The product now accepts signed Stripe, Paddle Billing and Lemon Squeezy events.
It automatically adds a provider-specific reference to supported Stripe
Payment Links, Paddle Billing launchers and Lemon Squeezy buy links.
Matching Stripe subscription payments depends on Checkout, invoice and
PaymentIntent events arriving within the 90-day reference window. When no
visit matches, the order still contributes to gross sales.
Gross, refunds and net revenue share the original order date. Source conversion
and gross per visitor use landing dates. Compare includes orders and net by
release. Consented traffic can be linked for attribution and weekly retention.
A host callback can deliver scheduled reports with threshold alerts.

Remaining gaps include managed onboarding, ad spend and return on ad spend,
payout reconciliation, currency conversion, and revenue per funnel step.
Lemon Squeezy is [winding down](https://docs.lemonsqueezy.com/migration) on
March 31, 2027, so this adapter supports existing stores during migration.
