// Plain constant (not imported from shopify.server.ts) so the CLI can run without the app.
// Keep in step with ApiVersion in shopify.server.ts.
const API_VERSION = "2026-10";
import type { Entry } from "./metaobject-diff.ts";
import { flatten } from "./flatten.ts";
import type { MetafieldDefinitionNode, MetaobjectDefinitionNode } from "./definitions.ts";

// Talks to the stores in STORES directly with the client credentials grant
// (works because the app and the stores belong to the same organization).

const tokens = new Map<string, { token: string; scopes: Set<string>; expiresAt: number }>();

/** Stores from STORES in .env. The client secret is only ever sent to these. */
export function listStores(): string[] {
  const stores = (process.env.STORES ?? "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  const invalid = stores.filter((s) => !/^[a-z0-9][a-z0-9-]*\.myshopify\.com$/.test(s));
  if (stores.length < 2 || invalid.length) {
    throw new Error(
      `STORES in .env must list at least two *.myshopify.com domains, comma-separated${
        invalid.length ? ` (invalid: ${invalid.join(", ")})` : ""
      }`,
    );
  }
  return stores;
}

async function getToken(shop: string): Promise<string> {
  return (await getAccess(shop)).token;
}

/** True if the store's installation has granted `scope` (a write scope implies its read scope). */
export async function hasScope(shop: string, scope: string): Promise<boolean> {
  const { scopes } = await getAccess(shop);
  return scopes.has(scope) || scopes.has(scope.replace(/^read_/, "write_"));
}

async function getAccess(shop: string) {
  const cached = tokens.get(shop);
  if (cached && cached.expiresAt > Date.now()) return cached;

  const res = await fetch(`https://${shop}/admin/oauth/access_token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "client_credentials",
      client_id: process.env.SHOPIFY_API_KEY ?? "",
      client_secret: process.env.SHOPIFY_API_SECRET ?? "",
    }),
  });
  if (!res.ok) {
    throw new Error(`Token request for ${shop} failed: ${res.status} ${await res.text()}`);
  }
  const { access_token, expires_in, scope } = await res.json();
  const access = {
    token: access_token as string,
    scopes: new Set(String(scope ?? "").split(",").map((s) => s.trim())),
    // A token carries the scopes granted when it was issued, so re-fetch every 10 minutes
    // to pick up newly approved scopes (and never keep one past its own expiry).
    expiresAt: Date.now() + Math.min(expires_in - 60, 600) * 1000,
  };
  tokens.set(shop, access);
  return access;
}

export async function gql<T>(shop: string, query: string, variables: object): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    let res: Response;
    try {
      res = await fetch(`https://${shop}/admin/api/${API_VERSION}/graphql.json`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Shopify-Access-Token": await getToken(shop),
        },
        body: JSON.stringify({ query, variables }),
      });
    } catch (e) {
      // A dropped connection: retry a read. Never a mutation, which may have gone through (an order made twice).
      if (attempt < 4 && !/^\s*mutation/.test(query)) {
        await new Promise((r) => setTimeout(r, 1000 * attempt));
        continue;
      }
      throw e;
    }
    const json = await res.json();
    const bucket = json?.extensions?.cost?.throttleStatus?.maximumAvailable;
    if (bucket) buckets.set(shop, bucket);
    const wait = throttleWaitMs(json);
    // Sections load side by side, so their queries can outrun the store's rate limit: wait for it to refill.
    if ((wait !== null || res.status === 429) && attempt < 20) {
      await new Promise((r) => setTimeout(r, wait ?? 2000));
      continue;
    }
    if (!res.ok || json.errors) {
      throw new Error(`${shop}: ${JSON.stringify(json.errors ?? json)}`);
    }
    return json.data;
  }
}

const buckets = new Map<string, number>();
/** Requests to send to `shop` at once: about one per 1000 points of its rate limit (2000 on most plans, more on Plus and dev stores). */
export function parallelism(shop: string): number {
  return Math.max(1, Math.min(10, Math.floor((buckets.get(shop) ?? 1000) / 1000)));
}

/** How long until the store's rate limit has room for this query again, or null if it wasn't throttled. */
export function throttleWaitMs(json: { errors?: { extensions?: { code?: string } }[]; extensions?: { cost?: { requestedQueryCost?: number; throttleStatus?: { currentlyAvailable: number; restoreRate: number } } } }): number | null {
  if (!json?.errors?.some((e) => e.extensions?.code === "THROTTLED")) return null;
  const cost = json.extensions?.cost;
  const t = cost?.throttleStatus;
  if (!t || !cost?.requestedQueryCost) return 1000;
  return Math.max(500, Math.ceil(((cost.requestedQueryCost - t.currentlyAvailable) / t.restoreRate) * 1000) + 200);
}

type RawField = { key: string; type: string; value: string | null };
type ResolvedNode = {
  __typename: string;
  id: string;
  type?: string;
  handle?: string;
  filename?: string;
  url?: string;
  image?: { url: string } | null;
  blog?: { handle: string };
  sku?: string | null;
  title?: string;
  product?: { handle: string };
} | null;

const ENTRIES_QUERY = `#graphql
  query CompareEntries($type: String!, $after: String) {
    metaobjects(type: $type, first: 100, after: $after) {
      nodes {
        id handle displayName createdAt updatedAt
        capabilities { publishable { status } onlineStore { templateSuffix } }
        fields { key type value }
      }
      pageInfo { hasNextPage endCursor }
    }
  }`;

const RESOLVE_QUERY = `#graphql
  query CompareResolveReferences($ids: [ID!]!) {
    nodes(ids: $ids) {
      __typename
      id
      ... on Metaobject { type handle }
      ... on Product { handle }
      ... on Collection { handle }
      ... on Page { handle }
      ... on Blog { handle }
      ... on Article { handle blog { handle } }
      ... on ProductVariant { sku title product { handle } }
      ... on MediaImage { image { url } }
      ... on GenericFile { url }
      ... on Video { filename }
    }
  }`;

const isReference = (fieldType: string) => fieldType.includes("reference");

function referencedIds(field: RawField): string[] {
  if (!field.value || !isReference(field.type)) return [];
  return field.type.startsWith("list.") ? JSON.parse(field.value) : [field.value];
}

// Reference values are store-specific GIDs, so compare what they point at instead.
// Anything we can't resolve keeps its raw GID and will (correctly) show as a difference.
function referenceLabel(node: ResolvedNode, gid: string): string {
  if (!node) return gid;
  if (node.product) return `${node.__typename}:${node.product.handle}/${node.sku || node.title}`;
  if (node.blog) return `${node.__typename}:${node.blog.handle}/${node.handle}`;
  const fileUrl = node.image?.url ?? node.url;
  const name = node.handle ?? node.filename ?? fileUrl?.split("?")[0].split("/").pop();
  if (!name) return gid;
  return `${node.__typename}:${node.type ? `${node.type}/` : ""}${name}`;
}

export async function resolveReferences(shop: string, ids: string[]) {
  const labels = new Map<string, string>();
  const unique = [...new Set(ids)];
  for (let i = 0; i < unique.length; i += 250) {
    const chunk = unique.slice(i, i + 250);
    const data = await gql<{ nodes: ResolvedNode[] }>(shop, RESOLVE_QUERY, { ids: chunk });
    chunk.forEach((gid, j) => labels.set(gid, referenceLabel(data.nodes[j], gid)));
  }
  return labels;
}

type Page<T> = { nodes: T[]; pageInfo: { hasNextPage: boolean; endCursor: string | null } };

/** Runs a connection query page by page; the query's only connection must take `$after`. */
export async function paginate<T>(shop: string, query: string, variables: object, root: string): Promise<T[]> {
  const all: T[] = [];
  let after: string | null = null;
  do {
    const data: Record<string, Page<T>> = await gql(shop, query, { ...variables, after });
    all.push(...data[root].nodes);
    after = data[root].pageInfo.hasNextPage ? data[root].pageInfo.endCursor : null;
  } while (after);
  return all;
}

const METAOBJECT_DEFINITIONS_QUERY = `#graphql
  query CompareMetaobjectDefinitions($after: String) {
    metaobjectDefinitions(first: 50, after: $after) {
      nodes {
        id
        createdAt
        updatedAt
        metaobjectsCount
        hasThumbnailField
        type
        name
        description
        displayNameKey
        access { admin storefront }
        capabilities {
          publishable { enabled }
          translatable { enabled }
          renderable { enabled }
          onlineStore { enabled }
        }
        fieldDefinitions {
          key
          name
          description
          required
          type { name }
          validations { name value }
        }
      }
      pageInfo { hasNextPage endCursor }
    }
  }`;

const METAFIELD_DEFINITIONS_QUERY = `#graphql
  query CompareMetafieldDefinitions($ownerType: MetafieldOwnerType!, $after: String) {
    metafieldDefinitions(ownerType: $ownerType, first: 100, after: $after) {
      nodes {
        id
        metafieldsCount
        validationStatus
        useAsCollectionCondition
        namespace
        key
        name
        description
        ownerType
        type { name }
        validations { name value }
        pinnedPosition
        access { admin storefront customerAccount }
        capabilities {
          smartCollectionCondition { enabled }
          adminFilterable { enabled }
          uniqueValues { enabled }
        }
      }
      pageInfo { hasNextPage endCursor }
    }
  }`;

// Owner type → scope needed to see its metafield definitions. Without the scope Shopify
// returns an empty list (not an error), which would look like "all definitions removed".
// Draft orders are left out: they aren't snapshotted.
export const METAFIELD_OWNER_SCOPES: Record<string, string | null> = {
  SHOP: null,
  PRODUCT: "read_products",
  PRODUCTVARIANT: "read_products",
  COLLECTION: "read_products",
  PAGE: "read_content",
  BLOG: "read_content",
  ARTICLE: "read_content",
  DISCOUNT: "read_discounts",
  ORDER: "read_orders",
  CUSTOMER: "read_customers",
};

/** All metaobject definitions, plus metafield definitions for the given owner types. */
export async function fetchDefinitions(shop: string, ownerTypes: string[]) {
  const [metaobjects, ...metafieldsByOwner] = await Promise.all([
    paginate<MetaobjectDefinitionNode>(shop, METAOBJECT_DEFINITIONS_QUERY, {}, "metaobjectDefinitions"),
    ...ownerTypes.map((ownerType) =>
      paginate<MetafieldDefinitionNode>(shop, METAFIELD_DEFINITIONS_QUERY, { ownerType }, "metafieldDefinitions"),
    ),
  ]);
  return { metaobjects, metafields: metafieldsByOwner.flat() };
}

/** Every entry of a metaobject type in one store, keyed by `keyField`, or by handle when no key field is given. */
export async function fetchEntries(shop: string, type: string, keyField?: string): Promise<Entry[]> {
  const raw = await paginate<{ handle: string; fields: RawField[] } & Record<string, unknown>>(shop, ENTRIES_QUERY, { type }, "metaobjects");

  const labels = await resolveReferences(shop, raw.flatMap((e) => e.fields.flatMap(referencedIds)));

  return raw.map((entry) => {
    const fields: Record<string, string | null> = {};
    const fieldTypes: Record<string, string> = {};
    const { fields: rawFields, handle, ...own } = entry;
    const details = flatten(own, "", {}, new Set());
    for (const field of rawFields) {
      fieldTypes[field.key] = field.type;
      const ids = referencedIds(field);
      fields[field.key] = !ids.length
        ? field.value
        : field.type.startsWith("list.")
          ? JSON.stringify(ids.map((id) => labels.get(id) ?? id))
          : (labels.get(ids[0]) ?? ids[0]);
      if (fields[field.key] !== field.value) details[`field.${field.key}`] = field.value; // the raw IDs behind a reference
    }
    return { key: (keyField ? fields[keyField] : handle) || null, handle, fields, fieldTypes, details };
  });
}
