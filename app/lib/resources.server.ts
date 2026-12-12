// One small adapter per kind of store data. Each says how to fetch it and what
// pairs records across stores; flatten + storeNeutral + diffEntries do the rest.
// Orders are only ever created by apply, never changed: the same order name in two stores is two different orders.
import type { Entry } from "./metaobject-diff.ts";
import { flatten, gidsIn, storeNeutral, unsigned } from "./flatten.ts";
import { detailsOf } from "./snapshot.ts";
import { gql, hasScope, listStores, paginate, parallelism, resolveReferences } from "./stores.server.ts";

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
  /** Set when the query reads one record per page (all a full record fits in the cost limit): the records' type, so
   * they're read by ID, many at once, instead of page after page (see fetchEach). */
  type?: string;
  /** For data that isn't a top-level connection (shop metafields). */
  load?: (shop: string) => Promise<Node[]>;
  /** Extra query variables, worked out per compare. */
  variables?: () => Promise<Record<string, unknown>>;
  /** What to diff, when the record is wrapped (discount nodes). */
  unwrap?: (node: Node) => unknown;
  /** Nested lists the query reads one page of; fetchResource reads the rest (see completeLists). Parents before children. */
  lists?: ListPath[];
};

// ---- Nested lists, read in full ----
// A query holds the first page of each nested list (page() below). When a record's list has more, completeLists
// reads the rest through node(id:) on the list's owner, the nearest object above it with an ID, for that record only.

export type NestedList = {
  name: string;
  /** Response name when the same field is read more than once with different arguments. */
  alias?: string;
  /** Arguments other than first/after, e.g. "onlyPublished: false". */
  args?: string;
  /** Page size: the first page sits in the main query, so this keeps that query under Shopify's 1000-point cost limit. */
  first: number;
  selection: string;
};
/** Where a list sits in a record and the type of its owner. `[]` marks a list of owners: "variants[].metafields". */
export type ListPath = { path: string; owner: string; list: NestedList };

/** The list as a connection selection, first page or (with after) a later one. A directive goes before the selection. */
export const page = (l: NestedList, { after = false, directive = "" } = {}) =>
  `${l.alias ? `${l.alias}: ` : ""}${l.name}(first: ${l.first}${after ? ", after: $after" : ""}${l.args ? `, ${l.args}` : ""}) ${directive} { nodes { ${l.selection} } pageInfo { hasNextPage endCursor } }`;

/** Lists that hang straight off the record. */
const on = (owner: string, ...lists: NestedList[]): ListPath[] => lists.map((list) => ({ path: list.alias ?? list.name, owner, list }));

/** Variables a selection uses besides $id and $after: the @include gates, all Boolean. */
const gatesIn = (text: string) => [...new Set([...text.matchAll(/\$(\w+)/g)].map((m) => m[1]))].filter((v) => v !== "id" && v !== "after");

/** The next page of `list`, reached from its owner through `hops`: each hop's field, and its object's __typename when it has one (unions). */
export function nextPageQuery(owner: string, hops: { field: string; typename?: string }[], list: NestedList): string {
  let inner = page(list, { after: true });
  for (const h of [...hops].reverse()) inner = `${h.field} { ${h.typename ? `... on ${h.typename} { ${inner} }` : inner} }`;
  const gates = gatesIn(inner).map((v) => `, $${v}: Boolean!`).join("");
  return `query NextPage($id: ID!, $after: String${gates}) { node(id: $id) { ... on ${owner} { ${inner} } } }`;
}

/** Objects at the end of `segments`; a segment ending in [] steps into each item of a list or connection. */
function objectsAt(root: Node, segments: string[]): Node[] {
  let level = [root];
  for (const s of segments) {
    const field = s.replace(/\[\]$/, "");
    level = level.flatMap((o) => {
      const v = o?.[field];
      if (!s.endsWith("[]")) return v ? [v] : [];
      return Array.isArray(v) ? v : (v?.nodes ?? []);
    });
  }
  return level;
}

/** Reads the remaining pages of every list in `lists` into `record`, in place. `run` sends one query; `variables` are the main query's gates. */
export async function completeLists(
  record: Node,
  lists: ListPath[],
  run: (query: string, variables: Record<string, unknown>) => Promise<Node>,
  variables: Record<string, unknown> = {},
) {
  for (const { path, owner, list } of lists) {
    const segments = path.split(".");
    const cut = segments.map((s) => s.endsWith("[]")).lastIndexOf(true);
    const rel = segments.slice(cut + 1);
    for (const o of objectsAt(record, segments.slice(0, cut + 1))) {
      const hops: { field: string; typename?: string }[] = [];
      let at: Node | undefined = o;
      for (const field of rel.slice(0, -1)) {
        at = at?.[field];
        hops.push({ field, typename: at?.__typename });
      }
      const conn = at?.[rel[rel.length - 1]];
      while (conn?.pageInfo?.hasNextPage) {
        const query = nextPageQuery(owner, hops, list);
        const gates = Object.fromEntries(gatesIn(query).map((v) => [v, variables[v]]));
        const data = await run(query, { ...gates, id: o.id, after: conn.pageInfo.endCursor });
        const next = rel.reduce((x: Node | undefined, f) => x?.[f], data.node);
        if (!next) throw new Error(`${owner} ${o.id}: the next page of ${path} came back empty`);
        conn.nodes.push(...next.nodes);
        conn.pageInfo = next.pageInfo;
      }
    }
  }
}

const METAFIELD_FIELDS = "id legacyResourceId namespace key type value createdAt updatedAt";
const METAFIELD_LIST: NestedList = { name: "metafields", first: 30, selection: METAFIELD_FIELDS };
const METAFIELDS = page(METAFIELD_LIST);

const MONEY_V2 = `amount currencyCode`;
// Locations need read_locations (or read_inventory / read_markets_home); without it Shopify refuses the whole query.
const LOCATION_REF = "@include(if: $locations) { id name }";
const LOCATION = `location ${LOCATION_REF}`;
const EVENT = `__typename id createdAt action message appTitle attributeToApp attributeToUser criticalAlert
  ... on BasicEvent { additionalContent additionalData arguments hasAdditionalContent secondaryMessage subjectType basicAuthor: author }
  ... on CommentEvent {
    rawMessage edited canEdit canDelete author @include(if: $users) { id name }
    attachments { id name fileExtension size url image { url } }
    embed { __typename ... on Node { id } }
  }`;

// Media come in four kinds. Their source fields have different types, so each kind's sources get their own name.
const IMAGE = "id url altText width height thumbhash";
// Needs read_files (or read_themes/read_images), unlike the rest of media.
const FILE_ERRORS = "fileErrors @include(if: $files) { code details message }";
const VIDEO_SOURCE = "url format mimeType width height fileSize";
const MODEL_SOURCE = "url format mimeType filesize";
const MEDIA_FIELDS = `__typename id createdAt alt mediaContentType status
  preview { status image { ${IMAGE} } }
  mediaErrors { code details message } mediaWarnings { code message }
  ... on MediaImage { fileStatus mimeType image { ${IMAGE} } imageSource: originalSource { url fileSize } ${FILE_ERRORS} }
  ... on Video { fileStatus filename duration videoSource: originalSource { ${VIDEO_SOURCE} } videoSources: sources { ${VIDEO_SOURCE} } ${FILE_ERRORS} }
  ... on ExternalVideo { fileStatus host embedUrl originUrl ${FILE_ERRORS} }
  ... on Model3d {
    fileStatus filename boundingBox { size { x y z } } ${FILE_ERRORS}
    modelSource: originalSource { ${MODEL_SOURCE} } modelSources: sources { ${MODEL_SOURCE} }
  }`;
const MEDIA: NestedList = { name: "media", first: 5, selection: MEDIA_FIELDS };
const PRODUCT_COLLECTIONS: NestedList = { name: "collections", first: 50, selection: "id handle" };
// shortcut: a bundle component's variants, and a component type's variants, sit in list items that aren't Nodes, so they
// can't be paged: only the first 10 of each are read.
const BUNDLE_COMPONENTS: NestedList = {
  name: "bundleComponents",
  first: 10,
  selection: `componentProduct { id handle }
    quantity
    componentVariantsCount { count precision }
    componentVariants(first: 10) { nodes { id sku title } }
    quantityOption { name parentOption { id name } values { name quantity } }
    optionSelections { componentOption { id name } parentOption { id name } values { value selectionStatus } }`,
};
const PRODUCT_COMPONENTS: NestedList = {
  name: "productComponents",
  first: 10,
  selection: `product { id handle } componentVariantsCount { count precision } nonComponentVariantsCount { count precision }
    componentVariants(first: 10) { nodes { id sku title } } nonComponentVariants(first: 10) { nodes { id sku title } }`,
};
const PRODUCT_PARENTS: NestedList = { name: "productParents", first: 10, selection: "id handle" };
const COMBINED_LISTING_CHILDREN: NestedList = { name: "combinedListingChildren", first: 20, selection: "createdAt product { id handle } parentVariant { id title }" };
const EVENTS: NestedList = { name: "events", first: 10, selection: EVENT };
// Publications: resourcePublicationsV2 returns app catalogs unless asked for another catalog type, so each type is its own list.
const PUBLICATION = "isPublished publishDate publication { id catalog { __typename id title status } }";
// The sales channel's name keys these lists (catalog titles carry a store-specific number, and collections' have none).
const CHANNEL = "channels(first: 1) { nodes { name } }";
const RESOURCE_PUBLICATIONS: NestedList = { name: "resourcePublicationsV2", args: "onlyPublished: false", first: 5, selection: `isPublished publishDate publication { id catalog { __typename id title status } ${CHANNEL} }` };
const CATALOG_PUBLICATIONS: NestedList[] = [
  ["marketPublications", "MARKET"],
  ["companyLocationPublications", "COMPANY_LOCATION"],
  ["noCatalogPublications", "NONE"],
].map(([alias, type]) => ({ alias, name: "resourcePublicationsV2", args: `onlyPublished: false, catalogType: ${type}`, first: 5, selection: PUBLICATION }));
const LEGACY_PUBLICATIONS: NestedList = { name: "resourcePublications", args: "onlyPublished: false", first: 5, selection: PUBLICATION };
const UNPUBLISHED_PUBLICATIONS: NestedList = { name: "unpublishedPublications", first: 5, selection: `id catalog { __typename id title status } ${CHANNEL}` };
const PUBLICATION_LISTS = [RESOURCE_PUBLICATIONS, ...CATALOG_PUBLICATIONS, LEGACY_PUBLICATIONS, UNPUBLISHED_PUBLICATIONS];
const publications = () =>
  `availablePublicationsCount @include(if: $publications) { count precision }
  resourcePublicationsCount @include(if: $publications) { count precision }
  ${PUBLICATION_LISTS.map((l) => page(l, { directive: "@include(if: $publications)" })).join("\n")}`;
const SELLING_PLANS: NestedList = {
  name: "sellingPlans",
  first: 10,
  selection: `id createdAt name description options position category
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
    }`,
};
const SELLING_PLAN_GROUPS: NestedList = {
  name: "sellingPlanGroups",
  first: 5,
  selection: `id createdAt name merchantCode description summary options position appId ${page(SELLING_PLANS)}`,
};
const VARIANT_MEDIA: NestedList = { name: "media", first: 1, selection: MEDIA_FIELDS };
const VARIANT_METAFIELDS: NestedList = { name: "metafields", first: 10, selection: METAFIELD_FIELDS };
const VARIANT_BARCODES: NestedList = { name: "barcodes", first: 5, selection: "createdAt type value" };
const VARIANT_EVENTS: NestedList = { name: "events", first: 5, selection: EVENT };
const VARIANT_PARENTS: NestedList = { name: "productParents", first: 5, selection: "id handle" };
const VARIANT_COMPONENTS: NestedList = {
  name: "productVariantComponents",
  first: 10,
  selection: "id quantity productVariant { id sku title product { id handle } }",
};
// The groups themselves are read in full on the product.
const VARIANT_SELLING_PLAN_GROUPS: NestedList = { name: "sellingPlanGroups", first: 5, selection: "id name" };
const HS_CODES: NestedList = { name: "countryHarmonizedSystemCodes", first: 10, selection: "countryCode harmonizedSystemCode" };
// Quantity names Shopify defines for inventory states.
const QUANTITY_NAMES = '["available", "committed", "damaged", "incoming", "on_hand", "quality_control", "reserved", "safety_stock"]';
const INVENTORY_LEVELS: NestedList = {
  name: "inventoryLevels",
  first: 5,
  selection: `id createdAt updatedAt isActive canDeactivate deactivationAlert ${LOCATION}
    quantities(names: ${QUANTITY_NAMES}) { name quantity updatedAt }`,
};
const VARIANTS: NestedList = {
  name: "variants",
  first: 5,
  selection: `id legacyResourceId createdAt updatedAt title displayName sku barcode price compareAtPrice taxable inventoryPolicy position
    requiresComponents availableForSale inventoryQuantity sellableOnlineQuantity
    showUnitPrice unitPrice { ${MONEY_V2} } unitPriceMeasurement { measuredType quantityUnit quantityValue referenceUnit referenceValue }
    selectedOptions { name value }
    deliveryProfile @include(if: $shipping) { id name default }
    sellingPlanGroupsCount @include(if: $sellingPlans) { count precision }
    ${page(VARIANT_SELLING_PLAN_GROUPS, { directive: "@include(if: $sellingPlans)" })}
    ${publications()}
    ${page(VARIANT_MEDIA)}
    ${page(VARIANT_BARCODES)}
    ${page(VARIANT_EVENTS)}
    ${page(VARIANT_PARENTS)}
    ${page(VARIANT_COMPONENTS)}
    inventoryItem {
      id legacyResourceId createdAt updatedAt sku requiresShipping tracked duplicateSkuCount inventoryHistoryUrl
      measurement { id weight { value unit } } trackedEditable { locked reason } locationsCount { count precision }
      countryCodeOfOrigin provinceCodeOfOrigin harmonizedSystemCode unitCost { ${MONEY_V2} }
      ${page(HS_CODES)}
      ${page(INVENTORY_LEVELS, { directive: "@include(if: $inventory)" })}
    }
    ${page(VARIANT_METAFIELDS)}`,
};
const PRODUCT_LISTS: ListPath[] = [
  ...on("Product", MEDIA, PRODUCT_COLLECTIONS, BUNDLE_COMPONENTS, PRODUCT_COMPONENTS, PRODUCT_PARENTS, EVENTS, ...PUBLICATION_LISTS),
  { path: "combinedListing.combinedListingChildren", owner: "Product", list: COMBINED_LISTING_CHILDREN },
  ...on("Product", SELLING_PLAN_GROUPS),
  { path: "sellingPlanGroups[].sellingPlans", owner: "SellingPlanGroup", list: SELLING_PLANS },
  ...on("Product", VARIANTS),
  ...[VARIANT_SELLING_PLAN_GROUPS, ...PUBLICATION_LISTS, VARIANT_MEDIA, VARIANT_BARCODES, VARIANT_EVENTS, VARIANT_PARENTS, VARIANT_COMPONENTS, VARIANT_METAFIELDS].map(
    (list) => ({ path: `variants[].${list.alias ?? list.name}`, owner: "ProductVariant", list }),
  ),
  { path: "variants[].inventoryItem.countryHarmonizedSystemCodes", owner: "ProductVariant", list: HS_CODES },
  { path: "variants[].inventoryItem.inventoryLevels", owner: "ProductVariant", list: INVENTORY_LEVELS },
  ...on("Product", METAFIELD_LIST),
];

// shortcut: page sizes keep each query under Shopify's 1000-point cost limit, so big catalogs mean many requests;
// nested lists past their first page cost one request per extra page.
// Every non-deprecated field of Product, ProductVariant, InventoryItem and media is read, except those that need an
// argument per store context (translations, contextualPricing, publishedInContext, publishedOnPublication, inCollection,
// variantsInCollection(Count), metafield, restrictedForResource, inventoryLevel), pagination cursors, links back to the
// product, and the taxonomy's own attribute definitions. IDs and timestamps go to each record's details, not its fields.
// Stock levels need read_inventory, shipping profiles read_shipping, staff read_users: each is read once every store can.
const PRODUCTS = `#graphql
  query CompareProducts($after: String, $publications: Boolean!, $sellingPlans: Boolean!, $users: Boolean!, $locations: Boolean!, $inventory: Boolean!, $shipping: Boolean!, $files: Boolean!) {
    products(first: 1, after: $after) {
      nodes {
        id legacyResourceId createdAt updatedAt publishedAt
        handle title description descriptionHtml vendor productType status tags templateSuffix isGiftCard
        giftCardTemplateSuffix requiresSellingPlan combinedListingRole onlineStoreUrl
        hasOnlyDefaultVariant hasOutOfStockVariants hasVariantsThatRequiresComponents totalInventory tracksInventory
        category { id name fullName isArchived level isLeaf isRoot parentId ancestorIds childrenIds }
        seo { title description }
        giftCardSettings { crossCurrencyRedeemable issuanceCurrency }
        priceRangeV2 { minVariantPrice { amount currencyCode } maxVariantPrice { amount currencyCode } }
        compareAtPriceRange { minVariantCompareAtPrice { amount currencyCode } maxVariantCompareAtPrice { amount currencyCode } }
        mediaCount { count precision }
        variantsCount { count precision }
        productComponentsCount { count precision }
        options {
          id createdAt name position values linkedMetafield { namespace key }
          optionValues { id name hasVariants linkedMetafieldValue swatch { color image { id alt image { ${IMAGE} } } } }
        }
        featuredMedia { ${MEDIA_FIELDS} }
        ${page(MEDIA)}
        ${page(PRODUCT_COLLECTIONS)}
        ${page(BUNDLE_COMPONENTS)}
        bundleConsolidatedOptions { name selections { value components { value } } }
        ${page(PRODUCT_COMPONENTS)}
        ${page(PRODUCT_PARENTS)}
        combinedListing { parentProduct { id handle } ${page(COMBINED_LISTING_CHILDREN)} }
        feedback { summary details { app { id title } state feedbackGeneratedAt link { label url } messages { field message } } }
        ${page(EVENTS)}
        ${publications()}
        sellingPlanGroupsCount @include(if: $sellingPlans) { count precision }
        ${page(SELLING_PLAN_GROUPS, { directive: "@include(if: $sellingPlans)" })}
        ${page(VARIANTS)}
        ${METAFIELDS}
      }
      pageInfo { hasNextPage endCursor }
    }
  }`;

// A collection's products come from its sources (API 2026-10+): rule conditions, hand-picked products, sub-collections.
// Each condition type has its own relation enum, so one name can't hold them all: a condition reads as
// <inputField>: relation, <inputField>Values / <inputField>Value, <inputField>MatchType (productTag: TAGGED_WITH, ...),
// which is also the input that recreates it.
type Fragment = (k: string) => string;
const strings: Fragment = (k) => `${k}: relation ${k}Values: values ${k}MatchType: matchType`;
const categories: Fragment = (k) => `${k}: relation ${k}Values: values { category { id name fullName } includeDescendants } ${k}MatchType: matchType`;
const amount: Fragment = (k) => `${k}: relation ${k}Value: value { amount currencyCode }`;
const scalar: Fragment = (k) => `${k}: relation ${k}Value: value`;
const definition = "definition { ownerType namespace key }";
const conditionFragments = (side: "Inclusion" | "Exclusion", kinds: Record<string, Fragment>) =>
  Object.entries(kinds)
    .map(([kind, fields]) => `... on CollectionSource${side}Condition${kind} { ${fields(kind[0].toLowerCase() + kind.slice(1))} }`)
    .join("\n");
const INCLUSION_CONDITIONS = conditionFragments("Inclusion", {
  ProductTag: strings,
  ProductTitle: strings,
  ProductType: strings,
  ProductVendor: strings,
  ProductStatus: strings,
  ProductCategory: categories,
  VariantTitle: strings,
  VariantPrice: amount,
  VariantCompareAtPrice: amount,
  VariantInventory: scalar,
  VariantWeight: (k) => `${k}: relation ${k}Value: value { value unit }`,
  MetafieldBoolean: (k) => `${scalar(k)} ${definition}`,
  MetafieldInt: (k) => `${scalar(k)} ${definition}`,
  MetafieldDecimal: (k) => `${scalar(k)} ${definition}`,
  MetafieldString: (k) => `${strings(k)} ${definition}`,
  MetafieldStringList: (k) => `${strings(k)} ${definition}`,
  MetafieldMetaobject: (k) => `${k}: relation ${k}Value: value { id type handle } ${definition}`,
  MetafieldMetaobjectList: (k) => `${k}: relation ${k}Values: values { id type handle } ${k}MatchType: matchType ${definition}`,
  MetafieldInteger: () => definition,
  Unknown: strings,
});
const EXCLUSION_CONDITIONS = conditionFragments("Exclusion", {
  ProductTag: strings,
  ProductType: strings,
  ProductVendor: strings,
  ProductCategory: categories,
  Collection: (k) => `${k}Values: values { id handle } ${k}MatchType: matchType`,
  Unknown: strings,
});

const COLLECTION_PRODUCTS: NestedList = { name: "products", first: 200, selection: "id handle" };
const INCLUSION_SELECTIONS: NestedList = { name: "selections", first: 200, selection: "product { id handle } variantIds" };
const EXCLUSION_SELECTIONS: NestedList = { name: "selections", first: 200, selection: "createdAt product { id handle }" };
const COLLECTIONS = `#graphql
  query CompareCollections($after: String, $publications: Boolean!) {
    collections(first: 20, after: $after) {
      nodes {
        id legacyResourceId createdAt updatedAt handle title descriptionHtml sortOrder templateSuffix
        seo { title description }
        image { id url altText }
        sources {
          __typename id createdAt title description
          ... on CollectionConditionsSource {
            targetType shareable
            inclusion {
              matchType
              conditions { __typename id ${INCLUSION_CONDITIONS} }
              ${page(INCLUSION_SELECTIONS)}
            }
            exclusion {
              matchType
              conditions { __typename id ${EXCLUSION_CONDITIONS} }
              ${page(EXCLUSION_SELECTIONS)}
            }
          }
          ... on CollectionSubCollectionsSource { collections { id handle } }
        }
        ${page(COLLECTION_PRODUCTS)}
        ${page(RESOURCE_PUBLICATIONS, { directive: "@include(if: $publications)" })}
        ${page(UNPUBLISHED_PUBLICATIONS, { directive: "@include(if: $publications)" })}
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

const DISCOUNT_PRODUCTS: NestedList = { name: "products", first: 25, selection: "id handle" };
const DISCOUNT_VARIANTS: NestedList = { name: "productVariants", first: 25, selection: "id sku title product { id handle }" };
const DISCOUNT_COLLECTIONS: NestedList = { name: "collections", first: 25, selection: "id handle" };
const MARKETS: NestedList = { name: "markets", first: 25, selection: "id handle" };
const CODES: NestedList = { name: "codes", first: 10, selection: "id createdAt code" };
// Staged rollouts (API 2026-10+).
const ROLLOUTS: NestedList = {
  name: "rollouts",
  first: 10,
  selection: "id createdAt updatedAt name status trafficAllocation schedule { activateAt concludeAt } treatments { id split }",
};
const ROLLOUTS_PAGE = page(ROLLOUTS, { directive: "@include(if: $rollouts)" });
// 25, not 30 like other records: with rollouts the discount query sits close to the cost limit.
const DISCOUNT_METAFIELDS: NestedList = { ...METAFIELD_LIST, first: 25 };
const DISCOUNT_LISTS: ListPath[] = [
  ...["customerGets", "customerBuys"].flatMap((side) =>
    [DISCOUNT_PRODUCTS, DISCOUNT_VARIANTS, DISCOUNT_COLLECTIONS].map((list) => ({ path: `discount.${side}.items.${list.name}`, owner: "DiscountNode", list })),
  ),
  { path: "discount.context.markets", owner: "DiscountNode", list: MARKETS },
  { path: "discount.codes", owner: "DiscountNode", list: CODES },
  { path: "discount.rollouts", owner: "DiscountNode", list: ROLLOUTS },
  ...on("DiscountNode", DISCOUNT_METAFIELDS),
];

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
    ... on DiscountMarkets { marketsCount ${page(MARKETS)} }
  }
  # __typename: reading the next page of an item list goes through this union.
  fragment CompareItems on DiscountItems {
    __typename
    ... on AllDiscountItems { allItems }
    ... on DiscountProducts { ${page(DISCOUNT_PRODUCTS)} ${page(DISCOUNT_VARIANTS)} }
    ... on DiscountCollections { ${page(DISCOUNT_COLLECTIONS)} }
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
        ${page(DISCOUNT_METAFIELDS)}
        discount {
          __typename
          ... on DiscountCodeBasic {
            createdAt updatedAt title tags startsAt endsAt usageLimit appliesOncePerCustomer recurringCycleLimit
            combinesWith { ...CompareCombines }
            context { ...CompareContext }
            ${ROLLOUTS_PAGE}
            ${page(CODES)}
            codesCount { count }
            customerGets { ...CompareGets }
            minimumRequirement { ...CompareMinimum }
          }
          ... on DiscountCodeBxgy {
            createdAt updatedAt title tags startsAt endsAt usageLimit usesPerOrderLimit appliesOncePerCustomer
            combinesWith { ...CompareCombines }
            context { ...CompareContext }
            ${ROLLOUTS_PAGE}
            ${page(CODES)}
            codesCount { count }
            customerBuys { ...CompareBuys }
            customerGets { ...CompareGets }
          }
          ... on DiscountCodeFreeShipping {
            createdAt updatedAt title tags startsAt endsAt usageLimit appliesOncePerCustomer recurringCycleLimit appliesOnOneTimePurchase appliesOnSubscription
            combinesWith { ...CompareCombines }
            context { ...CompareContext }
            ${ROLLOUTS_PAGE}
            ${page(CODES)}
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
            ${ROLLOUTS_PAGE}
            ${page(CODES)}
            codesCount { count }
            appDiscountType { functionId title }
          }
          ... on DiscountAutomaticBasic {
            createdAt updatedAt title tags startsAt endsAt recurringCycleLimitAuto: recurringCycleLimit
            combinesWith { ...CompareCombines }
            context { ...CompareContext }
            ${ROLLOUTS_PAGE}
            customerGets { ...CompareGets }
            minimumRequirement { ...CompareMinimum }
          }
          ... on DiscountAutomaticBxgy {
            createdAt updatedAt title tags startsAt endsAt usesPerOrderLimit
            combinesWith { ...CompareCombines }
            context { ...CompareContext }
            ${ROLLOUTS_PAGE}
            customerBuys { ...CompareBuys }
            customerGets { ...CompareGets }
          }
          ... on DiscountAutomaticFreeShipping {
            createdAt updatedAt title tags startsAt endsAt recurringCycleLimitAuto: recurringCycleLimit appliesOnOneTimePurchase appliesOnSubscription
            combinesWith { ...CompareCombines }
            context { ...CompareContext }
            ${ROLLOUTS_PAGE}
            minimumRequirement { ...CompareMinimum }
            maximumShippingPrice { amount currencyCode }
            destinationSelection { ...CompareDestination }
          }
          ... on DiscountAutomaticApp {
            createdAt updatedAt title tags startsAt endsAt recurringCycleLimitAuto: recurringCycleLimit appliesOnOneTimePurchase appliesOnSubscription discountClasses
            combinesWith { ...CompareCombines }
            context { ...CompareContext }
            ${ROLLOUTS_PAGE}
            appDiscountType { functionId title }
          }
        }
      }
      pageInfo { hasNextPage endCursor }
    }
  }`;

const SHOP_METAFIELD_LIST: NestedList = { ...METAFIELD_LIST, first: 250 };
const SHOP_METAFIELDS = `#graphql
  query CompareShopMetafields {
    shop { id createdAt updatedAt ${page(SHOP_METAFIELD_LIST)} }
  }`;

// Orders and customers hold personal data (names, emails, phones, addresses), and the snapshot is committed to the repo.
// They need read_/write_orders and read_/write_customers plus protected customer data access in the Partner Dashboard.
// Every non-deprecated field of Order, Customer and LineItem is read, and every field of what they hold (fulfillments,
// refunds, returns, transactions, ...), except:
// - fields that take a required argument (metafield, translations), and computed previews rather than data
//   (suggestedRefund, suggestedReturnReasonDefinitions, suggestedFinancialOutcome, fulfillmentOrdersForMerge, locationsForMove);
// - a link back to the order or customer being read;
// - records other sections or parts of Shopify hold (products, customers, locations, staff, apps, companies, draft orders):
//   identity only;
// - records listed in full elsewhere in the same order (a refund's or return's transactions, a fulfillment's fulfillment
//   orders): IDs only;
// - customer.lifetimeDuration ("about 2 months"), which changes daily with no edit.
// Fields some stores' installs can't read sit behind @include variables (ORDER_SCOPES), read once every store has the scope.
const ADDRESS = `id createdAt firstName lastName name company address1 address2 city province provinceCode zip country countryCodeV2 phone
  formatted formattedArea latitude longitude coordinatesValidated timeZone validationResultSummary`;
const MONEY = `shopMoney { amount currencyCode } presentmentMoney { amount currencyCode }`;
const TAX_LINE = `channelLiable priceSet { ${MONEY} } rate ratePercentage source title`;
const STAFF = "staffMember @include(if: $users) { id name }";
const APP = "app { id title }";
const LINE_ITEM_REF = "lineItem { id name sku }";
const DISCOUNT_APPLICATION = `__typename allocationMethod index targetSelection targetType
  value { __typename ... on MoneyV2 { ${MONEY_V2} } ... on PricingPercentageValue { percentage } }
  ... on DiscountCodeApplication { code }
  ... on AutomaticDiscountApplication { title }
  ... on ManualDiscountApplication { title description }
  ... on ScriptDiscountApplication { title }`;
const DISCOUNT_ALLOCATION = `allocatedAmountSet { ${MONEY} } discountApplication { ${DISCOUNT_APPLICATION} }`;
const DUTY = `id countryCodeOfOrigin harmonizedSystemCode price { ${MONEY} } taxLines { ${TAX_LINE} }`;
const SHIPPING_LINE = `id createdAt title code source carrierIdentifier custom deliveryCategory isRemoved phone shippingRateHandle
  originalPriceSet { ${MONEY} } discountedPriceSet { ${MONEY} } currentDiscountedPriceSet { ${MONEY} }
  discountAllocations { ${DISCOUNT_ALLOCATION} } taxLines { ${TAX_LINE} }`;
const TRANSACTION = `id createdAt processedAt kind status gateway formattedGateway manualPaymentGateway accountNumber authorizationExpiresAt
  errorCode paymentId receiptJson settlementCurrency settlementCurrencyRate test manuallyCapturable multiCapturable
  amountSet { ${MONEY} } amountRoundingSet { ${MONEY} } maximumRefundableV2 { ${MONEY_V2} } totalUnsettledSet { ${MONEY} }
  currencyExchangeAdjustment { id adjustment { ${MONEY_V2} } finalAmountSet { ${MONEY_V2} } originalAmountSet { ${MONEY_V2} } }
  device { id } ${LOCATION} parentTransaction { id } paymentIcon { url } user @include(if: $users) { id name }
  fees { id createdAt type rate rateName flatFeeName amount { ${MONEY_V2} } flatFee { ${MONEY_V2} } taxAmount { ${MONEY_V2} } }
  paymentDetails {
    __typename
    ... on CardPaymentDetails { avsResultCode bin company cvvResultCode expirationMonth expirationYear name number paymentMethodName wallet }
    ... on LocalPaymentMethodsPaymentDetails { paymentDescriptor paymentMethodName }
    ... on ShopPayInstallmentsPaymentDetails { paymentMethodName }
  }
  shopifyPaymentsSet @include(if: $payments) {
    extendedAuthorizationSet { extendedAuthorizationExpiresAt standardAuthorizationExpiresAt }
    refundSet { acquirerReferenceNumber }
  }`;
const MARKETING_EVENT = `id type remoteId startedAt endedAt scheduledToEndAt manageUrl previewUrl description marketingChannelType
  sourceAndMedium channelHandle utmCampaign utmMedium utmSource ${APP}`;
const CUSTOMER_VISIT = `id occurredAt landingPage landingPageHtml referralCode referralInfoHtml referrerUrl source sourceDescription sourceType
  utmParameters { campaign content medium source term } marketingEvent { ${MARKETING_EVENT} }`;
const IDS = "id";

const LINE_ITEM_FIELDS = `id createdAt name title sku quantity currentQuantity nonFulfillableQuantity refundableQuantity unfulfilledQuantity
  variantTitle vendor requiresShipping restockable taxable isGiftCard merchantEditable
  product { id handle } variant { id sku title product { id handle } }
  image { id url altText width height }
  customAttributes { key value }
  discountAllocations { ${DISCOUNT_ALLOCATION} }
  originalUnitPriceSet { ${MONEY} } originalTotalSet { ${MONEY} }
  discountedUnitPriceSet { ${MONEY} } discountedTotalSet { ${MONEY} } discountedUnitPriceAfterAllDiscountsSet { ${MONEY} }
  priceAfterAllDiscountsBeforeTaxesSet { ${MONEY} } totalDiscountSet { ${MONEY} }
  unfulfilledDiscountedTotalSet { ${MONEY} } unfulfilledOriginalTotalSet { ${MONEY} }
  duties { ${DUTY} }
  taxLines { ${TAX_LINE} }
  weight { value unit }
  sellingPlan { name sellingPlanId }
  lineItemGroup { id title quantity productId variantId variantSku customAttributes { key value } }
  contract @include(if: $subscriptions) { id }
  ${STAFF}`;
const LINE_ITEMS: NestedList = { name: "lineItems", first: 10, selection: LINE_ITEM_FIELDS };
const NON_FULFILLABLE_LINE_ITEMS: NestedList = { name: "nonFulfillableLineItems", first: 10, selection: "id name sku" };
const SHIPPING_LINES: NestedList = { name: "shippingLines", first: 3, selection: SHIPPING_LINE };
const DISCOUNT_APPLICATIONS: NestedList = { name: "discountApplications", first: 5, selection: DISCOUNT_APPLICATION };
const ORDER_EVENTS: NestedList = { name: "events", first: 5, selection: EVENT };
const LOCALIZED_FIELDS: NestedList = { name: "localizedFields", first: 5, selection: "countryCode key purpose title value" };
const MOMENTS: NestedList = { name: "moments", first: 3, selection: `__typename occurredAt ... on CustomerVisit { ${CUSTOMER_VISIT} }` };
const PAYMENT_SCHEDULES: NestedList = {
  name: "paymentSchedules",
  first: 3,
  selection: `id createdAt completedAt due dueAt issuedAt balanceDue { ${MONEY_V2} } totalBalance { ${MONEY_V2} }`,
};
// shortcut: agreements aren't Nodes, so their sales can't be paged through node(id:): only the first 20 per agreement.
const SALES: NestedList = {
  name: "sales",
  first: 20,
  selection: `__typename id createdAt actionType lineType quantity
    totalAmount { ${MONEY} } totalDiscountAmountAfterTaxes { ${MONEY} } totalDiscountAmountBeforeTaxes { ${MONEY} } totalTaxAmount { ${MONEY} }
    taxes { id amount { ${MONEY} } taxLine { ${TAX_LINE} } }
    ... on ProductSale { ${LINE_ITEM_REF} } ... on GiftCardSale { ${LINE_ITEM_REF} } ... on TipSale { ${LINE_ITEM_REF} }
    ... on ShippingLineSale { shippingLine { id title code } }
    ... on AdditionalFeeSale { additionalFee { id name } }
    ... on DutySale { duty { id } }
    ... on FeeSale { fee { id } }`,
};
const AGREEMENTS: NestedList = {
  name: "agreements",
  first: 3,
  selection: `__typename id createdAt happenedAt reason ${APP} user @include(if: $users) { id name } ${page(SALES)}
    ... on RefundAgreement { refund { id } } ... on ReturnAgreement { return { id name } }`,
};
const REQUESTED_EDIT_REMOVALS: NestedList = { name: "removals", first: 5, selection: `id createdAt quantity resolvedQuantity ${LINE_ITEM_REF}` };
const REQUESTED_EDITS: NestedList = {
  name: "requestedOrderEdits",
  first: 2,
  selection: `id createdAt updatedAt requestedAt requestDeclinedAt requestResolvedAt status lineItems { ${page(REQUESTED_EDIT_REMOVALS)} }`,
};
const FULFILLMENT_EVENTS: NestedList = {
  name: "events",
  first: 5,
  selection: "id createdAt happenedAt estimatedDeliveryAt status message address1 city province zip country latitude longitude",
};
const FULFILLMENT_LINE_ITEMS: NestedList = {
  name: "fulfillmentLineItems",
  first: 10,
  selection: `id createdAt quantity originalTotalSet { ${MONEY} } discountedTotalSet { ${MONEY} } ${LINE_ITEM_REF}`,
};
const FULFILLMENT_FIELDS = `id legacyResourceId createdAt updatedAt name status displayStatus deliveredAt estimatedDeliveryAt inTransitAt
  requiresShipping totalQuantity trackingInfo { company number url } ${LOCATION}
  originAddress { address1 address2 city countryCode provinceCode zip }
  service { id handle serviceName type callbackUrl inventoryManagement trackingSupport requiresShippingMethod }
  shippingLabel { id cancellable printed trackingInfo { company number url } shippingDocuments { documentType format printedAt url } }
  ${page(FULFILLMENT_EVENTS)} ${page(FULFILLMENT_LINE_ITEMS)}`;
const REFUND_LINE_ITEMS: NestedList = {
  name: "refundLineItems",
  first: 10,
  selection: `id createdAt quantity restockType restocked ${LINE_ITEM_REF} ${LOCATION}
    priceSet { ${MONEY} } subtotalSet { ${MONEY} } totalTaxSet { ${MONEY} }`,
};
const REFUND_SHIPPING_LINES: NestedList = {
  name: "refundShippingLines",
  first: 3,
  selection: `id createdAt shippingLine { id title code } subtotalAmountSet { ${MONEY} } taxAmountSet { ${MONEY} }`,
};
const ORDER_ADJUSTMENTS: NestedList = { name: "orderAdjustments", first: 3, selection: `id createdAt reason amountSet { ${MONEY} } taxAmountSet { ${MONEY} }` };
const REFUND_TRANSACTIONS: NestedList = { name: "transactions", first: 5, selection: IDS };
const REFUND_FIELDS = `id legacyResourceId createdAt updatedAt processedAt note totalRefundedSet { ${MONEY} } ${STAFF}
  return @include(if: $returns) { id name }
  duties { amountSet { ${MONEY} } originalDuty { ${DUTY} } }
  ${page(REFUND_LINE_ITEMS)} ${page(REFUND_SHIPPING_LINES)} ${page(ORDER_ADJUSTMENTS)} ${page(REFUND_TRANSACTIONS)}`;
const FULFILLMENT_ORDER_LINE_ITEMS: NestedList = {
  name: "lineItems",
  first: 10,
  selection: `id createdAt sku productTitle variantTitle vendor totalQuantity remainingQuantity requiresShipping inventoryItemId
    image { url } weight { value unit } ${LINE_ITEM_REF} variant { id sku title product { id handle } }
    shippingLine { id title code } warnings { title description }
    financialSummaries {
      quantity originalUnitPriceSet { ${MONEY} } approximateDiscountedUnitPriceSet { ${MONEY} }
      discountAllocations { approximateAllocatedAmountPerItem { ${MONEY} } discountApplication { allocationMethod targetSelection targetType } }
    }`,
};
const MERCHANT_REQUESTS: NestedList = { name: "merchantRequests", first: 3, selection: "id createdAt sentAt kind message requestOptions responseData" };
const FULFILLMENT_ORDER_FULFILLMENTS: NestedList = { name: "fulfillments", first: 5, selection: "id name" };
const FULFILLMENT_ORDERS: NestedList = {
  name: "fulfillmentOrders",
  first: 2,
  selection: `id createdAt updatedAt status requestStatus fulfillAt fulfillBy orderName orderProcessedAt
    assignedLocation { name address1 address2 city province zip countryCode phone ${LOCATION} }
    deliveryMethod {
      id methodType presentedName serviceCode sourceReference minDeliveryDateTime maxDeliveryDateTime
      additionalInformation { instructions phone } brandedPromise { handle name }
    }
    destination { id firstName lastName company email phone address1 address2 city province zip countryCode ${LOCATION} }
    fulfillmentHolds { id handle reason reasonNotes displayReason heldByRequestingApp heldByApp { id title } }
    internationalDuties { incoterm }
    remainingLineItemsWeight { value unit }
    supportedActions { action externalUrl }
    ${page(FULFILLMENT_ORDER_LINE_ITEMS)} ${page(MERCHANT_REQUESTS)} ${page(FULFILLMENT_ORDER_FULFILLMENTS)}`,
};
const RETURN_LINE_ITEMS: NestedList = {
  name: "returnLineItems",
  first: 10,
  selection: `__typename id createdAt customerNote quantity processableQuantity processedQuantity refundableQuantity refundedQuantity
    unprocessedQuantity returnReasonNote returnReasonDefinition { id handle name deleted }
    ... on ReturnLineItem {
      fulfillmentLineItem { id ${LINE_ITEM_REF} } restockingFee { id percentage amountSet { ${MONEY} } }
      totalWeight { value unit } withCodeDiscountedTotalPriceSet { ${MONEY} }
    }
    ... on UnverifiedReturnLineItem { unitPrice { ${MONEY_V2} } }`,
};
const EXCHANGE_LINE_ITEMS: NestedList = {
  name: "exchangeLineItems",
  first: 5,
  selection: `id createdAt title quantity processableQuantity processedQuantity unprocessedQuantity productId variantId variantSku variantTitle
    lineItems { id name sku }`,
};
const REVERSE_FULFILLMENT_ORDER_LINE_ITEMS: NestedList = {
  name: "lineItems",
  first: 10,
  selection: `id createdAt totalQuantity fulfillmentLineItem { id lineItem { id name sku } } dispositions { id type quantity ${LOCATION} }`,
};
const REVERSE_DELIVERIES: NestedList = { name: "reverseDeliveries", first: 2, selection: "id createdAt" };
const REVERSE_FULFILLMENT_ORDERS: NestedList = {
  name: "reverseFulfillmentOrders",
  first: 2,
  selection: `id createdAt status thirdPartyConfirmation { status } ${page(REVERSE_FULFILLMENT_ORDER_LINE_ITEMS)} ${page(REVERSE_DELIVERIES)}`,
};
const RETURN_REFUNDS: NestedList = { name: "refunds", first: 5, selection: IDS };
const RETURN_TRANSACTIONS: NestedList = { name: "transactions", first: 5, selection: IDS };
const RETURNS: NestedList = {
  name: "returns",
  first: 2,
  selection: `id name status createdAt closedAt requestApprovedAt totalQuantity decline { reason note } ${STAFF}
    returnShippingFees { id amountSet { ${MONEY} } finalizedTaxAmountSet { ${MONEY} } }
    ${page(RETURN_LINE_ITEMS)} ${page(EXCHANGE_LINE_ITEMS)} ${page(REVERSE_FULFILLMENT_ORDERS)} ${page(RETURN_REFUNDS)} ${page(RETURN_TRANSACTIONS)}`,
};

// shortcut: without read_all_orders Shopify returns only the last 60 days of orders; request it when older orders matter.
const ORDERS = `#graphql
  query CompareOrders($after: String, $users: Boolean!, $payments: Boolean!, $subscriptions: Boolean!, $returns: Boolean!, $fulfillmentOrders: Boolean!, $paymentTerms: Boolean!, $mandates: Boolean!, $locations: Boolean!) {
    orders(first: 1, after: $after) {
      nodes {
        id legacyResourceId createdAt updatedAt processedAt closedAt cancelledAt cancelReason name number confirmationNumber
        email phone note tags test confirmed closed edited fullyPaid unpaid capturable refundable restockable fulfillable
        requiresShipping canMarkAsPaid canNotifyCustomer merchantEditable merchantEditableErrors estimatedTaxes dutiesIncluded
        taxesIncluded taxExempt productNetwork hasTimelineComment billingAddressMatchesShippingAddress customerAcceptsMarketing
        displayFinancialStatus displayFulfillmentStatus displayRequestedEditStatus returnStatus
        currencyCode presentmentCurrencyCode customerLocale sourceName sourceIdentifier registeredSourceUrl statusPageUrl
        cartToken checkoutToken clientIp poNumber discountCode discountCodes paymentGatewayNames
        currentSubtotalLineItemsQuantity subtotalLineItemsQuantity currentTotalWeight totalWeight
        customer { id defaultEmailAddress { emailAddress } }
        purchasingEntity {
          __typename
          ... on Customer { id defaultEmailAddress { emailAddress } }
          ... on PurchasingCompany { company { id name } contact { id } location { id name } }
        }
        app { id name }
        merchantOfRecordApp { id name }
        attribution { displayName handle icon }
        publication { id catalog { title } }
        retailLocation ${LOCATION_REF}
        ${STAFF}
        shippingAddress { ${ADDRESS} }
        billingAddress { ${ADDRESS} }
        displayAddress { ${ADDRESS} }
        customAttributes { key value }
        additionalFees { id name price { ${MONEY} } taxLines { ${TAX_LINE} } }
        alerts { title content icon severity dismissibleHandle actions { title url primary show } }
        cancellation { staffNote }
        customerJourneySummary {
          customerOrderIndex daysToConversion ready momentsCount { count precision }
          firstVisit { ${CUSTOMER_VISIT} } lastVisit { ${CUSTOMER_VISIT} } ${page(MOMENTS)}
        }
        disputes { id initiatedAs status }
        merchantBusinessEntity { id displayName companyName legalEntityId primary archived address { address1 address2 city province zip countryCode } }
        paymentCollectionDetails {
          additionalPaymentCollectionUrl
          vaultedPaymentMethods @include(if: $mandates) {
            id
            paymentInstrument {
              __typename
              ... on VaultCreditCard { brand lastDigits expiryMonth expiryYear expired name }
              ... on BankAccount { bankName accountType accountHolderType lastDigits }
              ... on VaultPaypalBillingAgreement { name paypalAccountEmail inactive }
            }
          }
        }
        paymentTerms @include(if: $paymentTerms) {
          id due dueInDays overdue paymentTermsName paymentTermsType translatedName draftOrder { id name } ${page(PAYMENT_SCHEDULES)}
        }
        risk { recommendation assessments { riskLevel provider { id title } facts { description sentiment } } }
        shopifyProtect { status eligibility { status } }
        fulfillmentsCount { count precision }
        transactionsCount { count precision }
        subtotalPriceSet { ${MONEY} }
        currentSubtotalPriceSet { ${MONEY} }
        cartDiscountAmountSet { ${MONEY} }
        currentCartDiscountAmountSet { ${MONEY} }
        totalDiscountsSet { ${MONEY} }
        currentTotalDiscountsSet { ${MONEY} }
        totalShippingPriceSet { ${MONEY} }
        currentShippingPriceSet { ${MONEY} }
        totalTaxSet { ${MONEY} }
        currentTotalTaxSet { ${MONEY} }
        totalPriceSet { ${MONEY} }
        currentTotalPriceSet { ${MONEY} }
        originalTotalPriceSet { ${MONEY} }
        originalTotalDutiesSet { ${MONEY} }
        currentTotalDutiesSet { ${MONEY} }
        originalTotalAdditionalFeesSet { ${MONEY} }
        currentTotalAdditionalFeesSet { ${MONEY} }
        totalRefundedSet { ${MONEY} }
        totalRefundedShippingSet { ${MONEY} }
        refundDiscrepancySet { ${MONEY} }
        totalReceivedSet { ${MONEY} }
        netPaymentSet { ${MONEY} }
        totalOutstandingSet { ${MONEY} }
        totalCapturableSet { ${MONEY} }
        totalTipReceivedSet { ${MONEY} }
        totalCashRoundingAdjustment { paymentSet { ${MONEY} } refundSet { ${MONEY} } }
        taxLines { ${TAX_LINE} }
        currentTaxLines { ${TAX_LINE} }
        shippingLine { ${SHIPPING_LINE} }
        ${page(LINE_ITEMS)}
        ${page(NON_FULFILLABLE_LINE_ITEMS)}
        ${page(SHIPPING_LINES)}
        ${page(DISCOUNT_APPLICATIONS)}
        ${page(ORDER_EVENTS)}
        ${page(LOCALIZED_FIELDS)}
        ${page(AGREEMENTS)}
        ${page(REQUESTED_EDITS)}
        ${page(FULFILLMENT_ORDERS, { directive: "@include(if: $fulfillmentOrders)" })}
        ${page(RETURNS, { directive: "@include(if: $returns)" })}
        fulfillments { ${FULFILLMENT_FIELDS} }
        transactions { ${TRANSACTION} }
        refunds { ${REFUND_FIELDS} }
        ${METAFIELDS}
      }
      pageInfo { hasNextPage endCursor }
    }
  }`;
const ORDER_LISTS: ListPath[] = [
  ...on("Order", LINE_ITEMS, NON_FULFILLABLE_LINE_ITEMS, SHIPPING_LINES, DISCOUNT_APPLICATIONS, ORDER_EVENTS, LOCALIZED_FIELDS, AGREEMENTS),
  ...on("Order", REQUESTED_EDITS),
  { path: "requestedOrderEdits[].lineItems.removals", owner: "RequestedOrderEdit", list: REQUESTED_EDIT_REMOVALS },
  { path: "customerJourneySummary.moments", owner: "Order", list: MOMENTS },
  { path: "paymentTerms.paymentSchedules", owner: "Order", list: PAYMENT_SCHEDULES },
  ...on("Order", FULFILLMENT_ORDERS),
  { path: "fulfillmentOrders[].lineItems", owner: "FulfillmentOrder", list: FULFILLMENT_ORDER_LINE_ITEMS },
  { path: "fulfillmentOrders[].merchantRequests", owner: "FulfillmentOrder", list: MERCHANT_REQUESTS },
  { path: "fulfillmentOrders[].fulfillments", owner: "FulfillmentOrder", list: FULFILLMENT_ORDER_FULFILLMENTS },
  ...on("Order", RETURNS),
  { path: "returns[].returnLineItems", owner: "Return", list: RETURN_LINE_ITEMS },
  { path: "returns[].exchangeLineItems", owner: "Return", list: EXCHANGE_LINE_ITEMS },
  { path: "returns[].reverseFulfillmentOrders", owner: "Return", list: REVERSE_FULFILLMENT_ORDERS },
  { path: "returns[].reverseFulfillmentOrders[].lineItems", owner: "ReverseFulfillmentOrder", list: REVERSE_FULFILLMENT_ORDER_LINE_ITEMS },
  { path: "returns[].reverseFulfillmentOrders[].reverseDeliveries", owner: "ReverseFulfillmentOrder", list: REVERSE_DELIVERIES },
  { path: "returns[].refunds", owner: "Return", list: RETURN_REFUNDS },
  { path: "returns[].transactions", owner: "Return", list: RETURN_TRANSACTIONS },
  { path: "fulfillments[].events", owner: "Fulfillment", list: FULFILLMENT_EVENTS },
  { path: "fulfillments[].fulfillmentLineItems", owner: "Fulfillment", list: FULFILLMENT_LINE_ITEMS },
  { path: "refunds[].refundLineItems", owner: "Refund", list: REFUND_LINE_ITEMS },
  { path: "refunds[].refundShippingLines", owner: "Refund", list: REFUND_SHIPPING_LINES },
  { path: "refunds[].orderAdjustments", owner: "Refund", list: ORDER_ADJUSTMENTS },
  { path: "refunds[].transactions", owner: "Refund", list: REFUND_TRANSACTIONS },
  ...on("Order", METAFIELD_LIST),
];

const ADDRESSES: NestedList = { name: "addressesV2", first: 10, selection: ADDRESS };
const CUSTOMER_EVENTS: NestedList = { name: "events", first: 5, selection: EVENT };
// The orders section holds the orders themselves.
const CUSTOMER_ORDERS: NestedList = { name: "orders", first: 10, selection: "id name" };
const CARD_BILLING_ADDRESS = "billingAddress { firstName lastName address1 city province provinceCode zip country countryCode }";
const PAYMENT_METHODS: NestedList = {
  name: "paymentMethods",
  first: 5,
  selection: `id createdAt revokedAt revokedReason
    instrument {
      __typename
      ... on CustomerCreditCard {
        brand name source maskedNumber firstDigits lastDigits virtualLastDigits expiryMonth expiryYear expiresSoon isRevocable ${CARD_BILLING_ADDRESS}
      }
      ... on CustomerShopPayAgreement { name maskedNumber lastDigits expiryMonth expiryYear expiresSoon inactive isRevocable ${CARD_BILLING_ADDRESS} }
      ... on CustomerPaypalBillingAgreement { paypalAccountEmail inactive isRevocable }
      ... on BankAccount { bankName accountType accountHolderType lastDigits }
    }`,
};
// shortcut: a store credit transaction's origin (the order transaction or gift card behind it) isn't read.
const STORE_CREDIT_TRANSACTIONS: NestedList = {
  name: "transactions",
  first: 10,
  selection: `__typename createdAt event amount { ${MONEY_V2} } balanceAfterTransaction { ${MONEY_V2} }`,
};
const STORE_CREDIT_ACCOUNTS: NestedList = {
  name: "storeCreditAccounts",
  first: 3,
  selection: `id createdAt balance { ${MONEY_V2} } ${page(STORE_CREDIT_TRANSACTIONS)}`,
};
const SUBSCRIPTION_CONTRACTS: NestedList = { name: "subscriptionContracts", first: 5, selection: "id status createdAt nextBillingDate" };
const CONSENT = `state optInLevel collectedFrom updatedAt sourceLocation ${LOCATION_REF}`;
// shortcut: per customer, the first 50 come per page; each extra page of a nested list is one more request.
const CUSTOMERS = `#graphql
  query CompareCustomers($after: String, $users: Boolean!, $paymentMethods: Boolean!, $storeCredit: Boolean!, $subscriptions: Boolean!, $merge: Boolean!, $locations: Boolean!) {
    customers(first: 50, after: $after) {
      nodes {
        id legacyResourceId createdAt updatedAt displayName firstName lastName note tags state verifiedEmail taxExempt taxExemptions locale
        canDelete dataSaleOptOut multipassIdentifier productSubscriberStatus
        numberOfOrders amountSpent { amount currencyCode }
        defaultEmailAddress {
          emailAddress marketingState marketingOptInLevel marketingUpdatedAt openTrackingLevel validFormat
          # Not read: marketingUnsubscribeUrl and openTrackingUrl, links Shopify signs afresh on every read.
          sourceLocation ${LOCATION_REF}
        }
        defaultPhoneNumber {
          phoneNumber
          smsMarketingConsent { ${CONSENT} }
          whatsAppMarketingConsent { ${CONSENT} }
        }
        defaultAddress { ${ADDRESS} }
        image { url }
        lastOrder { id name }
        identityProviderSubjects { id providerName subject }
        companyContactProfiles { id isMainContact title company { id name } }
        mergeable @include(if: $merge) { isMergeable reason errorFields mergeInProgress { jobId status resultingCustomerId } }
        statistics { predictedSpendTier rfmGroup }
        taxSettings { taxId }
        ${page(ADDRESSES)}
        ${page(CUSTOMER_EVENTS)}
        ${page(CUSTOMER_ORDERS)}
        ${page(PAYMENT_METHODS, { directive: "@include(if: $paymentMethods)" })}
        ${page(STORE_CREDIT_ACCOUNTS, { directive: "@include(if: $storeCredit)" })}
        ${page(SUBSCRIPTION_CONTRACTS, { directive: "@include(if: $subscriptions)" })}
        ${METAFIELDS}
      }
      pageInfo { hasNextPage endCursor }
    }
  }`;

const byHandle = (n: Node) => n.handle;
const allStoresHave = async (scope: string) => (await Promise.all(listStores().map((s) => hasScope(s, scope)))).every(Boolean);

// Some fields need a scope or a plan the install may not have (staff, Shopify Payments details, returns, ...), and Shopify
// refuses the whole query over one of them. Rather than guess scope names, ask each store for a sample: a field is read
// once every store answers without ACCESS_DENIED. Rechecked every 10 minutes, like tokens, to notice newly granted access.
const probes = new Map<string, { at: number; readable: Promise<boolean> }>();
async function allStoresCanRead(probe: string): Promise<boolean> {
  const answers = listStores().map((shop) => {
    const key = `${shop} ${probe}`;
    const cached = probes.get(key);
    if (cached && Date.now() - cached.at < 600_000) return cached.readable;
    const readable = gql(shop, probe, {}).then(
      () => true,
      (e) => {
        if (String(e).includes("ACCESS_DENIED")) return false;
        probes.set(key, { at: 0, readable }); // not an answer about access: ask again next time
        throw e;
      },
    );
    probes.set(key, { at: Date.now(), readable });
    return readable;
  });
  return (await Promise.all(answers)).every(Boolean);
}
/** Variables for a query's @include gates: name → a sample query that touches the gated field. */
const gates = (samples: Record<string, string>) => async () =>
  Object.fromEntries(await Promise.all(Object.entries(samples).map(async ([name, sample]) => [name, await allStoresCanRead(sample)])));

const ORDER_GATES = {
  users: "{ orders(first: 10) { nodes { staffMember { id } } } }",
  payments: "{ orders(first: 10) { nodes { transactions(first: 5) { shopifyPaymentsSet { refundSet { acquirerReferenceNumber } } } } } }",
  subscriptions: "{ orders(first: 10) { nodes { lineItems(first: 5) { nodes { contract { id } } } } } }",
  returns: "{ orders(first: 10) { nodes { returns(first: 1) { nodes { id } } } } }",
  fulfillmentOrders: "{ orders(first: 10) { nodes { fulfillmentOrders(first: 1) { nodes { id } } } } }",
  paymentTerms: "{ orders(first: 10) { nodes { paymentTerms { id } } } }",
  mandates: "{ orders(first: 10) { nodes { paymentCollectionDetails { vaultedPaymentMethods { id } } } } }",
  locations: "{ locations(first: 1) { nodes { id } } }",
};
const PRODUCT_GATES = {
  users: ORDER_GATES.users,
  locations: ORDER_GATES.locations,
  inventory: "{ inventoryItems(first: 1) { nodes { inventoryLevels(first: 1) { nodes { id } } } } }",
  shipping: "{ deliveryProfiles(first: 1) { nodes { id } } }",
  files: "{ files(first: 1) { nodes { fileStatus } } }",
};
const CUSTOMER_GATES = {
  users: ORDER_GATES.users,
  paymentMethods: "{ customers(first: 10) { nodes { paymentMethods(first: 1) { nodes { id } } } } }",
  // Accounts and their transactions are separate scopes: sample both.
  storeCredit: "{ customers(first: 10) { nodes { storeCreditAccounts(first: 1) { nodes { id transactions(first: 1) { nodes { createdAt } } } } } } }",
  subscriptions: "{ customers(first: 10) { nodes { subscriptionContracts(first: 1) { nodes { id } } } } }",
  merge: "{ customers(first: 10) { nodes { mergeable { isMergeable } } } }",
  locations: ORDER_GATES.locations,
};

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

/** Keys hand-picked products by handle; flatten would key them by position, so adding one would shift the rest. */
export function withSelectionHandles(node: Node): Node {
  const lift = (side: Node | null) => side && { ...side, selections: side.selections.nodes.map((s: Node) => ({ handle: s.product?.handle, ...s })) };
  return { ...node, sources: node.sources.map((s: Node) => (s.inclusion ? { ...s, inclusion: lift(s.inclusion), exclusion: lift(s.exclusion) } : s)) };
}

export const RESOURCES: Resource[] = [
  {
    id: "products",
    label: "Products",
    matchedOn: "handle",
    scope: "read_products",
    query: PRODUCTS,
    root: "products",
    type: "Product",
    key: byHandle,
    lists: PRODUCT_LISTS,
    // Like rollouts: read these only once every store has the scope, so both sides of a compare match.
    variables: async () => ({
      publications: await allStoresHave("read_publications"),
      sellingPlans: await allStoresHave("read_purchase_options"),
      ...(await gates(PRODUCT_GATES)()),
    }),
  },
  {
    id: "collections",
    label: "Collections",
    matchedOn: "handle",
    scope: "read_products",
    query: COLLECTIONS,
    root: "collections",
    key: byHandle,
    unwrap: withSelectionHandles,
    variables: async () => ({ publications: await allStoresHave("read_publications") }),
    lists: [
      ...on("Collection", COLLECTION_PRODUCTS, RESOURCE_PUBLICATIONS, UNPUBLISHED_PUBLICATIONS, METAFIELD_LIST),
      { path: "sources[].inclusion.selections", owner: "CollectionConditionsSource", list: INCLUSION_SELECTIONS },
      { path: "sources[].exclusion.selections", owner: "CollectionConditionsSource", list: EXCLUSION_SELECTIONS },
    ],
  },
  { id: "pages", label: "Pages", matchedOn: "handle", scope: "read_content", query: PAGES, root: "pages", key: byHandle, lists: on("Page", METAFIELD_LIST) },
  { id: "blogs", label: "Blogs", matchedOn: "handle", scope: "read_content", query: BLOGS, root: "blogs", key: byHandle, lists: on("Blog", METAFIELD_LIST) },
  {
    id: "articles",
    label: "Articles",
    scope: "read_content",
    matchedOn: "blog handle / article handle",
    query: ARTICLES,
    root: "articles",
    key: (n) => `${n.blog?.handle}/${n.handle}`,
    lists: on("Article", METAFIELD_LIST),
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
    lists: DISCOUNT_LISTS,
    // Rollouts need read_rollouts; read them only once every store has it, so both sides of a compare match.
    variables: async () => ({ rollouts: await allStoresHave("read_rollouts") }),
  },
  // Order names (#1001) are per store: the same name in two stores is a different order. Customers with the same email are treated as the same person.
  {
    id: "orders",
    label: "Orders",
    matchedOn: "order name",
    scope: "read_orders",
    query: ORDERS,
    root: "orders",
    type: "Order",
    key: (n) => n.name,
    lists: ORDER_LISTS,
    variables: gates(ORDER_GATES),
  },
  {
    id: "customers",
    label: "Customers",
    matchedOn: "email (else phone, else name)",
    scope: "read_customers",
    query: CUSTOMERS,
    root: "customers",
    key: (n) => n.defaultEmailAddress?.emailAddress ?? n.defaultPhoneNumber?.phoneNumber ?? n.displayName,
    lists: [
      ...on("Customer", ADDRESSES, CUSTOMER_EVENTS, CUSTOMER_ORDERS, PAYMENT_METHODS, STORE_CREDIT_ACCOUNTS),
      { path: "storeCreditAccounts[].transactions", owner: "StoreCreditAccount", list: STORE_CREDIT_TRANSACTIONS },
      ...on("Customer", SUBSCRIPTION_CONTRACTS, METAFIELD_LIST),
    ],
    variables: gates(CUSTOMER_GATES),
  },
  {
    id: "shop-metafields",
    label: "Shop metafields",
    scope: null,
    matchedOn: "the shop",
    key: () => "shop",
    load: async (shop) => [(await gql<{ shop: Node }>(shop, SHOP_METAFIELDS, {})).shop],
    lists: on("Shop", SHOP_METAFIELD_LIST),
  },
];

/** `query` (one record per page of `root`) turned into a read of the records with the IDs in `$ids`. */
export function byIdQuery(query: string, root: string, type: string): string {
  const head = `${root}(first: 1, after: $after) {`;
  const tail = "pageInfo { hasNextPage endCursor }";
  if (!query.includes("$after: String") || !query.includes(head) || query.lastIndexOf(tail) < query.indexOf(head)) {
    throw new Error(`${root}: query isn't one record per page`);
  }
  const at = query.indexOf(head);
  const body = query.slice(at + head.length).replace(/^(\s*)nodes \{/, `$1... on ${type} {`);
  const cut = body.lastIndexOf(tail);
  return (query.slice(0, at).replace("$after: String", "$ids: [ID!]!") + "nodes(ids: $ids) {" + body.slice(0, cut) + body.slice(cut + tail.length));
}

/** Lists the IDs cheaply, then reads the records several at a time, as many as the store's rate limit allows. */
async function fetchEach(shop: string, r: Resource, variables: Record<string, unknown>, complete: (n: Node) => Promise<void>): Promise<Node[]> {
  const ids = await paginate<{ id: string }>(shop, `query Ids($after: String) { ${r.root}(first: 250, after: $after) { nodes { id } pageInfo { hasNextPage endCursor } } }`, {}, r.root!);
  const one = byIdQuery(r.query!, r.root!, r.type!);
  const out: Node[] = [];
  let next = 0;
  const worker = async () => {
    while (next < ids.length) {
      const i = next++;
      const d = await gql<{ nodes: Node[] }>(shop, one, { ...variables, ids: [ids[i].id] });
      if (d.nodes[0]) await complete((out[i] = d.nodes[0]));
    }
  };
  await Promise.all(Array.from({ length: Math.min(ids.length, parallelism(shop)) }, worker));
  return out.filter(Boolean);
}

export async function fetchResource(shop: string, r: Resource): Promise<Entry[]> {
  const variables = (await r.variables?.()) ?? {};
  const complete = (n: Node) => completeLists(n, r.lists ?? [], (query, vars) => gql(shop, query, vars), variables);
  const nodes = r.load
    ? await r.load(shop)
    : r.type
      ? await fetchEach(shop, r, variables, complete)
      : await paginate<Node>(shop, r.query!, variables, r.root!);
  if (!r.type) for (const n of nodes) await complete(n);
  const raw = nodes.map((n) => {
    const value = r.unwrap ? r.unwrap(n) : n;
    return { key: r.key(n) || null, fields: flatten(value), all: flatten(value, "", {}, new Set()) };
  });
  const labels = await resolveReferences(shop, raw.flatMap((e) => gidsIn(e.fields)));
  return raw.map((e) => {
    const fields = storeNeutral(e.fields, labels, shop);
    return { key: e.key, handle: e.key ?? "", fields, details: detailsOf(unsigned(e.all), fields) };
  });
}
