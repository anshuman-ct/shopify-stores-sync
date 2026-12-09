// One small adapter per kind of store data. Each says how to fetch it and what
// pairs records across stores; flatten + storeNeutral + diffEntries do the rest.
// Orders and customers are left out on purpose (not promotable, personal data).
import type { Entry } from "./metaobject-diff.ts";
import { flatten, gidsIn, storeNeutral } from "./flatten.ts";
import { gql, hasScope, listStores, paginate, resolveReferences } from "./stores.server.ts";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Node = Record<string, any>;

export type Resource = {
  id: string;
  label: string;
  matchedOn: string;
  /** Scope both stores need; without it Shopify hides the data or refuses the query. */
  scope: string | null;
  key: (node: Node) => string;
  /** Connection query taking `$after`, and its root field. */
  query?: string;
  root?: string;
  /** For data that isn't a top-level connection (shop metafields). */
  load?: (shop: string) => Promise<Node[]>;
  /** Extra query variables, worked out per compare. */
  variables?: () => Promise<Record<string, unknown>>;
  /** Part of the node to diff, when it's wrapped (discount nodes). */
  unwrap?: (node: Node) => unknown;
};

const METAFIELDS = `metafields(first: 30) { nodes { namespace key type value } }`;

// shortcut: page sizes keep each query under Shopify's 1000-point cost limit (products: 674),
// so big catalogs mean many requests; switch to bulkOperationRunQuery when that gets slow.
// shortcut: per product, only the first 20 media, 100 variants, 30 metafields and 10 variant metafields.
const PRODUCTS = `#graphql
  query CompareProducts($after: String) {
    products(first: 25, after: $after) {
      nodes {
        handle title descriptionHtml vendor productType status tags templateSuffix isGiftCard
        seo { title description }
        options { name position optionValues { name } }
        media(first: 20) { nodes { alt mediaContentType preview { image { url } } } }
        variants(first: 100) {
          nodes {
            title sku barcode price compareAtPrice taxable inventoryPolicy position
            selectedOptions { name value }
            inventoryItem { requiresShipping tracked measurement { weight { value unit } } }
            metafields(first: 10) { nodes { namespace key type value } }
          }
        }
        ${METAFIELDS}
      }
      pageInfo { hasNextPage endCursor }
    }
  }`;

// shortcut: manual collection membership is capped at 200 products per collection.
const COLLECTIONS = `#graphql
  query CompareCollections($after: String) {
    collections(first: 20, after: $after) {
      nodes {
        handle title descriptionHtml sortOrder templateSuffix
        seo { title description }
        image { url altText }
        ruleSet { appliedDisjunctively rules { column relation condition } }
        products(first: 200) { nodes { handle } }
        ${METAFIELDS}
      }
      pageInfo { hasNextPage endCursor }
    }
  }`;

const PAGES = `#graphql
  query ComparePages($after: String) {
    pages(first: 50, after: $after) {
      nodes { handle title body isPublished templateSuffix ${METAFIELDS} }
      pageInfo { hasNextPage endCursor }
    }
  }`;

const BLOGS = `#graphql
  query CompareBlogs($after: String) {
    blogs(first: 50, after: $after) {
      nodes { handle title commentPolicy templateSuffix ${METAFIELDS} }
      pageInfo { hasNextPage endCursor }
    }
  }`;

const ARTICLES = `#graphql
  query CompareArticles($after: String) {
    articles(first: 50, after: $after) {
      nodes {
        handle title body summary tags isPublished templateSuffix
        author { name }
        image { url altText }
        blog { handle }
        ${METAFIELDS}
      }
      pageInfo { hasNextPage endCursor }
    }
  }`;

// No resourceId: the url already names the target (/products/<handle>, ...), and some
// targets (customer account pages) can't be resolved to a handle, so their IDs always differ.
const MENU_ITEM = `title type url tags`;
const MENUS = `#graphql
  query CompareMenus($after: String) {
    menus(first: 50, after: $after) {
      nodes {
        handle title
        items { ${MENU_ITEM} items { ${MENU_ITEM} items { ${MENU_ITEM} } } }
      }
      pageInfo { hasNextPage endCursor }
    }
  }`;

const REDIRECTS = `#graphql
  query CompareRedirects($after: String) {
    urlRedirects(first: 250, after: $after) {
      nodes { path target }
      pageInfo { hasNextPage endCursor }
    }
  }`;

// shortcut: discount item lists (products/variants/collections) and markets are capped at 25 each, rollouts at 10.
const DISCOUNTS = `#graphql
  fragment CompareCombines on DiscountCombinesWith { orderDiscounts productDiscounts shippingDiscounts }
  # Eligibility. Customers are deliberately not synced: only how many, never who.
  fragment CompareContext on DiscountContext {
    __typename
    ... on DiscountBuyerSelectionAll { all }
    ... on DiscountCustomerSegments { segments { name query } }
    ... on DiscountCustomers { customers { __typename } }
    ... on DiscountMarkets { marketsCount markets(first: 25) { nodes { handle } } }
  }
  # Staged rollouts (API 2026-10+). Start/conclude timestamps are per-store events, so they're left out.
  fragment CompareRollout on Rollout { name status trafficAllocation schedule { activateAt concludeAt } treatments { split } }
  fragment CompareItems on DiscountItems {
    ... on AllDiscountItems { allItems }
    ... on DiscountProducts {
      products(first: 25) { nodes { handle } }
      productVariants(first: 25) { nodes { sku title product { handle } } }
    }
    ... on DiscountCollections { collections(first: 25) { nodes { handle } } }
  }
  fragment CompareGets on DiscountCustomerGets {
    value {
      __typename
      ... on DiscountPercentage { percentage }
      ... on DiscountAmount { amount { amount currencyCode } appliesOnEachItem }
      ... on DiscountOnQuantity {
        quantity { quantity }
        effect {
          __typename
          ... on DiscountPercentage { percentage }
          ... on DiscountAmount { amount { amount currencyCode } }
        }
      }
    }
    items { ...CompareItems }
    appliesOnOneTimePurchase
    appliesOnSubscription
  }
  fragment CompareBuys on DiscountCustomerBuys {
    value {
      __typename
      ... on DiscountQuantity { quantity }
      ... on DiscountPurchaseAmount { amount }
    }
    items { ...CompareItems }
  }
  fragment CompareMinimum on DiscountMinimumRequirement {
    __typename
    ... on DiscountMinimumQuantity { greaterThanOrEqualToQuantity }
    ... on DiscountMinimumSubtotal { greaterThanOrEqualToSubtotal { amount currencyCode } }
  }
  fragment CompareDestination on DiscountShippingDestinationSelection {
    __typename
    ... on DiscountCountryAll { allCountries }
    ... on DiscountCountries { countries includeRestOfWorld }
  }
  query CompareDiscounts($after: String, $rollouts: Boolean!) {
    discountNodes(first: 25, after: $after) {
      nodes {
        discount {
          __typename
          ... on DiscountCodeBasic {
            title status startsAt endsAt usageLimit appliesOncePerCustomer
            combinesWith { ...CompareCombines }
            context { ...CompareContext }
            rollouts(first: 10) @include(if: $rollouts) { nodes { ...CompareRollout } }
            codes(first: 10) { nodes { code } }
            customerGets { ...CompareGets }
            minimumRequirement { ...CompareMinimum }
          }
          ... on DiscountCodeBxgy {
            title status startsAt endsAt usageLimit usesPerOrderLimit appliesOncePerCustomer
            combinesWith { ...CompareCombines }
            context { ...CompareContext }
            rollouts(first: 10) @include(if: $rollouts) { nodes { ...CompareRollout } }
            codes(first: 10) { nodes { code } }
            customerBuys { ...CompareBuys }
            customerGets { ...CompareGets }
          }
          ... on DiscountCodeFreeShipping {
            title status startsAt endsAt usageLimit appliesOncePerCustomer
            combinesWith { ...CompareCombines }
            context { ...CompareContext }
            rollouts(first: 10) @include(if: $rollouts) { nodes { ...CompareRollout } }
            codes(first: 10) { nodes { code } }
            minimumRequirement { ...CompareMinimum }
            maximumShippingPrice { amount currencyCode }
            destinationSelection { ...CompareDestination }
          }
          ... on DiscountCodeApp {
            title status startsAt endsAt usageLimit appliesOncePerCustomer
            combinesWith { ...CompareCombines }
            context { ...CompareContext }
            rollouts(first: 10) @include(if: $rollouts) { nodes { ...CompareRollout } }
            codes(first: 10) { nodes { code } }
            appDiscountType { functionId title }
          }
          ... on DiscountAutomaticBasic {
            title status startsAt endsAt
            combinesWith { ...CompareCombines }
            context { ...CompareContext }
            rollouts(first: 10) @include(if: $rollouts) { nodes { ...CompareRollout } }
            customerGets { ...CompareGets }
            minimumRequirement { ...CompareMinimum }
          }
          ... on DiscountAutomaticBxgy {
            title status startsAt endsAt usesPerOrderLimit
            combinesWith { ...CompareCombines }
            context { ...CompareContext }
            rollouts(first: 10) @include(if: $rollouts) { nodes { ...CompareRollout } }
            customerBuys { ...CompareBuys }
            customerGets { ...CompareGets }
          }
          ... on DiscountAutomaticFreeShipping {
            title status startsAt endsAt
            combinesWith { ...CompareCombines }
            context { ...CompareContext }
            rollouts(first: 10) @include(if: $rollouts) { nodes { ...CompareRollout } }
            minimumRequirement { ...CompareMinimum }
            maximumShippingPrice { amount currencyCode }
            destinationSelection { ...CompareDestination }
          }
          ... on DiscountAutomaticApp {
            title status startsAt endsAt
            combinesWith { ...CompareCombines }
            context { ...CompareContext }
            rollouts(first: 10) @include(if: $rollouts) { nodes { ...CompareRollout } }
            appDiscountType { functionId title }
          }
        }
      }
      pageInfo { hasNextPage endCursor }
    }
  }`;

const SHOP_METAFIELDS = `#graphql
  query CompareShopMetafields {
    shop { metafields(first: 250) { nodes { namespace key type value } } }
  }`;

const byHandle = (n: Node) => n.handle;

/**
 * Adds each level's item order as `itemOrder` (the keys flatten gives the items, e.g. "Shop#2"),
 * since flatten pairs list items by title and loses their order. Reordering a menu then shows
 * as a diff, and apply can rebuild the menu in the right order.
 */
export function withItemOrder(node: Node): Node {
  if (!Array.isArray(node.items) || !node.items.length) return node;
  const seen = new Map<string, number>();
  const itemOrder = node.items.map((i: Node) => {
    const n = (seen.get(i.title) ?? 0) + 1;
    seen.set(i.title, n);
    return n > 1 ? `${i.title}#${n}` : i.title;
  });
  return { ...node, itemOrder, items: node.items.map(withItemOrder) };
}

export const RESOURCES: Resource[] = [
  { id: "products", label: "Products", matchedOn: "handle", scope: "read_products", query: PRODUCTS, root: "products", key: byHandle },
  { id: "collections", label: "Collections", matchedOn: "handle", scope: "read_products", query: COLLECTIONS, root: "collections", key: byHandle },
  { id: "pages", label: "Pages", matchedOn: "handle", scope: "read_content", query: PAGES, root: "pages", key: byHandle },
  { id: "blogs", label: "Blogs", matchedOn: "handle", scope: "read_content", query: BLOGS, root: "blogs", key: byHandle },
  {
    id: "articles",
    label: "Articles",
    scope: "read_content",
    matchedOn: "blog handle / article handle",
    query: ARTICLES,
    root: "articles",
    key: (n) => `${n.blog?.handle}/${n.handle}`,
  },
  {
    id: "menus",
    label: "Menus",
    matchedOn: "handle",
    scope: "read_online_store_navigation",
    query: MENUS,
    root: "menus",
    key: byHandle,
    unwrap: withItemOrder,
  },
  { id: "redirects", label: "URL redirects", matchedOn: "path", scope: "read_content", query: REDIRECTS, root: "urlRedirects", key: (n) => n.path },
  {
    id: "discounts",
    label: "Discounts",
    scope: "read_discounts",
    matchedOn: "code (code discounts) / title (automatic)",
    query: DISCOUNTS,
    root: "discountNodes",
    key: (n) => n.discount?.codes?.nodes?.[0]?.code ?? n.discount?.title,
    unwrap: (n) => n.discount,
    // Rollouts need read_rollouts; read them only once every store has it, so both sides of a compare match.
    variables: async () => ({ rollouts: (await Promise.all(listStores().map((s) => hasScope(s, "read_rollouts")))).every(Boolean) }),
  },
  {
    id: "shop-metafields",
    label: "Shop metafields",
    scope: null,
    matchedOn: "the shop",
    key: () => "shop",
    load: async (shop) => [(await gql<{ shop: Node }>(shop, SHOP_METAFIELDS, {})).shop],
  },
];

export async function fetchResource(shop: string, r: Resource): Promise<Entry[]> {
  const nodes = r.load ? await r.load(shop) : await paginate<Node>(shop, r.query!, (await r.variables?.()) ?? {}, r.root!);
  const raw = nodes.map((n) => ({ key: r.key(n) || null, fields: flatten(r.unwrap ? r.unwrap(n) : n) }));
  const labels = await resolveReferences(shop, raw.flatMap((e) => gidsIn(e.fields)));
  return raw.map((e) => ({ key: e.key, handle: e.key ?? "", fields: storeNeutral(e.fields, labels, shop) }));
}
