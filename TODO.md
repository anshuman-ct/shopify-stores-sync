# TODO

## Apply on merge: what's left

A merged "Promote …" PR can write **metaobject entries, definitions, pages, blogs, articles, URL redirects, shop metafields, menus, collections, products, discounts, customers and orders** (`app/lib/apply.server.ts`). Orders are only created, never changed. Gaps, each refused or noted in the apply report:

- [x] Definitions (metaobject definitions, metafield definitions incl. pinned/unpinned)
- [x] Pages, blogs, articles, URL redirects (not yet: article images, CDN file links in HTML)
- [x] Menus (not yet: links to metaobjects)
- [x] Collections, on the API 2026-10 `sources` model: rule conditions (incl. metafield and category rules), hand-picked products and variants, exclusions, sub-collections (not yet: images, shared sources)
- [x] Shop metafields
- [x] Products: options, variants, prices, SKUs, inventory item settings, category, SEO, metafields (not yet: media, variant images, swatches, stock levels, sales-channel publishing, bundles, combined listings, selling plans)
- [x] Discounts: code and automatic basic / BXGY / free shipping (not yet: app discounts, customer/segment/market eligibility, several codes, rollouts, removing a minimum requirement; usage counts start at zero)
- [x] Customers: details, tags, tax, multipass identifier, email/SMS/WhatsApp marketing consent, data sale opt-out, metafields, addresses created and updated on new and existing customers (not yet: payment methods, store credit, subscriptions; removed addresses are refused)
- [x] Orders: created with line items, prices, taxes, shipping, transactions, discount code, addresses, no emails, stock untouched (not yet: refunds, cancellations, fulfillment tracking)
- [ ] Media: carry the source store's file URLs in the PR (promoted records keep the target's details), then upload them with `originalSource`

**Scopes:** `write_orders` and `write_customers` were added for orders and customers: run
`shopify app deploy` and approve the new permissions on **every** store. Media will also need `read_files`/`write_files`.

## Read limits

Nested lists (variants, media, metafields, line items, addresses, discount items and codes, hand-picked products, ...) are read in full: a record's list that's cut off is paged through `node(id:)` (`completeLists` in `app/lib/resources.server.ts`). Left:

- [ ] Orders older than 60 days: add `read_all_orders` (needs Shopify's approval)
- [ ] Order fulfillments, transactions and refunds are plain lists, not pages: 250 each per order
- [ ] Sales on an order's agreements: 20 per agreement (agreements aren't Nodes, so they can't be paged)
- [ ] A product bundle component's variants, and a component type's variants: 10 each (inside list items that aren't Nodes)
- [ ] Product translations and market (contextual) prices: they take a locale or market argument, so reading them means looping over the store's languages and markets
- [ ] Stock levels are keyed by position, not location: adding a location shifts the keys
- [ ] Order and customer fields behind other scopes are read only once every store can read them. Added (no approval needed): `read_payment_terms`, `read_returns`, `read_store_credit_accounts`, `read_store_credit_account_transactions`, `read_customer_merge`. Still to request from Shopify (Dev Dashboard → Settings → Access requests), then add to `shopify.app.toml`:
  - [ ] `read_users`: staff on orders, refunds, returns, transactions and comments (Plus/Advanced stores only; Shopify Support enables it)
  - [ ] `read_own_subscription_contracts` and `read_customer_payment_methods`: line item contracts, customer subscriptions and payment methods ("Subscription APIs" request)
  - [ ] `read_payment_mandate`: an order's vaulted payment methods
  - [ ] `read_assigned_fulfillment_orders`, `read_merchant_managed_fulfillment_orders`, `read_third_party_fulfillment_orders`: fulfillment orders
  - Shopify Payments details on transactions: no scope is documented for them; they're read whenever stores allow it
- [ ] Records without a key, or sharing one, are dropped or collapsed (customers with no email/phone, automatic discounts with the same title): give them fallback keys
- [ ] Not snapshotted: files, themes, locations and stock levels, markets, shipping profiles, draft orders, gift cards, translations, policies, segments
- [ ] Big stores: one request per page per section, plus one per extra page of a nested list; bulk operations would be faster, but can't read lists whose items aren't Nodes (hand-picked products, discount codes, shipping lines, bundle components, publications)
- [ ] Snapshot size: one file per store; split it per section before it nears GitHub's 100 MB file limit

## Also deferred

- [ ] Baseline ("merge base"): save a snapshot so the compare shows only changes made since then,
      instead of long-standing per-store differences (vendors, pin order, Home page collection).
- [ ] `extract` / `plan` CLI commands from the team PDF, for GitHub Actions and a nightly drift check.
