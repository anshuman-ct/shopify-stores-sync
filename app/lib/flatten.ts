// Turns any GraphQL record (product, page, discount, ...) into flat `path: value`
// lines that diffEntries can compare, without knowing the record's shape.
// Pure, so it can be unit-tested.

// Store-specific or noisy values that would make every store look different; snapshots keep them as details.
const SKIPPED_KEYS = new Set(["id", "legacyResourceId", "createdAt", "updatedAt", "publishedAt", "publishDate"]);

// A sales channel's catalog is titled "Channel Catalog <store-specific number> for Online Store": the channel is the rest.
const CATALOG_TITLE = /Channel Catalog \d+ for /g;
export const channelName = (title: string) => title.replace(CATALOG_TITLE, "");

/** Natural key of an element in a list, so list items pair up by identity, not position. */
export function elementKey(item: Record<string, unknown>, index: number): string {
  if (typeof item.namespace === "string" && typeof item.key === "string") return `${item.namespace}.${item.key}`;
  for (const k of ["handle", "path", "code", "sku", "title", "name", "key"]) {
    if (typeof item[k] === "string" && item[k]) return item[k] as string;
  }
  // Stock levels by their location, and publications by their sales channel: the same in every store, unlike positions.
  type Channels = { channels?: { nodes?: { name?: unknown }[] } };
  const o = item as { location?: { name?: unknown }; publication?: Channels & { catalog?: { title?: unknown } }; catalog?: { title?: unknown } } & Channels;
  const nested = o.location?.name ?? o.publication?.channels?.nodes?.[0]?.name ?? o.channels?.nodes?.[0]?.name ?? o.publication?.catalog?.title ?? o.catalog?.title;
  if (typeof nested === "string" && nested) return channelName(nested);
  return String(index);
}

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/** `skipped`: keys left out; pass an empty set to keep everything (a store's own details). */
export function flatten(value: unknown, prefix = "", out: Record<string, string | null> = {}, skipped: Set<string> = SKIPPED_KEYS) {
  // Connections ({ nodes: [...] } / { edges: [{ node }] }) are just lists.
  if (isObject(value) && Array.isArray(value.nodes)) return flatten(value.nodes, prefix, out, skipped);
  if (isObject(value) && Array.isArray(value.edges)) {
    return flatten((value.edges as { node: unknown }[]).map((e) => e.node), prefix, out, skipped);
  }

  if (Array.isArray(value)) {
    if (!value.some(isObject)) {
      out[prefix] = value.length ? JSON.stringify(value) : null;
      return out;
    }
    const seen = new Map<string, number>();
    value.forEach((item, i) => {
      let key = isObject(item) ? elementKey(item, i) : String(i);
      const n = (seen.get(key) ?? 0) + 1;
      seen.set(key, n);
      if (n > 1) key = `${key}#${n}`; // duplicate natural keys stay visible instead of overwriting
      flatten(item, prefix ? `${prefix}[${key}]` : `[${key}]`, out, skipped);
    });
    return out;
  }

  if (isObject(value)) {
    for (const [k, v] of Object.entries(value)) {
      if (!skipped.has(k)) flatten(v, prefix ? `${prefix}.${k}` : k, out, skipped);
    }
    return out;
  }

  if (prefix) out[prefix] = value == null ? null : String(value);
  return out;
}

const GID = /gid:\/\/shopify\/[A-Za-z]+\/\d+/g;
// Originals in Shopify's storage bucket: their links are re-signed on every read.
const SIGNED_URL = /https:\/\/shopify-shop-assets\.storage\.googleapis\.com\/[^\s"'<>)]+/g;
// Files on Shopify's CDN, and those originals.
const CDN_URL = new RegExp(`https://cdn\\.shopify\\.com/[^\\s"'<>)]+|${SIGNED_URL.source}`, "g");

/** `flat` with signed storage links cut to the file's address, so reading the same file twice gives the same value. */
export const unsigned = (flat: Record<string, string | null>) =>
  Object.fromEntries(Object.entries(flat).map(([k, v]) => [k, v?.replace(SIGNED_URL, (url) => url.split("?")[0]) ?? null]));

// Customer account links embed the store's numeric shop ID: https://shopify.com/81301307530/account/orders
const ACCOUNT_URL = /https:\/\/shopify\.com\/\d+\//g;

export function gidsIn(fields: Record<string, string | null>): string[] {
  return Object.values(fields).flatMap((v) => v?.match(GID) ?? []);
}

/**
 * Removes what differs between stores even when the content is the same:
 * Shopify IDs become what they point at (labels), CDN URLs become file names,
 * and the store's own domain and account-URL shop ID become {store}.
 */
export function storeNeutral(
  fields: Record<string, string | null>,
  labels: Map<string, string>,
  shop: string,
): Record<string, string | null> {
  return Object.fromEntries(
    Object.entries(fields).map(([k, v]) => [
      k,
      v
        ?.replace(GID, (gid) => labels.get(gid) ?? gid)
        .replace(CDN_URL, (url) => `file:${url.split("?")[0].split("/").pop()}`)
        .replace(ACCOUNT_URL, "https://shopify.com/{store}/")
        .replace(CATALOG_TITLE, "")
        .replaceAll(shop, "{store}") ?? null,
    ]),
  );
}
