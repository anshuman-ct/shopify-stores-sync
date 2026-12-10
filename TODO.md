# TODO

## Next phase: apply the remaining data types on merge

A merged "Promote …" PR can write **metaobject entries, definitions, pages, blogs, articles, URL redirects, shop metafields, menus and collections**. Products, discounts, orders and customers are recorded in the snapshot only (orders and customers are never applied: they aren't promotable). Extend `app/lib/apply.server.ts`
(and `APPLY_SUPPORTED`) so the other sections on the compare page can be ticked and applied, in this order:

- [x] Definitions (metaobject definitions, metafield definitions incl. pinned/unpinned)
- [x] Pages, blogs, articles, URL redirects (not yet: article images, CDN file links in HTML)
- [x] Menus (not yet: links to metaobjects)
- [x] Collections (incl. manual product membership, smart-collection rules; not yet: images, metafield rules, 200+ products)
  - [ ] Move collection read/write from the deprecated `ruleSet` / `collectionAddProducts` to the `sources` model before the API version in use (2026-10) is retired
- [x] Shop metafields
- [ ] Products (variants, options, media, metafields)
- [ ] Discounts (skip app-created ones; usage counts don't carry over)

**Before starting:** add the write scopes to `shopify.app.toml`
(`write_metaobject_definitions`, `write_products`, `write_content`, `write_online_store_navigation`,
`write_discounts`, and `read_files`/`write_files` for media and file references), then
`shopify app deploy` and approve the new permissions on **both** stores.

## Also deferred

- [ ] Baseline ("merge base"): save a snapshot so the compare shows only changes made since then,
      instead of long-standing per-store differences (vendors, pin order, Home page collection).
- [ ] `extract` / `plan` CLI commands from the team PDF, for GitHub Actions and a nightly drift check.
