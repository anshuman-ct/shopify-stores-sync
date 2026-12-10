// One small adapter per kind of store data. Each says how to fetch it and what
// pairs records across stores; flatten + storeNeutral + diffEntries do the rest.
// Orders and customers are snapshotted but never applied: they aren't promotable between stores.
import type { Entry } from "./metaobject-diff.ts";
import { flatten, gidsIn, storeNeutral } from "./flatten.ts";
import { detailsOf } from "./snapshot.ts";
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
  /** What to diff, when the record is wrapped (discount nodes). */
  unwrap?: (node: Node) => unknown;
};

const METAFIELDS = `metafields(first: 30) { nodes { id legacyResourceId namespace key type value createdAt updatedAt } }`;

// shortcut: page sizes keep each query under Shopify's 1000-point cost limit (products: 918 at 4 per page, with publications and selling plans),
// so big catalogs mean many requests; switch to bulkOperationRunQuery when that gets slow.
// shortcut: per product, only the first 20 media, 100 variants, 30 metafields and 10 variant metafields; one image per variant.
// shortcut: per product, only the first 50 collections and combined-listing children, 30 bundle components, 20 bundle parents,
// publications and events, and 10 selling plan groups of 10 plans each.
// Every Product field is read except deprecated ones and those that need an argument (translations, contextualPricing,
// publishedInContext, publishedOnPublication, inCollection, variantsInCollection, metafield, restrictedForResource),
// and the pagination cursor. IDs and timestamps go to each record's details, not its compared fields.
// shortcut: shipping profiles need read_shipping, which the app doesn't have.
const PRODUCTS = `#graphql
  query CompareProducts($after: String, $publications: Boolean!, $sellingPlans: Boolean!) {
    products(first: 4, after: $after) {
      nodes {
        id legacyResourceId createdAt updatedAt publishedAt
        handle title description descriptionHtml vendor productType status tags templateSuffix isGiftCard
        giftCardTemplateSuffix requiresSellingPlan combinedListingRole onlineStoreUrl onlineStorePreviewUrl
        hasOnlyDefaultVariant hasOutOfStockVariants hasVariantsThatRequiresComponents totalInventory tracksInventory
        category { id name fullName isArchived level }
        seo { title description }
        giftCardSettings { crossCurrencyRedeemable issuanceCurrency }
        priceRangeV2 { minVariantPrice { amount currencyCode } maxVariantPrice { amount currencyCode } }
        compareAtPriceRange { minVariantCompareAtPrice { amount currencyCode } maxVariantCompareAtPrice { amount currencyCode } }
        mediaCount { count precision }
        variantsCount { count precision }
        productComponentsCount { count precision }
        options {
          id createdAt name position values linkedMetafield { namespace key }
          optionValues { id name linkedMetafieldValue swatch { color image { id image { id url } } } }
        }
        featuredMedia { id createdAt alt mediaContentType preview { image { id url } } }
        media(first: 20) { nodes { id createdAt alt mediaContentType status preview { image { id url } } } }
        collections(first: 50) { nodes { id handle } }
        bundleComponents(first: 30) {
          nodes {
            componentProduct { id handle }
            quantity
            quantityOption { name values { name quantity } }
            optionSelections { componentOption { id name } parentOption { id name } values { value selectionStatus } }
          }
        }
        bundleConsolidatedOptions { name selections { value components { value } } }
        productComponents(first: 20) { nodes { product { id handle } componentVariantsCount { count } nonComponentVariantsCount { count } } }
        productParents(first: 20) { nodes { id handle } }
        combinedListing { parentProduct { id handle } combinedListingChildren(first: 50) { nodes { createdAt product { id handle } parentVariant { id title } } } }
        feedback { summary details { app { id title } state messages { field message } } }
        events(first: 20) { nodes { id createdAt action message appTitle attributeToApp attributeToUser criticalAlert } }
        availablePublicationsCount @include(if: $publications) { count precision }
        resourcePublicationsCount @include(if: $publications) { count precision }
        resourcePublicationsV2(first: 20, onlyPublished: false) @include(if: $publications) {
          nodes { isPublished publishDate publication { id catalog { id title } } }
        }
        unpublishedPublications(first: 20) @include(if: $publications) { nodes { id catalog { id title } } }
        sellingPlanGroupsCount @include(if: $sellingPlans) { count precision }
        sellingPlanGroups(first: 10) @include(if: $sellingPlans) {
          nodes {
            id createdAt name merchantCode description summary options position appId
            sellingPlans(first: 10) {
              nodes {
                id createdAt name description options position category
                inventoryPolicy { reserve }
                billingPolicy {
                  __typename
                  ... on SellingPlanRecurringBillingPolicy { createdAt interval intervalCount minCycles maxCycles }
                  ... on SellingPlanFixedBillingPolicy { remainingBalanceChargeTrigger remainingBalanceChargeTimeAfterCheckout }
                }
                deliveryPolicy {
                  __typename
                  ... on SellingPlanRecurringDeliveryPolicy { createdAt interval intervalCount intent cutoff }
                  ... on SellingPlanFixedDeliveryPolicy { fulfillmentTrigger fixedIntent: intent cutoff }
                }
                pricingPolicies {
                  __typename
                  ... on SellingPlanFixedPricingPolicy {
                    createdAt adjustmentType
                    adjustmentValue { __typename ... on MoneyV2 { amount currencyCode } ... on SellingPlanPricingPolicyPercentageValue { percentage } }
                  }
                  ... on SellingPlanRecurringPricingPolicy {
                    createdAt adjustmentType afterCycle
                    adjustmentValue { __typename ... on MoneyV2 { amount currencyCode } ... on SellingPlanPricingPolicyPercentageValue { percentage } }
                  }
                }
              }
            }
          }
        }
        variants(first: 100) {
          nodes {
            id legacyResourceId createdAt updatedAt title sku barcode price compareAtPrice taxable inventoryPolicy position requiresComponents
            showUnitPrice unitPriceMeasurement { measuredType quantityUnit quantityValue referenceUnit referenceValue }
            selectedOptions { name value }
            media(first: 1) { nodes { id createdAt alt preview { image { id url } } } }
            inventoryItem {
              id legacyResourceId createdAt updatedAt requiresShipping tracked measurement { id weight { value unit } }
              countryCodeOfOrigin provinceCodeOfOrigin harmonizedSystemCode unitCost { amount currencyCode }
            }
            metafields(first: 10) { nodes { id legacyResourceId namespace key type value createdAt updatedAt } }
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
        id legacyResourceId createdAt updatedAt handle title descriptionHtml sortOrder templateSuffix
        seo { title description }
        image { id url altText }
        ruleSet { appliedDisjunctively rules { column relation condition } }
        products(first: 200) { nodes { id handle } }
        ${METAFIELDS}
      }
      pageInfo { hasNextPage endCursor }
    }
  }`;

const PAGES = `#graphql
  query ComparePages($after: String) {
    pages(first: 50, after: $after) {
      nodes { id createdAt updatedAt publishedAt handle title body isPublished templateSuffix ${METAFIELDS} }
      pageInfo { hasNextPage endCursor }
    }
  }`;

const BLOGS = `#graphql
  query CompareBlogs($after: String) {
    blogs(first: 50, after: $after) {
      nodes { id createdAt updatedAt handle title commentPolicy templateSuffix ${METAFIELDS} }
      pageInfo { hasNextPage endCursor }
    }
  }`;

const ARTICLES = `#graphql
  query CompareArticles($after: String) {
    articles(first: 50, after: $after) {
      nodes {
        id createdAt updatedAt publishedAt handle title body summary tags isPublished templateSuffix
        author { name }
        image { id url altText }
        blog { id handle }
        ${METAFIELDS}
      }
      pageInfo { hasNextPage endCursor }
    }
  }`;

// No resourceId: the url already names the target (/products/<handle>, ...), and some
// targets (customer account pages) can't be resolved to a handle, so their IDs always differ.
const MENU_ITEM = `id title type url tags`;
const MENUS = `#graphql
  query CompareMenus($after: String) {
    menus(first: 50, after: $after) {
      nodes {
        id createdAt handle title
        items { ${MENU_ITEM} items { ${MENU_ITEM} items { ${MENU_ITEM} } } }
      }
      pageInfo { hasNextPage endCursor }
    }
  }`;

const REDIRECTS = `#graphql
  query CompareRedirects($after: String) {
    urlRedirects(first: 250, after: $after) {
      nodes { id createdAt path target }
      pageInfo { hasNextPage endCursor }
    }
  }`;

// shortcut: discount item lists (products/variants/collections), markets and metafields are capped at 25 each, codes and rollouts at 10.
// status is left out: Shopify derives it from startsAt/endsAt, so it would change with no edit.
// Automatic discounts alias recurringCycleLimit: it's Int! there and Int on code discounts, and one response name can't have both.
const DISCOUNTS = `#graphql
  fragment CompareCombines on DiscountCombinesWith { orderDiscounts productDiscounts shippingDiscounts productDiscountsWithTagsOnSameCartLine }
  # Eligibility. Which customers is recorded by ID only; the customers section holds who they are.
  fragment CompareContext on DiscountContext {
    __typename
    ... on DiscountBuyerSelectionAll { all }
    ... on DiscountCustomerSegments { segments { id name query } }
    ... on DiscountCustomers { customers { __typename id } }
    ... on DiscountMarkets { marketsCount markets(first: 25) { nodes { id handle } } }
  }
  # Staged rollouts (API 2026-10+).
  fragment CompareRollout on Rollout { id createdAt updatedAt name status trafficAllocation schedule { activateAt concludeAt } treatments { id split } }
  fragment CompareItems on DiscountItems {
    ... on AllDiscountItems { allItems }
    ... on DiscountProducts {
      products(first: 25) { nodes { id handle } }
      productVariants(first: 25) { nodes { id sku title product { id handle } } }
    }
    ... on DiscountCollections { collections(first: 25) { nodes { id handle } } }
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
    isOneTimePurchase
    isSubscription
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
        id createdAt
        # Custom metafields, and an app discount's function settings when its namespace is readable.
        metafields(first: 25) { nodes { id legacyResourceId namespace key type value createdAt updatedAt } }
        discount {
          __typename
          ... on DiscountCodeBasic {
            createdAt updatedAt title tags startsAt endsAt usageLimit appliesOncePerCustomer recurringCycleLimit
            combinesWith { ...CompareCombines }
            context { ...CompareContext }
            rollouts(first: 10) @include(if: $rollouts) { nodes { ...CompareRollout } }
            codes(first: 10) { nodes { id createdAt code } }
            codesCount { count }
            customerGets { ...CompareGets }
            minimumRequirement { ...CompareMinimum }
          }
          ... on DiscountCodeBxgy {
            createdAt updatedAt title tags startsAt endsAt usageLimit usesPerOrderLimit appliesOncePerCustomer
            combinesWith { ...CompareCombines }
            context { ...CompareContext }
            rollouts(first: 10) @include(if: $rollouts) { nodes { ...CompareRollout } }
            codes(first: 10) { nodes { id createdAt code } }
            codesCount { count }
            customerBuys { ...CompareBuys }
            customerGets { ...CompareGets }
          }
          ... on DiscountCodeFreeShipping {
            createdAt updatedAt title tags startsAt endsAt usageLimit appliesOncePerCustomer recurringCycleLimit appliesOnOneTimePurchase appliesOnSubscription
            combinesWith { ...CompareCombines }
            context { ...CompareContext }
            rollouts(first: 10) @include(if: $rollouts) { nodes { ...CompareRollout } }
            codes(first: 10) { nodes { id createdAt code } }
            codesCount { count }
            minimumRequirement { ...CompareMinimum }
            maximumShippingPrice { amount currencyCode }
            destinationSelection { ...CompareDestination }
          }
          ... on DiscountCodeApp {
            createdAt updatedAt title tags startsAt endsAt usageLimit appliesOncePerCustomer recurringCycleLimit appliesOnOneTimePurchase appliesOnSubscription
            discountClasses
            combinesWith { ...CompareCombines }
            context { ...CompareContext }
            rollouts(first: 10) @include(if: $rollouts) { nodes { ...CompareRollout } }
            codes(first: 10) { nodes { id createdAt code } }
            codesCount { count }
            appDiscountType { functionId title }
          }
          ... on DiscountAutomaticBasic {
            createdAt updatedAt title tags startsAt endsAt recurringCycleLimitAuto: recurringCycleLimit
            combinesWith { ...CompareCombines }
            context { ...CompareContext }
            rollouts(first: 10) @include(if: $rollouts) { nodes { ...CompareRollout } }
            customerGets { ...CompareGets }
            minimumRequirement { ...CompareMinimum }
          }
          ... on DiscountAutomaticBxgy {
            createdAt updatedAt title tags startsAt endsAt usesPerOrderLimit
            combinesWith { ...CompareCombines }
            context { ...CompareContext }
            rollouts(first: 10) @include(if: $rollouts) { nodes { ...CompareRollout } }
            customerBuys { ...CompareBuys }
            customerGets { ...CompareGets }
          }
          ... on DiscountAutomaticFreeShipping {
            createdAt updatedAt title tags startsAt endsAt recurringCycleLimitAuto: recurringCycleLimit appliesOnOneTimePurchase appliesOnSubscription
            combinesWith { ...CompareCombines }
            context { ...CompareContext }
            rollouts(first: 10) @include(if: $rollouts) { nodes { ...CompareRollout } }
            minimumRequirement { ...CompareMinimum }
            maximumShippingPrice { amount currencyCode }
            destinationSelection { ...CompareDestination }
          }
          ... on DiscountAutomaticApp {
            createdAt updatedAt title tags startsAt endsAt recurringCycleLimitAuto: recurringCycleLimit appliesOnOneTimePurchase appliesOnSubscription discountClasses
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
    shop { id createdAt updatedAt metafields(first: 250) { nodes { id legacyResourceId namespace key type value createdAt updatedAt } } }
  }`;

// Orders and customers hold personal data (names, emails, phones, addresses), and the snapshot is committed to the repo.
// They need read_orders / read_customers plus protected customer data access in the Partner Dashboard.
const ADDRESS = `id createdAt firstName lastName company address1 address2 city province provinceCode zip country countryCodeV2 phone`;
const MONEY = `shopMoney { amount currencyCode }`;

// shortcut: without read_all_orders Shopify returns only the last 60 days of orders; request it when older orders matter.
// shortcut: per order, only the first 50 line items, 10 shipping lines, fulfillments and refunds, 20 transactions and 30 metafields.
const ORDERS = `#graphql
  query CompareOrders($after: String) {
    orders(first: 100, after: $after) {
      nodes {
        id legacyResourceId createdAt updatedAt name email phone note tags test confirmed processedAt closedAt cancelledAt cancelReason
        displayFinancialStatus displayFulfillmentStatus currencyCode presentmentCurrencyCode
        sourceName poNumber taxesIncluded taxExempt discountCodes
        customer { id defaultEmailAddress { emailAddress } }
        shippingAddress { ${ADDRESS} }
        billingAddress { ${ADDRESS} }
        customAttributes { key value }
        subtotalPriceSet { ${MONEY} }
        totalDiscountsSet { ${MONEY} }
        totalShippingPriceSet { ${MONEY} }
        totalTaxSet { ${MONEY} }
        totalPriceSet { ${MONEY} }
        totalRefundedSet { ${MONEY} }
        currentTotalPriceSet { ${MONEY} }
        taxLines { title rate priceSet { ${MONEY} } }
        lineItems(first: 50) {
          nodes {
            id createdAt name sku quantity currentQuantity variantTitle vendor requiresShipping taxable
            product { id handle }
            originalUnitPriceSet { ${MONEY} }
            discountedUnitPriceSet { ${MONEY} }
            customAttributes { key value }
          }
        }
        shippingLines(first: 10) { nodes { id createdAt title code source originalPriceSet { ${MONEY} } } }
        fulfillments(first: 10) { id legacyResourceId createdAt updatedAt name status displayStatus trackingInfo { company number url } }
        transactions(first: 20) { id createdAt kind status gateway processedAt amountSet { ${MONEY} } }
        refunds(first: 10) { id legacyResourceId createdAt updatedAt processedAt note totalRefundedSet { ${MONEY} } }
        ${METAFIELDS}
      }
      pageInfo { hasNextPage endCursor }
    }
  }`;

// shortcut: per customer, only the first 20 addresses and 30 metafields.
const CUSTOMERS = `#graphql
  query CompareCustomers($after: String) {
    customers(first: 250, after: $after) {
      nodes {
        id legacyResourceId createdAt updatedAt displayName firstName lastName note tags state verifiedEmail taxExempt taxExemptions locale
        numberOfOrders amountSpent { amount currencyCode }
        defaultEmailAddress { emailAddress marketingState marketingOptInLevel marketingUpdatedAt }
        defaultPhoneNumber { phoneNumber marketingState marketingOptInLevel marketingUpdatedAt }
        defaultAddress { ${ADDRESS} }
        addressesV2(first: 20) { nodes { ${ADDRESS} } }
        ${METAFIELDS}
      }
      pageInfo { hasNextPage endCursor }
    }
  }`;

const byHandle = (n: Node) => n.handle;
const allStoresHave = async (scope: string) => (await Promise.all(listStores().map((s) => hasScope(s, scope)))).every(Boolean);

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
  {
    id: "products",
    label: "Products",
    matchedOn: "handle",
    scope: "read_products",
    query: PRODUCTS,
    root: "products",
    key: byHandle,
    // Like rollouts: read these only once every store has the scope, so both sides of a compare match.
    variables: async () => ({ publications: await allStoresHave("read_publications"), sellingPlans: await allStoresHave("read_purchase_options") }),
  },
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
    unwrap: (n) => ({ ...n.discount, metafields: n.metafields }),
    // Rollouts need read_rollouts; read them only once every store has it, so both sides of a compare match.
    variables: async () => ({ rollouts: await allStoresHave("read_rollouts") }),
  },
  // Order names (#1001) and customer emails are per store: a record with the same key in two stores isn't the same order or person.
  { id: "orders", label: "Orders", matchedOn: "order name", scope: "read_orders", query: ORDERS, root: "orders", key: (n) => n.name },
  {
    id: "customers",
    label: "Customers",
    matchedOn: "email (else phone, else name)",
    scope: "read_customers",
    query: CUSTOMERS,
    root: "customers",
    key: (n) => n.defaultEmailAddress?.emailAddress ?? n.defaultPhoneNumber?.phoneNumber ?? n.displayName,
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
  const raw = nodes.map((n) => {
    const value = r.unwrap ? r.unwrap(n) : n;
    return { key: r.key(n) || null, fields: flatten(value), all: flatten(value, "", {}, new Set()) };
  });
  const labels = await resolveReferences(shop, raw.flatMap((e) => gidsIn(e.fields)));
  return raw.map((e) => {
    const fields = storeNeutral(e.fields, labels, shop);
    return { key: e.key, handle: e.key ?? "", fields, details: detailsOf(e.all, fields) };
  });
}
