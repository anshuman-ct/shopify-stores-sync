// Writes merged snapshot edits to their target store. Each item is checked first:
// if the store already matches, nothing is written; if it no longer looks like the
// snapshot's before-state, the item is skipped instead of overwriting someone's
// later edit. Then it's written and read back. Nothing is ever deleted.
import { fetchDefinitions, fetchEntries, gql, hasScope, listStores } from "./stores.server.ts";
import { definitionEntries } from "./definitions.ts";
import { elementKey, storeNeutral } from "./flatten.ts";
import { RESOURCES, completeLists, fetchResource, page, type NestedList } from "./resources.server.ts";
import { sameFields, type ChangeItem, type ChangeSet } from "./changeset.ts";
import { HANDLE_FIELD, type Entry } from "./metaobject-diff.ts";

export type Outcome = "applied" | "would apply" | "in sync" | "recorded" | "skipped" | "failed";
/** Outcomes that don't need anyone's attention. */
export const OK_OUTCOMES: Outcome[] = ["applied", "would apply", "in sync", "recorded"];
export type ItemResult = { item: ChangeItem; outcome: Outcome; detail: string };

/** Label, key description and read scope of a compare-page section. */
export function sectionMeta(section: string, keyField?: string): { label: string; matchedOn: string; scope: string | null } {
  if (section.startsWith("metaobject:")) {
    return { label: `Metaobjects · ${section.slice("metaobject:".length)}`, matchedOn: keyField ?? "handle", scope: null };
  }
  if (section === "definitions") return { label: "Definitions", matchedOn: "metaobject type / metafield owner + namespace.key", scope: null };
  const r = RESOURCES.find((x) => x.id === section);
  if (!r) throw new Error(`Unknown section ${section}`);
  return { label: r.label, matchedOn: r.matchedOn, scope: r.scope };
}

/** One section's records in `shop`, read the same way the compare page reads them. */
export async function loadSection(shop: string, section: string, opts: { keyField?: string; ownerTypes?: string[] } = {}) {
  if (section.startsWith("metaobject:")) return fetchEntries(shop, section.slice("metaobject:".length), opts.keyField);
  if (section === "definitions") {
    const d = await fetchDefinitions(shop, opts.ownerTypes ?? []);
    return definitionEntries(d.metaobjects, d.metafields);
  }
  const r = RESOURCES.find((x) => x.id === section);
  if (!r) throw new Error(`Unknown section ${section}`);
  return fetchResource(shop, r);
}

type Node = { id: string; handle?: string; sku?: string | null; title?: string; blog?: { handle: string } } | null;

const TARGET_VARIANTS: NestedList = { name: "variants", first: 250, selection: "id sku title selectedOptions { name value }" };
type TargetProduct = {
  id: string;
  options: { id: string; name: string; optionValues: { id: string; name: string }[] }[];
  variants: { nodes: { id: string; sku: string | null; title: string; selectedOptions: { name: string; value: string }[] }[] };
};

/** The target's product with every variant (null if it has none by that handle). */
async function targetProduct(shop: string, handle: string): Promise<TargetProduct | null> {
  const d = await gql<{ p: TargetProduct | null }>(
    shop,
    `query($h: String!) { p: productByIdentifier(identifier: {handle: $h}) { id options { id name optionValues { id name } } ${page(TARGET_VARIANTS)} } }`,
    { h: handle },
  );
  if (d.p) await completeLists(d.p, [{ path: "variants", owner: "Product", list: TARGET_VARIANTS }], (q, v) => gql(shop, q, v));
  return d.p;
}

/** Turns a store-neutral label like "Product:red-snowboard" back into the target store's ID. */
export async function resolveLabel(shop: string, label: string): Promise<string> {
  if (label.startsWith("gid://")) throw new Error(`${label} couldn't be identified in the source store`);
  const colon = label.indexOf(":");
  const kind = label.slice(0, colon);
  const rest = label.slice(colon + 1);
  const slash = rest.indexOf("/");
  const [first, second] = slash < 0 ? [rest, ""] : [rest.slice(0, slash), rest.slice(slash + 1)];

  let id: string | undefined;
  if (kind === "Metaobject") {
    const d = await gql<{ m: Node }>(shop, `query($t: String!, $h: String!) { m: metaobjectByHandle(handle: {type: $t, handle: $h}) { id } }`, { t: first, h: second });
    id = d.m?.id;
  } else if (kind === "Product") {
    const d = await gql<{ p: Node }>(shop, `query($h: String!) { p: productByIdentifier(identifier: {handle: $h}) { id } }`, { h: first });
    id = d.p?.id;
  } else if (kind === "ProductVariant") {
    id = (await targetProduct(shop, first))?.variants.nodes.find((v) => v.sku === second || v.title === second)?.id;
  } else if (kind === "Collection") {
    const d = await gql<{ c: Node }>(shop, `query($h: String!) { c: collectionByIdentifier(identifier: {handle: $h}) { id } }`, { h: first });
    id = d.c?.id;
  } else if (kind === "Page" || kind === "Blog" || kind === "Article") {
    const root = kind === "Page" ? "pages" : kind === "Blog" ? "blogs" : "articles";
    const handle = kind === "Article" ? second : first;
    const d = await gql<Record<string, { nodes: Node[] }>>(
      shop,
      `query($q: String!) { r: ${root}(first: 10, query: $q) { nodes { id handle ${kind === "Article" ? "blog { handle }" : ""} } } }`,
      { q: `handle:${handle}` },
    );
    id = d.r.nodes.find((n) => n?.handle === handle && (kind !== "Article" || n?.blog?.handle === first))?.id;
  } else {
    // shortcut: files can't be looked up without the read_files scope; add it to support file references.
    throw new Error(`${label}: references to ${kind} can't be applied yet`);
  }
  if (!id) throw new Error(`${label} doesn't exist in ${shop}; promote it first`);
  return id;
}

/** Undoes storeNeutral for a value written to `shop`, refusing what can't be mapped back. */
function forStore(shop: string, value: string): string {
  // shortcut: CDN files (file:<name>) and customer-account links can't be mapped back; needs read_files and the shop ID.
  if (/(^|[\s"'(=])file:[^\s"'<>)]+/.test(value) || value.includes("shopify.com/{store}/")) {
    throw new Error("contains a Shopify file or customer-account link, which can't be applied yet");
  }
  return value.replaceAll("{store}", shop);
}

/** A metaobject or metafield value with its references rewritten to the target store's IDs. */
async function targetValue(shop: string, type: string | undefined, value: string | null): Promise<string> {
  if (value === null) return ""; // empty string clears a field
  if (!type?.includes("reference")) return forStore(shop, value);
  if (!type.startsWith("list.")) return resolveLabel(shop, value);
  return JSON.stringify(await Promise.all((JSON.parse(value) as string[]).map((l) => resolveLabel(shop, l))));
}

/** Runs a mutation aliased `r`, throws its user errors, and returns its payload. */
async function mutate<T = object>(shop: string, query: string, variables: Record<string, unknown>): Promise<T> {
  const data = await gql<{ r: T & { userErrors: { field?: string[] | null; message: string }[] } }>(shop, query, variables);
  const errors = data.r.userErrors;
  if (errors.length) throw new Error(errors.map((e) => `${e.field?.join(".") ?? ""}: ${e.message}`).join("; "));
  return data.r;
}

/** Fields the PR changes: every non-empty field when the record is new. */
const changedFields = (item: ChangeItem) =>
  item.status === "added"
    ? Object.keys(item.after.fields).filter((k) => item.after.fields[k] !== null)
    : item.changes.map((c) => c.field).filter((f) => f !== HANDLE_FIELD);

type Writer = {
  /** The target's records in the item's section. */
  load: (shop: string, item: ChangeItem) => Promise<Entry[]>;
  /** Writes the item (in a dry run, only checks it can); returns what it writes. Throws to refuse. */
  write: (shop: string, item: ChangeItem, current: Entry | undefined, dryRun: boolean) => Promise<string>;
  /** Fields Shopify computes (e.g. a smart collection's products): left out of the before/after checks. */
  derived?: (field: string, item: ChangeItem) => boolean;
};

/**
 * Applies one section's items. The section is read from the store once before writing and once after, not
 * per item: per item, a PR with hundreds of records re-read the growing section hundreds of times.
 */
export async function applySection(shop: string, items: ChangeItem[], dryRun: boolean, writer: Writer): Promise<ItemResult[]> {
  const own = (e: Entry, item: ChangeItem): Entry =>
    writer.derived ? { ...e, fields: Object.fromEntries(Object.entries(e.fields).filter(([k]) => !writer.derived!(k, item))) } : e;
  const same = (a: Entry, b: Entry, item: ChangeItem) => sameFields(own(a, item), own(b, item));
  // Every item of a section loads the same way (load only looks at its section and match field).
  const read = async () => {
    const byKey = new Map<string, Entry>();
    for (const e of await writer.load(shop, items[0])) if (e.key && !byKey.has(e.key)) byKey.set(e.key, e);
    return byKey;
  };

  const results: ItemResult[] = [];
  const written: { at: number; wrote: string }[] = [];
  const before = await read();
  for (const item of items) {
    const current = before.get(item.key);
    const result = await (async (): Promise<ItemResult | string> => {
      // Snapshot PRs, and promotions applied earlier, land here: nothing to write.
      if (current && same(current, item.after, item)) return { item, outcome: "in sync", detail: `${shop} already matches` };
      if (item.status === "added" && current) return { item, outcome: "skipped", detail: `already exists in ${shop}` };
      if (item.status === "modified") {
        if (!current) return { item, outcome: "skipped", detail: `was deleted in ${shop} after the PR was raised` };
        if (!same(current, item.before!, item)) return { item, outcome: "skipped", detail: `changed in ${shop} after the PR was raised; raise a new PR` };
      }
      try {
        const wrote = (await writer.write(shop, item, current, dryRun)) || "the handle";
        return dryRun ? { item, outcome: "would apply", detail: `would write ${wrote}` } : wrote;
      } catch (e) {
        return { item, outcome: "failed", detail: e instanceof Error ? e.message : String(e) };
      }
    })();
    if (typeof result === "string") {
      written.push({ at: results.length, wrote: result });
      results.push({ item, outcome: "failed", detail: "written; not read back yet" });
    } else results.push(result);
    console.log(`[apply] ${item.label} · ${item.key}: ${typeof result === "string" ? `wrote ${result}` : `${result.outcome}: ${result.detail}`}`);
  }
  if (!written.length) return results;

  let after: Map<string, Entry>;
  try {
    after = await read();
  } catch (e) {
    for (const w of written) results[w.at].detail = `written, but reading it back failed: ${e instanceof Error ? e.message : String(e)}`;
    return results;
  }
  for (const { at, wrote } of written) {
    const item = results[at].item;
    const e = after.get(item.key);
    results[at] = e && same(e, item.after, item)
      ? { item, outcome: "applied", detail: `wrote ${wrote}` }
      : { item, outcome: "failed", detail: `written, but ${shop} still differs from the PR; check it in admin` };
    if (results[at].outcome === "failed") console.log(`[apply] ${item.label} · ${item.key}: failed: ${results[at].detail}`);
  }
  return results;
}

// ---- Metaobject entries ----

const metaobjectWriter: Writer = {
  load: (shop, item) => fetchEntries(shop, item.section.slice("metaobject:".length), item.matchedOn === "handle" ? undefined : item.matchedOn),
  async write(shop, item, current, dryRun) {
    const keys = changedFields(item);
    const fields = await Promise.all(
      keys.map(async (key) => ({ key, value: await targetValue(shop, item.after.fieldTypes?.[key], item.after.fields[key]) })),
    );
    const handleChanged = item.changes.some((c) => c.field === HANDLE_FIELD);
    if (!dryRun) {
      await mutate(
        shop,
        `mutation($handle: MetaobjectHandleInput!, $metaobject: MetaobjectUpsertInput!) {
          r: metaobjectUpsert(handle: $handle, metaobject: $metaobject) { userErrors { field message } }
        }`,
        {
          handle: { type: item.section.slice("metaobject:".length), handle: current?.handle ?? item.after.handle },
          metaobject: { fields, ...(handleChanged ? { handle: item.after.handle } : {}) },
        },
      );
    }
    return keys.join(", ");
  },
};

// ---- Pages, blogs, articles, redirects ----

type Fields = Record<string, string | null>;
const bool = (v: string | null | undefined) => (v == null ? undefined : v === "true");
const html = (shop: string, v: string | null | undefined) => (v == null ? null : forStore(shop, v));

/** MetafieldInputs for the record's metafields (flattened as <prefix>metafields[ns.key].*, e.g. prefix "variants[Red]."). */
async function metafieldInputs(shop: string, item: ChangeItem, prefix = "") {
  const ids = new Set(
    [...Object.keys(item.after.fields), ...Object.keys(item.before?.fields ?? {})]
      .filter((k) => k.startsWith(prefix))
      .map((k) => /^metafields\[(.+?)\]\./.exec(k.slice(prefix.length))?.[1])
      .filter((id): id is string => !!id),
  );
  const inputs = [];
  for (const id of ids) {
    const f = (name: string) => item.after.fields[`${prefix}metafields[${id}].${name}`];
    if (f("value") == null) {
      if (item.before?.fields[`${prefix}metafields[${id}].value`] != null) throw new Error(`removing metafield ${id} isn't applied (deletes are never applied)`);
      continue;
    }
    inputs.push({ namespace: f("namespace"), key: f("key"), type: f("type"), value: await targetValue(shop, f("type") ?? undefined, f("value")) });
  }
  return inputs;
}

/**
 * The record's image for an input, when the PR changes it. A PR records an image only as file:<name>, so its address
 * comes from the same record (`label`, e.g. Collection:summer) on another store in STORES that has that file: the store
 * it was promoted from. Shopify downloads it from there.
 */
async function imageFrom(shop: string, item: ChangeItem, label: string): Promise<{ url: string; altText: string | null } | undefined> {
  if (!changedFields(item).some((k) => k.startsWith("image."))) return undefined;
  const file = item.after.fields["image.url"];
  // shortcut: removing an image needs a null input whose shape isn't settled; remove it in admin.
  if (!file) throw new Error("removing an image isn't applied yet; remove it in admin");
  for (const store of listStores().filter((s) => s !== shop)) {
    const id = await resolveLabel(store, label).catch(() => null);
    if (!id) continue;
    const d = await gql<{ n: { image?: { url: string } | null } | null }>(
      store,
      `query($id: ID!) { n: node(id: $id) { ... on Collection { image { url } } ... on Article { image { url } } } }`,
      { id },
    );
    const url = d.n?.image?.url;
    if (url && storeNeutral({ url }, new Map(), store).url === file) return { url, altText: item.after.fields["image.altText"] };
  }
  throw new Error(`${file} isn't on ${label} in any other store to copy it from`);
}

async function redirectId(shop: string, path: string): Promise<string> {
  const d = await gql<{ r: { nodes: { id: string; path: string }[] } }>(
    shop,
    `query($q: String!) { r: urlRedirects(first: 10, query: $q) { nodes { id path } } }`,
    { q: `path:${JSON.stringify(path)}` },
  );
  const id = d.r.nodes.find((n) => n.path === path)?.id;
  if (!id) throw new Error(`redirect ${path} doesn't exist in ${shop}`);
  return id;
}

/** Create-or-update writer for a content resource. `kind` is the mutation prefix (pageCreate, pageUpdate, ...). */
function contentWriter(
  kind: "page" | "blog" | "article" | "urlRedirect",
  findId: (shop: string, key: string) => Promise<string>,
  input: (shop: string, f: Fields, item: ChangeItem) => Promise<Record<string, unknown>>,
): Writer {
  const T = kind[0].toUpperCase() + kind.slice(1);
  const [createType, updateType] = kind === "urlRedirect" ? ["UrlRedirectInput", "UrlRedirectInput"] : [`${T}CreateInput`, `${T}UpdateInput`];
  return {
    load: (shop, item) => loadSection(shop, item.section),
    async write(shop, item, current, dryRun) {
      const data = await input(shop, item.after.fields, item);
      const id = current ? await findId(shop, item.key) : null;
      if (!dryRun) {
        await (id
          ? mutate(shop, `mutation($id: ID!, $input: ${updateType}!) { r: ${kind}Update(id: $id, ${kind}: $input) { userErrors { field message } } }`, { id, input: data })
          : mutate(shop, `mutation($input: ${createType}!) { r: ${kind}Create(${kind}: $input) { userErrors { field message } } }`, { input: data }));
      }
      return changedFields(item).join(", ");
    },
  };
}

const pageWriter = contentWriter("page", (shop, key) => resolveLabel(shop, `Page:${key}`), async (shop, f, item) => ({
  title: f.title,
  handle: f.handle,
  body: html(shop, f.body),
  isPublished: bool(f.isPublished),
  templateSuffix: f.templateSuffix,
  metafields: await metafieldInputs(shop, item),
}));

const blogWriter = contentWriter("blog", (shop, key) => resolveLabel(shop, `Blog:${key}`), async (shop, f, item) => ({
  title: f.title,
  handle: f.handle,
  commentPolicy: f.commentPolicy ?? undefined,
  templateSuffix: f.templateSuffix,
  metafields: await metafieldInputs(shop, item),
}));

const articleWriter = contentWriter("article", (shop, key) => resolveLabel(shop, `Article:${key}`), async (shop, f, item) => {
  const image = await imageFrom(shop, item, `Article:${item.key}`);
  return {
    ...(image ? { image } : {}),
    blogId: await resolveLabel(shop, `Blog:${f["blog.handle"]}`),
    title: f.title,
    handle: f.handle,
    body: html(shop, f.body),
    summary: html(shop, f.summary),
    tags: f.tags ? JSON.parse(f.tags) : [],
    isPublished: bool(f.isPublished),
    templateSuffix: f.templateSuffix,
    author: { name: f["author.name"] },
    metafields: await metafieldInputs(shop, item),
  };
});

const redirectWriter = contentWriter("urlRedirect", redirectId, async (shop, f) => ({ path: f.path, target: html(shop, f.target) }));

// ---- Shop metafields ----

async function setMetafields(shop: string, ownerId: string, metafields: Awaited<ReturnType<typeof metafieldInputs>>) {
  for (let i = 0; i < metafields.length; i += 25) {
    // metafieldsSet takes at most 25 at a time
    await mutate(shop, `mutation($m: [MetafieldsSetInput!]!) { r: metafieldsSet(metafields: $m) { userErrors { field message } } }`, {
      m: metafields.slice(i, i + 25).map((m) => ({ ...m, ownerId })),
    });
  }
}

const shopMetafieldWriter: Writer = {
  load: (shop, item) => loadSection(shop, item.section),
  async write(shop, item, _current, dryRun) {
    const metafields = await metafieldInputs(shop, item);
    const { s } = await gql<{ s: { id: string } }>(shop, `{ s: shop { id } }`, {});
    if (!dryRun) await setMetafields(shop, s.id, metafields);
    return changedFields(item).join(", ");
  },
};

// ---- Menus ----

/** Target store's ID for what a menu item links to, worked out from its type and URL. */
async function menuTarget(shop: string, type: string, url: string | null): Promise<{ resourceId?: string; url?: string }> {
  const path = (url ?? "").replace(/^https?:\/\/[^/]+/, "").split(/[?#]/)[0];
  const parts = path.split("/").filter(Boolean).map(decodeURIComponent);
  const label: Record<string, string | undefined> = {
    COLLECTION: parts[0] === "collections" ? `Collection:${parts[1]}` : undefined,
    PRODUCT: parts[0] === "products" ? `Product:${parts[1]}` : undefined,
    PAGE: parts[0] === "pages" ? `Page:${parts[1]}` : undefined,
    BLOG: parts[0] === "blogs" ? `Blog:${parts[1]}` : undefined,
    ARTICLE: parts[0] === "blogs" ? `Article:${parts[1]}/${parts[2]}` : undefined,
  };
  if (type in label) {
    if (!label[type]) throw new Error(`menu link ${url} doesn't look like a ${type.toLowerCase()} link`);
    return { resourceId: await resolveLabel(shop, label[type]!) };
  }
  if (type === "SHOP_POLICY") {
    const d = await gql<{ s: { shopPolicies: { id: string; url: string }[] } }>(shop, `{ s: shop { shopPolicies { id url } } }`, {});
    const id = d.s.shopPolicies.find((p) => p.url.endsWith(path))?.id;
    if (!id) throw new Error(`policy ${path} doesn't exist in ${shop}`);
    return { resourceId: id };
  }
  if (type === "CUSTOMER_ACCOUNT_PAGE") {
    // Links look like https://shopify.com/{store}/account/<handle>; the page IDs differ per store.
    const handle = parts.at(-1);
    const d = await gql<{ p: { nodes: { id: string; handle: string }[] } }>(shop, `{ p: customerAccountPages(first: 50) { nodes { id handle } } }`, {});
    const id = d.p.nodes.find((n) => n.handle === handle)?.id;
    if (!id) throw new Error(`customer account page ${handle} doesn't exist in ${shop}`);
    return { resourceId: id };
  }
  // shortcut: metaobject menu links need the metaobject's type from its URL; link them in admin for now.
  if (type === "METAOBJECT") throw new Error("menu links to metaobjects can't be applied yet");
  return { url: url === null ? undefined : forStore(shop, url) }; // FRONTPAGE, CATALOG, COLLECTIONS, SEARCH, HTTP
}

/** The menu's item tree, rebuilt from its flattened fields in the recorded order. */
async function menuItemInputs(shop: string, f: Fields, prefix = ""): Promise<Record<string, unknown>[]> {
  const order = f[`${prefix}itemOrder`];
  if (!order) {
    // Without the order, rebuilding would drop or shuffle items: refuse instead.
    if (Object.keys(f).some((k) => k.startsWith(`${prefix}items[`) && f[k] !== null)) {
      throw new Error("the snapshot has no item order for this menu; take a new snapshot and raise the PR again");
    }
    return [];
  }
  return Promise.all(
    (JSON.parse(order) as string[]).map(async (k) => {
      const p = `${prefix}items[${k}].`;
      const type = f[`${p}type`]!;
      return {
        title: f[`${p}title`],
        type,
        ...(await menuTarget(shop, type, f[`${p}url`])),
        tags: f[`${p}tags`] ? JSON.parse(f[`${p}tags`]!) : [],
        items: await menuItemInputs(shop, f, p),
      };
    }),
  );
}

const menuWriter: Writer = {
  load: (shop, item) => loadSection(shop, item.section),
  async write(shop, item, current, dryRun) {
    const f = item.after.fields;
    const items = await menuItemInputs(shop, f);
    const id = current
      ? (await gql<{ m: { nodes: { id: string; handle: string }[] } }>(shop, `query($q: String!) { m: menus(first: 10, query: $q) { nodes { id handle } } }`, { q: `handle:${item.key}` })).m.nodes.find((n) => n.handle === item.key)?.id
      : undefined;
    if (current && !id) throw new Error(`menu ${item.key} doesn't exist in ${shop}`);
    if (!dryRun) {
      // The whole item tree is sent, so items removed in the source are removed here too (they're part of the menu, not records).
      await (id
        ? mutate(shop, `mutation($id: ID!, $title: String!, $handle: String!, $items: [MenuItemUpdateInput!]!) { r: menuUpdate(id: $id, title: $title, handle: $handle, items: $items) { userErrors { field message } } }`, { id, title: f.title, handle: f.handle, items })
        : mutate(shop, `mutation($title: String!, $handle: String!, $items: [MenuItemCreateInput!]!) { r: menuCreate(title: $title, handle: $handle, items: $items) { userErrors { field message } } }`, { title: f.title, handle: f.handle, items }));
    }
    return changedFields(item).join(", ");
  },
};

// ---- Collections ----

// A collection's products follow its sources (API 2026-10+) and each store's own catalogue.
const COLLECTION_DERIVED = /^products\[/;

async function waitForJob(shop: string, id: string) {
  for (let i = 0; i < 20; i++) {
    const d = await gql<{ j: { done: boolean } | null }>(shop, `query($id: ID!) { j: job(id: $id) { done } }`, { id });
    if (!d.j || d.j.done) return;
    await new Promise((r) => setTimeout(r, 500));
  }
}

async function metafieldDefinitionId(shop: string, f: Fields, p: string): Promise<string> {
  const i = { ownerType: f[`${p}.ownerType`], namespace: f[`${p}.namespace`], key: f[`${p}.key`] };
  const d = await gql<{ d: { id: string } | null }>(shop, `query($i: MetafieldDefinitionIdentifierInput!) { d: metafieldDefinition(identifier: $i) { id } }`, { i });
  if (!d.d) throw new Error(`metafield definition ${i.namespace}.${i.key} doesn't exist in ${shop}; promote it first`);
  return d.d.id;
}

/**
 * One source condition as its input, e.g. { productTag: { relation, values, matchType } }. The compare reads each
 * condition as <inputField> (its relation), <inputField>Value(s) and <inputField>MatchType (see resources.server.ts).
 */
export async function conditionInput(shop: string, f: Fields, p: string): Promise<Record<string, unknown>> {
  const type = f[`${p}__typename`] ?? "";
  const kind = type.replace(/^CollectionSource(Inclusion|Exclusion)Condition/, "");
  const key = kind[0].toLowerCase() + kind.slice(1);
  // Unknown: a condition type this API version can't describe. MetafieldInteger has no relation or value to copy.
  if (key === "unknown" || key === "metafieldInteger") throw new Error(`collection condition ${type} can't be applied yet`);
  const g = (suffix: string) => f[`${p}${key}${suffix}`];
  const values = `${p}${key}Values`;
  const value = `${p}${key}Value`;
  const input: Record<string, unknown> = {};
  if (g("") != null) input.relation = g("");
  if (g("MatchType") != null) input.matchType = g("MatchType");

  if (key === "productCategory") {
    input.values = await Promise.all(
      itemKeys(f, values).map(async (i) => ({
        categoryId: await categoryId(shop, f[`${values}[${i}].category.name`], f[`${values}[${i}].category.fullName`]),
        includeDescendants: f[`${values}[${i}].includeDescendants`] === "true",
      })),
    );
  } else if (key === "collection") {
    input.values = await Promise.all(itemKeys(f, values).map((i) => resolveLabel(shop, `Collection:${f[`${values}[${i}].handle`]}`)));
  } else if (key === "metafieldMetaobjectList") {
    input.values = await Promise.all(itemKeys(f, values).map((i) => resolveLabel(shop, `Metaobject:${f[`${values}[${i}].type`]}/${f[`${values}[${i}].handle`]}`)));
  } else if (values in f) {
    input.values = list(f[values]);
  }

  if (key === "variantPrice" || key === "variantCompareAtPrice") {
    input.value = f[`${value}.amount`] == null ? null : { amount: f[`${value}.amount`], currencyCode: f[`${value}.currencyCode`] };
  } else if (key === "variantWeight") {
    input.value = { value: Number(f[`${value}.value`]), unit: f[`${value}.unit`] };
  } else if (key === "variantInventory") {
    input.value = Number(f[value]);
  } else if (key === "metafieldBoolean") {
    input.value = f[value] === "true";
  } else if (key === "metafieldMetaobject") {
    input.value = await resolveLabel(shop, `Metaobject:${f[`${value}.type`]}/${f[`${value}.handle`]}`);
  } else if (value in f) {
    input.value = f[value]; // metafieldInt (a String), metafieldDecimal
  }

  if (key.startsWith("metafield")) input.definitionId = await metafieldDefinitionId(shop, f, `${p}definition`);
  return { [key]: input };
}

const byIndex = (a: string, b: string) => Number(a) - Number(b);

/** CollectionCreateSourceTargetInput for each of the collection's sources. */
async function sourceInputs(shop: string, f: Fields) {
  return Promise.all(
    itemKeys(f, "sources").map(async (s) => {
      const p = `sources[${s}].`;
      const [type, title, description] = [f[`${p}__typename`], f[`${p}title`], f[`${p}description`]];
      if (type === "CollectionSubCollectionsSource") {
        const handles = itemKeys(f, `${p}collections`).map((c) => f[`${p}collections[${c}].handle`]);
        return { subCollections: { title, description, collectionIds: await Promise.all(handles.map((h) => resolveLabel(shop, `Collection:${h}`))) } };
      }
      if (type !== "CollectionConditionsSource") throw new Error(`collection source ${type} can't be applied yet`);
      // shortcut: a shared source is one object used by several collections; this creates a copy per collection instead.
      if (f[`${p}shareable`] === "true") throw new Error("shared collection sources can't be applied yet");

      const side = async (name: "inclusion" | "exclusion") => {
        const q = `${p}${name}.`;
        if (!Object.keys(f).some((k) => k.startsWith(q) && f[k] !== null)) return undefined;
        const selections = itemKeys(f, `${q}selections`);
        const conditions = itemKeys(f, `${q}conditions`);
        // Shopify reads back an empty side (a match type alone) but refuses one in a write.
        if (!selections.length && !conditions.length) return undefined;
        return {
          matchType: f[`${q}matchType`] ?? undefined,
          // In their recorded order, so they read back at the same positions.
          conditions: await Promise.all(conditions.sort(byIndex).map((c) => conditionInput(shop, f, `${q}conditions[${c}].`))),
          selections: await Promise.all(
            selections.map(async (h) => {
              const productId = await resolveLabel(shop, `Product:${f[`${q}selections[${h}].handle`]}`);
              const variants = f[`${q}selections[${h}].variantIds`];
              if (name === "exclusion" || variants == null) return { productId };
              return { productId, variantIds: await Promise.all(list(variants).map((l) => resolveLabel(shop, l))) };
            }),
          ),
        };
      };
      return { source: { title, description, targetType: f[`${p}targetType`] ?? undefined, inclusion: await side("inclusion"), exclusion: await side("exclusion") } };
    }),
  );
}

const collectionWriter: Writer = {
  load: (shop, item) => loadSection(shop, item.section),
  derived: (field) => COLLECTION_DERIVED.test(field),
  async write(shop, item, current, dryRun) {
    const f = item.after.fields;
    const changed = changedFields(item);
    if (Object.keys(f).some((k) => k.startsWith("ruleSet."))) {
      throw new Error("this record predates collection sources (API 2026-10); take a new snapshot and raise the PR again");
    }
    const image = await imageFrom(shop, item, `Collection:${item.key}`);
    const input = {
      ...(image ? { image: { src: image.url, altText: image.altText } } : {}),
      title: f.title,
      handle: f.handle,
      descriptionHtml: html(shop, f.descriptionHtml),
      sortOrder: f.sortOrder ?? undefined,
      templateSuffix: f.templateSuffix,
      seo: { title: f["seo.title"], description: f["seo.description"] },
      metafields: await metafieldInputs(shop, item),
    };
    const sourcesChanged = !current || changed.some((k) => k.startsWith("sources["));
    const sources = sourcesChanged ? await sourceInputs(shop, f) : [];
    const target = current
      ? (await gql<{ c: { id: string; sources: { id: string }[] } | null }>(shop, `query($h: String!) { c: collectionByIdentifier(identifier: {handle: $h}) { id sources { id } } }`, { h: item.key })).c
      : null;
    if (current && !target) throw new Error(`collection ${item.key} doesn't exist in ${shop}`);

    let id = target?.id ?? null;
    if (!dryRun) {
      if (!target) {
        const r = await mutate<{ collection: { id: string } | null }>(
          shop,
          `mutation($c: CollectionCreateInput!) { r: collectionCreate(collection: $c) { collection { id } userErrors { field message } } }`,
          { c: { ...input, sources } },
        );
        id = r.collection?.id ?? null;
      } else {
        // Sources are part of the collection, like a menu's items: when they change, they're all replaced from the PR.
        // Products themselves are untouched; only which ones the collection shows changes.
        const r = await mutate<{ job: { id: string } | null }>(
          shop,
          `mutation($c: CollectionUpdateInput!) { r: collectionUpdate(collection: $c) { job { id } userErrors { field message } } }`,
          { c: { ...input, id: target.id, ...(sourcesChanged ? { sourcesToDelete: target.sources.map((s) => s.id), sourcesToCreate: sources } : {}) } },
        );
        if (r.job) await waitForJob(shop, r.job.id);
      }
    }
    const channels = await setChannels(shop, item, id, dryRun);
    return [changed.filter((k) => !COLLECTION_DERIVED.test(k) && !CHANNEL_FIELD.test(k)).join(", "), ...channels].filter(Boolean).join(", ");
  },
};

// ---- Shared by products, discounts, customers and orders ----

/** Keys of the list items flattened under `prefix`: "variants" → ["Red", "Blue"] for variants[Red].…, variants[Blue].… */
export function itemKeys(f: Fields, prefix: string): string[] {
  const start = prefix.length + 1;
  return [...new Set(Object.keys(f).filter((k) => k.startsWith(`${prefix}[`)).map((k) => k.slice(start, k.indexOf("].", start))))];
}
const list = (v: string | null | undefined): string[] => (v ? JSON.parse(v) : []);
const num = (v: string | null | undefined) => (v == null ? null : Number(v));
const moneyOf = (f: Fields, p: string) => (f[`${p}.amount`] == null ? undefined : { amount: f[`${p}.amount`], currencyCode: f[`${p}.currencyCode`] });
/** MoneyBagInput: the shop's currency, and the customer's when it was recorded. */
const money = (f: Fields, p: string) =>
  moneyOf(f, `${p}.shopMoney`) && { shopMoney: moneyOf(f, `${p}.shopMoney`), presentmentMoney: moneyOf(f, `${p}.presentmentMoney`) };

/** Throws for the first pattern any filled-in field matches: things a writer can't apply yet. */
function refuse(f: Fields, checks: [RegExp, string][]) {
  for (const [pattern, what] of checks) {
    if (Object.keys(f).some((k) => pattern.test(k) && f[k] !== null)) throw new Error(`${what} can't be applied yet`);
  }
}

/** MailingAddressInput for the address flattened under `p` (e.g. "shippingAddress"); undefined when there's none. */
export function mailingAddress(f: Fields, p: string) {
  if (!Object.keys(f).some((k) => k.startsWith(`${p}.`) && f[k] !== null)) return undefined;
  const v = (k: string) => f[`${p}.${k}`] ?? undefined;
  return {
    firstName: v("firstName"),
    lastName: v("lastName"),
    company: v("company"),
    address1: v("address1"),
    address2: v("address2"),
    city: v("city"),
    provinceCode: v("provinceCode"),
    zip: v("zip"),
    countryCode: v("countryCodeV2"),
    phone: v("phone"),
  };
}

// ---- Products ----

// What apply writes, and so what it checks: the rest of a product (counts, prices Shopify works out, stock, events,
// publications, bundles, ...) is Shopify's, or not applied yet.
/** Throws unless the store has granted `scope`, naming it, so a missing approval reads as one. */
async function needScope(shop: string, scope: string) {
  if (!(await hasScope(shop, scope))) throw new Error(`${shop} hasn't approved ${scope}; approve the app's new access in its admin`);
}

const CHANNEL_FIELD = /^(resourcePublicationsV2|unpublishedPublications)\[/;

type ChannelList = { nodes: { channels: { nodes: { name: string }[] } }[] };

/**
 * Publishes the record (product or collection `id`) to the sales channels the PR has it on, and unpublishes it from the
 * ones it's off, when the PR changes them. Channels match by name (Online Store, Point of Sale, ...), and their IDs come
 * from the record's own lists in the target, which name every channel it can be on.
 */
async function setChannels(shop: string, item: ChangeItem, id: string | null, dryRun: boolean): Promise<string[]> {
  if (!changedFields(item).some((k) => CHANNEL_FIELD.test(k))) return [];
  // A new record doesn't exist yet in a dry run: nothing to read its channels from.
  if (!id) return dryRun ? ["sales channels"] : Promise.reject(new Error(`${item.key} has no ID in ${shop}`));
  const f = item.after.fields;
  // On a channel even when not live there (isPublished false): a draft is, and goes live when it's made active.
  // shortcut: a publication scheduled for a later date is published now; snapshots keep the date only as a detail.
  const [on, off] = [itemKeys(f, "resourcePublicationsV2"), itemKeys(f, "unpublishedPublications")];
  const d = await gql<{ n: { on: { nodes: { publication: { id: string; channels: ChannelList["nodes"][0]["channels"] } }[] }; off: { nodes: { id: string; channels: ChannelList["nodes"][0]["channels"] }[] } } | null }>(
    shop,
    `query($id: ID!) { n: node(id: $id) { ... on Publishable {
      on: resourcePublicationsV2(first: 50, onlyPublished: false) { nodes { publication { id channels(first: 1) { nodes { name } } } } }
      off: unpublishedPublications(first: 50) { nodes { id channels(first: 1) { nodes { name } } } }
    } } }`,
    { id },
  );
  if (!d.n) throw new Error(`${item.key} doesn't exist in ${shop}`);
  const current = new Map<string, { id: string; live: boolean }>();
  for (const n of d.n.on.nodes) current.set(n.publication.channels.nodes[0]?.name ?? n.publication.id, { id: n.publication.id, live: true });
  for (const n of d.n.off.nodes) current.set(n.channels.nodes[0]?.name ?? n.id, { id: n.id, live: false });
  const pick = (names: string[], live: boolean) =>
    names.map((c) => {
      const p = current.get(c);
      if (!p) throw new Error(`sales channel ${c} isn't set up in ${shop}; add it, then apply again`);
      return p;
    }).filter((p) => p.live !== live).map((p) => ({ publicationId: p.id }));
  const [publish, unpublish] = [pick(on, true), pick(off, false)];
  if (!dryRun && (publish.length || unpublish.length)) {
    await needScope(shop, "write_publications");
    const run = (m: string, input: { publicationId: string }[]) =>
      input.length && mutate(shop, `mutation($id: ID!, $input: [PublicationInput!]!) { r: ${m}(id: $id, input: $input) { userErrors { field message } } }`, { id, input });
    await run("publishablePublish", publish);
    await run("publishableUnpublish", unpublish);
  }
  return ["sales channels"];
}

const LEVEL = /^variants\[(.+?)\]\.inventoryItem\.inventoryLevels\[(.+?)\]\.quantities\[on_hand\]\.quantity$/;
/** A stock level of a variant that doesn't track stock: Shopify keeps it, apply doesn't set it. */
const untrackedLevel = (field: string, item: ChangeItem) => {
  const m = /^variants\[(.+?)\]\.inventoryItem\.inventoryLevels\[/.exec(field);
  return !!m && item.after.fields[`variants[${m[1]}].inventoryItem.tracked`] !== "true";
};

type TargetStock = {
  p: { variants: { nodes: { sku: string | null; title: string; inventoryItem: { id: string; inventoryLevels: { nodes: { location: { id: string }; quantities: { quantity: number }[] }[] } } }[] } } | null;
  l: { nodes: { id: string; name: string }[] };
};

/**
 * Sets each tracked variant's on-hand stock at the target location with the same name, when the PR changes it.
 * Compare-and-set, so stock that moved in the target meanwhile isn't overwritten. A location the target doesn't have
 * is reported after the rest is set.
 */
async function setStock(shop: string, item: ChangeItem, dryRun: boolean): Promise<string[]> {
  if (!changedFields(item).some((k) => /\.inventoryItem\.(inventoryLevels\[|tracked$)/.test(k))) return [];
  const f = item.after.fields;
  const wanted = Object.keys(f)
    .map((k) => LEVEL.exec(k))
    .filter((m): m is RegExpExecArray => !!m && f[`variants[${m[1]}].inventoryItem.tracked`] === "true")
    .map(([k, variant, level]) => ({ variant, location: f[`variants[${variant}].inventoryItem.inventoryLevels[${level}].location.name`] ?? level, onHand: Number(f[k]) }));
  if (!wanted.length) return [];
  const d = await gql<TargetStock>(
    shop,
    `query($h: String!) {
      p: productByIdentifier(identifier: {handle: $h}) { variants(first: 250) { nodes { sku title inventoryItem { id
        inventoryLevels(first: 50) { nodes { location { id } quantities(names: ["on_hand"]) { quantity } } }
      } } } }
      l: locations(first: 250) { nodes { id name } }
    }`,
    { h: item.key },
  );
  // A new product doesn't exist yet in a dry run.
  if (!d.p) return dryRun ? ["stock levels"] : Promise.reject(new Error(`product ${item.key} doesn't exist in ${shop}`));
  const missing = new Set<string>();
  const sets: { inventoryItemId: string; locationId: string; quantity: number; changeFromQuantity: number }[] = [];
  const activations: { inventoryItemId: string; locationId: string; onHand: number }[] = [];
  for (const w of wanted) {
    const variant = d.p.variants.nodes.find((v) => elementKey(v, -1) === w.variant);
    const location = d.l.nodes.find((l) => l.name === w.location);
    if (!variant) throw new Error(`variant ${w.variant} of ${item.key} doesn't exist in ${shop}`);
    if (!location) {
      missing.add(w.location);
      continue;
    }
    const level = variant.inventoryItem.inventoryLevels.nodes.find((l) => l.location.id === location.id);
    const now = level?.quantities[0]?.quantity;
    if (!level) activations.push({ inventoryItemId: variant.inventoryItem.id, locationId: location.id, onHand: w.onHand });
    else if (now !== w.onHand) sets.push({ inventoryItemId: variant.inventoryItem.id, locationId: location.id, quantity: w.onHand, changeFromQuantity: now ?? 0 });
  }
  if (!dryRun && (sets.length || activations.length)) {
    await needScope(shop, "write_inventory");
    // Shopify requires an idempotency key on inventory mutations since 2026-04; a fresh key per call, since mutations are never retried.
    for (const a of activations) {
      await mutate(shop, `mutation($i: ID!, $l: ID!, $q: Int, $k: String!) { r: inventoryActivate(inventoryItemId: $i, locationId: $l, onHand: $q) @idempotent(key: $k) { userErrors { field message } } }`, { i: a.inventoryItemId, l: a.locationId, q: a.onHand, k: crypto.randomUUID() });
    }
    if (sets.length) {
      await mutate(shop, `mutation($input: InventorySetQuantitiesInput!, $k: String!) { r: inventorySetQuantities(input: $input) @idempotent(key: $k) { userErrors { field message } } }`, {
        k: crypto.randomUUID(),
        input: { name: "on_hand", reason: "correction", quantities: sets },
      });
    }
  }
  if (missing.size) throw new Error(`stock not set at ${[...missing].join(", ")}: no location by that name in ${shop}; add it, then apply again`);
  return ["stock levels"];
}

// shortcut: variant images, swatches, uploaded videos and 3D models aren't applied. Add them in admin.
export const PRODUCT_WRITTEN = new RegExp(
  [
    "^(resourcePublicationsV2|unpublishedPublications)\\[.+?\\]\\.(isPublished|(publication\\.)?channels\\[.+?\\]\\.name)$",
    "^variants\\[.+?\\]\\.inventoryItem\\.inventoryLevels\\[.+?\\]\\.(location\\.name|quantities\\[on_hand\\]\\.quantity)$",
    "^(media\\[.+?\\]|featuredMedia)\\.(alt|mediaContentType|image\\.url|originUrl)$|^mediaCount\\.count$",
    "^(title|handle|descriptionHtml|vendor|productType|status|tags|templateSuffix|isGiftCard|giftCardTemplateSuffix|requiresSellingPlan)$",
    "^(category\\.(name|fullName)|seo\\.(title|description))$",
    "^metafields\\[",
    "^options\\[.+?\\]\\.(name$|position$|optionValues\\[.+?\\]\\.name$)",
    "^variants\\[.+?\\]\\.(position|price|compareAtPrice|sku|barcode|taxable|inventoryPolicy|requiresComponents|showUnitPrice)$",
    "^variants\\[.+?\\]\\.(selectedOptions\\[.+?\\]\\.(name|value)$|unitPriceMeasurement\\.(quantityUnit|quantityValue|referenceUnit|referenceValue)$|metafields\\[)",
    "^variants\\[.+?\\]\\.inventoryItem\\.(tracked|requiresShipping|unitCost\\.amount|countryCodeOfOrigin|provinceCodeOfOrigin|harmonizedSystemCode|measurement\\.weight\\.(value|unit))$",
  ].join("|"),
);

type ProductMedia = {
  id: string;
  alt: string | null;
  mediaContentType: string;
  status: string;
  image?: { url: string } | null;
  originalSource?: { url: string } | null;
  originUrl?: string;
};

/** A product's media in `store`, by handle (null when the store has no such product). */
async function productMedia(store: string, handle: string): Promise<ProductMedia[] | null> {
  const d = await gql<{ p: { media: { nodes: ProductMedia[] } } | null }>(
    store,
    `query($h: String!) { p: productByIdentifier(identifier: {handle: $h}) {
      media(first: 250) { nodes { id alt mediaContentType status ... on MediaImage { image { url } originalSource { url } } ... on ExternalVideo { originUrl } } }
    } }`,
    { h: handle },
  );
  return d.p?.media.nodes ?? null;
}

/** How the snapshot names a media item's file: file:<name> for an image, its own URL for an external video. */
const mediaFile = (store: string, m: ProductMedia) =>
  m.mediaContentType === "EXTERNAL_VIDEO" ? (m.originUrl ?? null) : m.image ? storeNeutral({ url: m.image.url }, new Map(), store).url : null;

/**
 * FileSetInputs for the product's media, in order, when the PR changes them. Media the target product already has are
 * kept by ID. A new image comes from the same product (by handle) on another store in STORES that has that file, the
 * store it was promoted from: a PR records only file:<name>. Shopify downloads it from there.
 */
async function productFiles(shop: string, item: ChangeItem, exists: boolean) {
  const f = item.after.fields;
  if (!changedFields(item).some((k) => /^(media\[|featuredMedia\.|mediaCount\.)/.test(k))) return undefined;
  const existing = exists ? ((await productMedia(shop, item.key)) ?? []) : [];
  let others: { store: string; media: ProductMedia[] }[] | undefined;
  const files = [];
  for (const k of itemKeys(f, "media").sort(byIndex)) {
    const p = `media[${k}].`;
    const [type, alt] = [f[`${p}mediaContentType`], f[`${p}alt`]];
    const file = type === "EXTERNAL_VIDEO" ? f[`${p}originUrl`] : f[`${p}image.url`];
    if (type !== "IMAGE" && type !== "EXTERNAL_VIDEO") throw new Error(`${type} product media can't be applied yet; add it in admin`);
    const have = existing.find((m) => mediaFile(shop, m) === file);
    if (have) files.push({ id: have.id, alt });
    else if (type === "EXTERNAL_VIDEO") files.push({ originalSource: file, alt, contentType: "EXTERNAL_VIDEO" });
    else {
      others ??= await Promise.all(
        listStores()
          .filter((s) => s !== shop)
          .map(async (store) => ({ store, media: (await productMedia(store, item.key).catch(() => null)) ?? [] })),
      );
      // The original upload, not the CDN image: the CDN can serve another format (a PNG as JPEG), renaming the copy.
      const url = others.flatMap(({ store, media }) => media.filter((m) => m.originalSource && mediaFile(store, m) === file).map((m) => m.originalSource!.url))[0];
      if (!url || !file) throw new Error(`${file} isn't on product ${item.key} in any other store to copy it from`);
      files.push({ originalSource: url, filename: file.slice("file:".length), alt, contentType: "IMAGE" });
    }
  }
  return files;
}

/** Waits for Shopify to finish processing the product's media, which it downloads after productSet returns. */
async function waitForMedia(shop: string, handle: string) {
  for (let i = 0; i < 30; i++) {
    const media = (await productMedia(shop, handle)) ?? [];
    const failed = media.filter((m) => m.status === "FAILED");
    if (failed.length) throw new Error(`Shopify couldn't process ${failed.length} media file(s); check the product in admin`);
    if (media.every((m) => m.status === "READY")) return;
    await new Promise((r) => setTimeout(r, 2000));
  }
  throw new Error("media still processing after a minute; check the product in admin");
}

/** Taxonomy category IDs are the same in every store; find it by its full name. */
async function categoryId(shop: string, name: string | null, fullName: string | null): Promise<string | null> {
  if (!name) return null;
  const d = await gql<{ t: { categories: { nodes: { id: string; fullName: string }[] } } }>(
    shop,
    `query($s: String!) { t: taxonomy { categories(first: 50, search: $s) { nodes { id fullName } } } }`,
    { s: name },
  );
  const id = d.t.categories.nodes.find((c) => c.fullName === fullName)?.id;
  if (!id) throw new Error(`product category ${fullName} wasn't found in ${shop}'s taxonomy`);
  return id;
}

/** ProductSetInput for the whole product. Existing options and variants keep their IDs, so stock and order history stay attached. */
async function productInput(shop: string, item: ChangeItem, target: TargetProduct | null) {
  const f = item.after.fields;
  refuse(f, [
    [/^(bundleComponents|productComponents)\[|^variants\[.+?\]\.productVariantComponents\[/, "bundles"],
    [/^combinedListing/, "combined listings"],
    [/^sellingPlanGroups\[/, "selling plans"],
    [/^options\[.+?\]\.linkedMetafield\./, "options linked to metafields"],
    [/^variants\[.+?\]\.media\[/, "variant images"],
  ]);
  // productSet deletes variants it isn't sent; the snapshot holds every variant, so this sends them all.
  const variantKeys = itemKeys(f, "variants");

  const productOptions = itemKeys(f, "options")
    .sort((a, b) => Number(f[`options[${a}].position`]) - Number(f[`options[${b}].position`]))
    .map((o) => {
      const name = f[`options[${o}].name`]!;
      const existing = target?.options.find((x) => x.name === name);
      // `values` keeps the store's order; the optionValues[...] keys are sorted in the snapshot.
      const names = list(f[`options[${o}].values`]);
      const values = names.length ? names : itemKeys(f, `options[${o}].optionValues`).map((v) => f[`options[${o}].optionValues[${v}].name`]!);
      return {
        ...(existing ? { id: existing.id } : {}),
        name,
        position: Number(f[`options[${o}].position`]),
        values: values.map((value) => {
          const id = existing?.optionValues.find((x) => x.name === value)?.id;
          return id ? { id, name: value } : { name: value };
        }),
      };
    });

  const variants = await Promise.all(
    variantKeys.map(async (v) => {
      const p = `variants[${v}].`;
      const g = (k: string) => f[p + k];
      const optionValues = itemKeys(f, `${p}selectedOptions`).map((o) => ({ optionName: g(`selectedOptions[${o}].name`)!, name: g(`selectedOptions[${o}].value`)! }));
      const id = target?.variants.nodes.find(
        (n) => n.selectedOptions.length === optionValues.length && optionValues.every((o) => n.selectedOptions.some((s) => s.name === o.optionName && s.value === o.name)),
      )?.id;
      const weight = g("inventoryItem.measurement.weight.value");
      const unit = g("unitPriceMeasurement.quantityUnit");
      return {
        ...(id ? { id } : {}),
        optionValues,
        position: num(g("position")) ?? undefined,
        price: g("price"),
        compareAtPrice: g("compareAtPrice"),
        sku: g("sku"),
        barcodes: g("barcode") ? [{ value: g("barcode") }] : [],
        taxable: bool(g("taxable")),
        inventoryPolicy: g("inventoryPolicy") ?? undefined,
        requiresComponents: bool(g("requiresComponents")),
        showUnitPrice: bool(g("showUnitPrice")),
        ...(unit
          ? {
              unitPriceMeasurement: {
                quantityUnit: unit,
                quantityValue: num(g("unitPriceMeasurement.quantityValue")),
                referenceUnit: g("unitPriceMeasurement.referenceUnit"),
                referenceValue: num(g("unitPriceMeasurement.referenceValue")),
              },
            }
          : {}),
        inventoryItem: {
          tracked: bool(g("inventoryItem.tracked")),
          requiresShipping: bool(g("inventoryItem.requiresShipping")),
          cost: g("inventoryItem.unitCost.amount"),
          countryCodeOfOrigin: g("inventoryItem.countryCodeOfOrigin"),
          provinceCodeOfOrigin: g("inventoryItem.provinceCodeOfOrigin"),
          harmonizedSystemCode: g("inventoryItem.harmonizedSystemCode"),
          ...(weight != null ? { measurement: { weight: { value: Number(weight), unit: g("inventoryItem.measurement.weight.unit") } } } : {}),
        },
        metafields: await metafieldInputs(shop, item, p),
      };
    }),
  );

  return {
    title: f.title,
    handle: f.handle,
    descriptionHtml: html(shop, f.descriptionHtml),
    vendor: f.vendor,
    productType: f.productType,
    status: f.status ?? undefined,
    tags: list(f.tags),
    templateSuffix: f.templateSuffix,
    giftCard: bool(f.isGiftCard),
    giftCardTemplateSuffix: f.giftCardTemplateSuffix,
    requiresSellingPlan: bool(f.requiresSellingPlan),
    category: await categoryId(shop, f["category.name"], f["category.fullName"]),
    seo: { title: f["seo.title"], description: f["seo.description"] },
    metafields: await metafieldInputs(shop, item),
    productOptions,
    variants,
    files: await productFiles(shop, item, !!target),
  };
}

const productWriter: Writer = {
  load: (shop, item) => loadSection(shop, item.section),
  derived: (field, item) => !PRODUCT_WRITTEN.test(field) || untrackedLevel(field, item),
  async write(shop, item, current, dryRun) {
    const target = current ? await targetProduct(shop, item.key) : null;
    if (current && !target) throw new Error(`product ${item.key} doesn't exist in ${shop}`);
    const input = await productInput(shop, item, target);
    let id = target?.id ?? null;
    if (!dryRun) {
      const r = await mutate<{ product: { id: string } | null }>(
        shop,
        `mutation($input: ProductSetInput!, $identifier: ProductSetIdentifiers) {
          r: productSet(input: $input, identifier: $identifier, synchronous: true) { product { id } userErrors { field message } }
        }`,
        { input, identifier: target ? { id: target.id } : null },
      );
      id = r.product?.id ?? id;
      if (input.files?.length) await waitForMedia(shop, item.key);
    }
    const extra = [...(await setStock(shop, item, dryRun)), ...(await setChannels(shop, item, id, dryRun))];
    return [changedFields(item).filter((k) => PRODUCT_WRITTEN.test(k) && !CHANNEL_FIELD.test(k) && !LEVEL.test(k)).join(", "), ...extra].filter(Boolean).join(", ");
  },
};

// ---- Discounts ----

// Mutation prefix, input argument and payload node per discount type. App discounts aren't here: their app makes them.
const DISCOUNT_KINDS: Record<string, { mutation: string; arg: string; node: "codeDiscountNode" | "automaticDiscountNode" }> = {
  DiscountCodeBasic: { mutation: "discountCodeBasic", arg: "basicCodeDiscount", node: "codeDiscountNode" },
  DiscountCodeBxgy: { mutation: "discountCodeBxgy", arg: "bxgyCodeDiscount", node: "codeDiscountNode" },
  DiscountCodeFreeShipping: { mutation: "discountCodeFreeShipping", arg: "freeShippingCodeDiscount", node: "codeDiscountNode" },
  DiscountAutomaticBasic: { mutation: "discountAutomaticBasic", arg: "automaticBasicDiscount", node: "automaticDiscountNode" },
  DiscountAutomaticBxgy: { mutation: "discountAutomaticBxgy", arg: "automaticBxgyDiscount", node: "automaticDiscountNode" },
  DiscountAutomaticFreeShipping: { mutation: "discountAutomaticFreeShipping", arg: "freeShippingAutomaticDiscount", node: "automaticDiscountNode" },
};

/** DiscountCustomerGetsValueInput for the value flattened under `p`. */
export function discountValue(f: Fields, p: string): Record<string, unknown> {
  switch (f[`${p}.__typename`]) {
    case "DiscountPercentage":
      return { percentage: Number(f[`${p}.percentage`]) };
    case "DiscountAmount":
      return { discountAmount: { amount: f[`${p}.amount.amount`], appliesOnEachItem: bool(f[`${p}.appliesOnEachItem`]) } };
    case "DiscountOnQuantity": {
      const e = `${p}.effect`;
      const effect = f[`${e}.__typename`] === "DiscountPercentage" ? { percentage: Number(f[`${e}.percentage`]) } : { amount: f[`${e}.amount.amount`] };
      return { discountOnQuantity: { quantity: f[`${p}.quantity.quantity`], effect } };
    }
    default:
      throw new Error(`discount value ${f[`${p}.__typename`]} can't be applied yet`);
  }
}

/** DiscountMinimumRequirementInput, or undefined when there's no minimum. */
export function minimumRequirement(f: Fields) {
  switch (f["minimumRequirement.__typename"]) {
    case "DiscountMinimumQuantity":
      return { quantity: { greaterThanOrEqualToQuantity: f["minimumRequirement.greaterThanOrEqualToQuantity"] } };
    case "DiscountMinimumSubtotal":
      return { subtotal: { greaterThanOrEqualToSubtotal: f["minimumRequirement.greaterThanOrEqualToSubtotal.amount"] } };
    default:
      return undefined;
  }
}

/** DiscountItemsInput: what to add, and what the target has that the PR doesn't (removed). */
async function discountItems(shop: string, f: Fields, had: Fields | undefined, p: string) {
  if (f[`${p}.allItems`] === "true") return { all: true };
  const labels = (fields: Fields | undefined, kind: string) =>
    fields
      ? itemKeys(fields, `${p}.${kind}`).map((k) => {
          const q = `${p}.${kind}[${k}].`;
          if (kind === "products") return `Product:${fields[`${q}handle`]}`;
          if (kind === "collections") return `Collection:${fields[`${q}handle`]}`;
          return `ProductVariant:${fields[`${q}product.handle`]}/${fields[`${q}sku`] || fields[`${q}title`]}`;
        })
      : [];
  const change = async (kind: string) => {
    const [want, have] = [labels(f, kind), labels(had, kind)];
    const ids = (ls: string[]) => Promise.all(ls.map((l) => resolveLabel(shop, l)));
    return { add: await ids(want.filter((l) => !have.includes(l))), remove: await ids(have.filter((l) => !want.includes(l))) };
  };
  if (labels(f, "collections").length) return { collections: await change("collections") };
  const [products, variants] = [await change("products"), await change("productVariants")];
  return { products: { productsToAdd: products.add, productsToRemove: products.remove, productVariantsToAdd: variants.add, productVariantsToRemove: variants.remove } };
}

async function discountInput(shop: string, item: ChangeItem, had: Fields | undefined) {
  const f = item.after.fields;
  const type = f.__typename!;
  const codes = itemKeys(f, "codes");
  if (codes.length > 1 || Number(f["codesCount.count"] ?? 1) > 1) throw new Error("discounts with more than one code can't be applied yet");
  refuse(f, [[/^rollouts\[/, "discount rollouts"]]);
  const context = f["context.__typename"];
  if (context && context !== "DiscountBuyerSelectionAll") throw new Error("discounts for specific customers, segments or markets can't be applied yet");

  const input: Record<string, unknown> = {
    title: f.title,
    startsAt: f.startsAt,
    endsAt: f.endsAt,
    tags: list(f.tags),
    combinesWith: {
      orderDiscounts: bool(f["combinesWith.orderDiscounts"]),
      productDiscounts: bool(f["combinesWith.productDiscounts"]),
      shippingDiscounts: bool(f["combinesWith.shippingDiscounts"]),
    },
    ...(context ? { context: { all: "ALL" } } : {}),
  };
  const isCode = type.startsWith("DiscountCode");
  // Shopify refuses the subscription settings on a store that doesn't sell subscriptions, and on any BXGY discount:
  // send them only when the discount applies to subscriptions (otherwise they're Shopify's defaults anyway).
  const subscriptions = !type.endsWith("Bxgy") && (f["customerGets.appliesOnSubscription"] === "true" || f.appliesOnSubscription === "true");
  if (isCode) Object.assign(input, { code: f[`codes[${codes[0]}].code`], usageLimit: num(f.usageLimit), appliesOncePerCustomer: bool(f.appliesOncePerCustomer) });
  if (f["customerGets.value.__typename"]) {
    input.customerGets = {
      value: discountValue(f, "customerGets.value"),
      items: await discountItems(shop, f, had, "customerGets.items"),
      ...(subscriptions
        ? { appliesOnOneTimePurchase: bool(f["customerGets.appliesOnOneTimePurchase"]), appliesOnSubscription: bool(f["customerGets.appliesOnSubscription"]) }
        : {}),
    };
  }
  if (type.endsWith("Bxgy")) {
    input.customerBuys = {
      value: f["customerBuys.value.__typename"] === "DiscountPurchaseAmount" ? { amount: f["customerBuys.value.amount"] } : { quantity: f["customerBuys.value.quantity"] },
      items: await discountItems(shop, f, had, "customerBuys.items"),
      isOneTimePurchase: bool(f["customerBuys.isOneTimePurchase"]),
      isSubscription: bool(f["customerBuys.isSubscription"]),
    };
    // Int on code discounts, UnsignedInt64 (a string) on automatic ones.
    input.usesPerOrderLimit = isCode ? num(f.usesPerOrderLimit) : f.usesPerOrderLimit;
  } else {
    const min = minimumRequirement(f);
    // shortcut: clearing a minimum needs a null-valued input whose shape isn't settled; remove it in admin.
    if (!min && had && minimumRequirement(had)) throw new Error("removing a discount's minimum requirement can't be applied yet");
    if (min) input.minimumRequirement = min;
    if (subscriptions) input.recurringCycleLimit = num(f.recurringCycleLimit ?? f.recurringCycleLimitAuto);
  }
  if (type.endsWith("FreeShipping")) {
    const dest = f["destinationSelection.__typename"];
    if (f["destinationSelection.includeRestOfWorld"] === "true") throw new Error("free shipping to the rest of the world can't be applied yet");
    const [want, have] = [list(f["destinationSelection.countries"]), list(had?.["destinationSelection.countries"])];
    Object.assign(input, {
      destination:
        dest === "DiscountCountryAll"
          ? { all: true }
          : { countries: { add: want.filter((c) => !have.includes(c)), remove: have.filter((c) => !want.includes(c)) } },
      maximumShippingPrice: f["maximumShippingPrice.amount"],
      ...(subscriptions ? { appliesOnOneTimePurchase: bool(f.appliesOnOneTimePurchase), appliesOnSubscription: bool(f.appliesOnSubscription) } : {}),
    });
  }
  return input;
}

/** The target's discount node: code discounts by their code, automatic ones by title (the snapshot's keys). */
async function discountNodeId(shop: string, key: string, isCode: boolean): Promise<string> {
  if (isCode) {
    const d = await gql<{ n: { id: string } | null }>(shop, `query($c: String!) { n: codeDiscountNodeByCode(code: $c) { id } }`, { c: key });
    if (d.n) return d.n.id;
  } else {
    const d = await gql<{ n: { nodes: { id: string; discount: { title?: string } }[] } }>(
      shop,
      `query($q: String!) { n: discountNodes(first: 10, query: $q) { nodes { id discount {
        ... on DiscountAutomaticBasic { title } ... on DiscountAutomaticBxgy { title } ... on DiscountAutomaticFreeShipping { title }
      } } } }`,
      { q: `title:${JSON.stringify(key)}` },
    );
    const id = d.n.nodes.find((n) => n.discount.title === key)?.id;
    if (id) return id;
  }
  throw new Error(`discount ${key} doesn't exist in ${shop}`);
}

const discountWriter: Writer = {
  load: (shop, item) => loadSection(shop, item.section),
  // Older snapshots recorded status, which Shopify derives from the dates.
  derived: (field) => field === "status",
  async write(shop, item, current, dryRun) {
    const type = item.after.fields.__typename ?? "";
    const kind = DISCOUNT_KINDS[type];
    if (!kind) throw new Error(`${type} discounts are made by their app; create them there`);
    if (current && current.fields.__typename !== type) throw new Error(`Shopify can't turn a ${current.fields.__typename} into a ${type}; recreate it`);
    const input = await discountInput(shop, item, current?.fields);
    const metafields = await metafieldInputs(shop, item);
    const id = current ? await discountNodeId(shop, item.key, kind.node === "codeDiscountNode") : null;
    if (!dryRun) {
      const r = await (id
        ? mutate<Record<string, { id: string }>>(shop, `mutation($id: ID!, $input: ${type}Input!) { r: ${kind.mutation}Update(id: $id, ${kind.arg}: $input) { ${kind.node} { id } userErrors { field message } } }`, { id, input })
        : mutate<Record<string, { id: string }>>(shop, `mutation($input: ${type}Input!) { r: ${kind.mutation}Create(${kind.arg}: $input) { ${kind.node} { id } userErrors { field message } } }`, { input }));
      if (metafields.length) await setMetafields(shop, r[kind.node].id, metafields);
    }
    const written = changedFields(item).join(", ");
    return id ? written : `${written} (usage counts start at zero)`;
  },
};

// ---- Customers ----

// What apply writes, and so what it checks: the rest of a customer (orders, events, statistics, tokens, ...) is Shopify's,
// and payment methods, store credit and subscriptions don't move between stores.
const ADDRESS_WRITTEN = "(firstName|lastName|company|address1|address2|city|provinceCode|zip|countryCodeV2|phone)$";
export const CUSTOMER_WRITTEN = new RegExp(
  [
    "^(firstName|lastName|note|tags|locale|taxExempt|taxExemptions|multipassIdentifier|dataSaleOptOut)$",
    "^(defaultEmailAddress\\.emailAddress|defaultPhoneNumber\\.phoneNumber)$",
    "^defaultEmailAddress\\.(marketingState|marketingOptInLevel|marketingUpdatedAt)$",
    "^defaultPhoneNumber\\.(smsMarketingConsent|whatsAppMarketingConsent)\\.(state|optInLevel|updatedAt)$",
    `^(addressesV2\\[.+?\\]|defaultAddress)\\.${ADDRESS_WRITTEN}`,
    "^metafields\\[",
  ].join("|"),
);

// Consent states apply can set; the rest (never or not subscribed, redacted, invalid) only Shopify sets.
const SETTABLE_CONSENT = new Set(["SUBSCRIBED", "UNSUBSCRIBED", "PENDING"]);
const SMS = "defaultPhoneNumber.smsMarketingConsent";
const WHATSAPP = "defaultPhoneNumber.whatsAppMarketingConsent";

/** CustomerEmailMarketingConsentInput, CustomerSmsMarketingConsentInput and CustomerMarketingConsentInput (WhatsApp), when settable. */
export function consentInputs(f: Fields) {
  const at = (p: string, k: string) => f[`${p}.${k}`] ?? undefined;
  const settable = (state: string | null | undefined) => !!state && SETTABLE_CONSENT.has(state);
  return {
    email: settable(f["defaultEmailAddress.marketingState"])
      ? {
          marketingState: f["defaultEmailAddress.marketingState"],
          marketingOptInLevel: at("defaultEmailAddress", "marketingOptInLevel"),
          consentUpdatedAt: at("defaultEmailAddress", "marketingUpdatedAt"),
        }
      : undefined,
    sms: settable(f[`${SMS}.state`])
      ? { marketingState: f[`${SMS}.state`], marketingOptInLevel: at(SMS, "optInLevel"), consentUpdatedAt: at(SMS, "updatedAt") }
      : undefined,
    whatsApp: settable(f[`${WHATSAPP}.state`])
      ? { state: f[`${WHATSAPP}.state`], optInLevel: at(WHATSAPP, "optInLevel"), updatedAt: at(WHATSAPP, "updatedAt") }
      : undefined,
  };
}

/** The customer's addresses as MailingAddressInputs, by snapshot key (the person's name, or a position). */
export function addressesOf(f: Fields): Map<string, NonNullable<ReturnType<typeof mailingAddress>>> {
  const out = new Map<string, NonNullable<ReturnType<typeof mailingAddress>>>();
  for (const k of itemKeys(f, "addressesV2")) {
    const a = mailingAddress(f, `addressesV2[${k}]`);
    if (a) out.set(k, a);
  }
  return out;
}

async function customerId(shop: string, f: Fields): Promise<string> {
  const [email, phone] = [f["defaultEmailAddress.emailAddress"], f["defaultPhoneNumber.phoneNumber"]];
  if (!email && !phone) throw new Error("a customer with no email or phone can't be found to update");
  const d = await gql<{ c: { id: string } | null }>(shop, `query($i: CustomerIdentifierInput!) { c: customerByIdentifier(identifier: $i) { id } }`, {
    i: email ? { emailAddress: email } : { phoneNumber: phone },
  });
  if (!d.c) throw new Error(`customer ${email ?? phone} doesn't exist in ${shop}`);
  return d.c.id;
}

const ADDRESS_CREATE = `mutation($c: ID!, $a: MailingAddressInput!, $d: Boolean) { r: customerAddressCreate(customerId: $c, address: $a, setAsDefault: $d) { address { id } userErrors { field message } } }`;
const ADDRESS_UPDATE = `mutation($c: ID!, $id: ID!, $a: MailingAddressInput!, $d: Boolean) { r: customerAddressUpdate(customerId: $c, addressId: $id, address: $a, setAsDefault: $d) { userErrors { field message } } }`;

const customerWriter: Writer = {
  load: (shop, item) => loadSection(shop, item.section),
  derived: (field) => !CUSTOMER_WRITTEN.test(field),
  async write(shop, item, current, dryRun) {
    const f = item.after.fields;
    const email = f["defaultEmailAddress.emailAddress"];
    const input = {
      firstName: f.firstName,
      lastName: f.lastName,
      email,
      phone: f["defaultPhoneNumber.phoneNumber"],
      note: f.note,
      tags: list(f.tags),
      locale: f.locale ?? undefined,
      taxExempt: bool(f.taxExempt),
      taxExemptions: list(f.taxExemptions),
      multipassIdentifier: f.multipassIdentifier,
      metafields: await metafieldInputs(shop, item),
    };
    const consent = consentInputs(f);
    const changed = changedFields(item).filter((k) => CUSTOMER_WRITTEN.test(k));
    const optOut = f.dataSaleOptOut === "true" && current?.fields.dataSaleOptOut !== "true";
    if (current?.fields.dataSaleOptOut === "true" && f.dataSaleOptOut !== "true") throw new Error("Shopify can't undo a customer's data sale opt-out");
    if (optOut && !email) throw new Error("a data sale opt-out needs the customer's email");

    // Addresses pair by key; an address the target has but the PR doesn't stays (deletes are never applied).
    const want = addressesOf(f);
    const had = current ? addressesOf(current.fields) : new Map();
    const removed = [...had.keys()].filter((k) => !want.has(k));
    if (removed.length) throw new Error(`removing address ${removed.join(", ")} isn't applied (deletes are never applied)`);
    const targetId = (k: string) => {
      const id = current?.details?.[`addressesV2[${k}].id`];
      if (!id) throw new Error(`${shop}'s address ${k} has no ID in its record; take a new snapshot and raise the PR again`);
      return id;
    };
    const main = JSON.stringify(mailingAddress(f, "defaultAddress") ?? null);
    const updates = [...want].filter(([k, a]) => had.has(k) && JSON.stringify(had.get(k)) !== JSON.stringify(a)).map(([k, a]) => ({ k, a, id: targetId(k) }));
    const creates = [...want].filter(([k]) => !had.has(k)).map(([k, a]) => ({ k, a }));
    // An address that stays as it is but becomes the default.
    const unchangedDefault = [...want].find(([k, a]) => had.has(k) && JSON.stringify(had.get(k)) === JSON.stringify(a) && JSON.stringify(a) === main);
    const defaultMoves = current && unchangedDefault && changed.some((k) => k.startsWith("defaultAddress.")) ? targetId(unchangedDefault[0]) : undefined;

    if (!dryRun) {
      const id = current
        ? await customerId(shop, current.fields)
        : (
            await mutate<{ customer: { id: string } }>(shop, `mutation($input: CustomerInput!) { r: customerCreate(input: $input) { customer { id } userErrors { field message } } }`, {
              input: { ...input, emailMarketingConsent: consent.email, smsMarketingConsent: consent.sms, whatsAppMarketingConsent: consent.whatsApp },
            })
          ).customer.id;
      if (current) {
        await mutate(shop, `mutation($input: CustomerInput!) { r: customerUpdate(input: $input) { userErrors { field message } } }`, { input: { ...input, id } });
        const touched = (p: string) => changed.some((k) => k.startsWith(p));
        if (consent.email && touched("defaultEmailAddress.marketing")) {
          await mutate(shop, `mutation($input: CustomerEmailMarketingConsentUpdateInput!) { r: customerEmailMarketingConsentUpdate(input: $input) { userErrors { field message } } }`, {
            input: { customerId: id, emailMarketingConsent: consent.email },
          });
        }
        if (consent.sms && touched(SMS)) {
          await mutate(shop, `mutation($input: CustomerSmsMarketingConsentUpdateInput!) { r: customerSmsMarketingConsentUpdate(input: $input) { userErrors { field message } } }`, {
            input: { customerId: id, smsMarketingConsent: consent.sms },
          });
        }
        if (consent.whatsApp && touched(WHATSAPP)) {
          await mutate(shop, `mutation($input: CustomerWhatsAppMarketingConsentUpdateInput!) { r: customerWhatsAppMarketingConsentUpdate(input: $input) { userErrors { field message } } }`, {
            input: { customerId: id, whatsAppMarketingConsent: consent.whatsApp },
          });
        }
      }
      if (optOut) await mutate(shop, `mutation($e: String!) { r: dataSaleOptOut(email: $e) { userErrors { field message } } }`, { e: email });
      for (const u of updates) await mutate(shop, ADDRESS_UPDATE, { c: id, id: u.id, a: u.a, d: JSON.stringify(u.a) === main });
      for (const c of creates) await mutate(shop, ADDRESS_CREATE, { c: id, a: c.a, d: JSON.stringify(c.a) === main });
      if (defaultMoves) {
        await mutate(shop, `mutation($c: ID!, $a: ID!) { r: customerUpdateDefaultAddress(customerId: $c, addressId: $a) { userErrors { field message } } }`, { c: id, a: defaultMoves });
      }
    }
    return changed.join(", ");
  },
};

// ---- Orders ----

// What apply writes, and so what it checks: everything else on an order (totals Shopify works out, risk, events, tokens,
// fulfillment orders, ...) is Shopify's. sourceName isn't written: an app can't claim Shopify's own channels (web, pos, ...).
// shortcut: fulfillments come across as a status only (no tracking or locations); refunded and cancelled orders are refused.
const SHOP_MONEY = "\\.shopMoney\\.(amount|currencyCode)$";
export const ORDER_WRITTEN = new RegExp(
  [
    "^(name|email|phone|note|tags|poNumber|test|processedAt|closedAt|currencyCode|presentmentCurrencyCode|taxesIncluded|discountCodes)$",
    "^(displayFinancialStatus|displayFulfillmentStatus|customer\\.defaultEmailAddress\\.emailAddress)$",
    `^(billingAddress|shippingAddress)\\.${ADDRESS_WRITTEN}`,
    "^customAttributes\\[",
    `^lineItems\\[.+?\\]\\.(quantity$|sku$|variantTitle$|vendor$|requiresShipping$|taxable$|product\\.handle$|customAttributes\\[|originalUnitPriceSet${SHOP_MONEY})`,
    `^shippingLines\\[.+?\\]\\.(title$|code$|source$|originalPriceSet${SHOP_MONEY})`,
    `^taxLines\\[.+?\\]\\.(title$|rate$|priceSet${SHOP_MONEY})`,
    `^transactions\\[.+?\\]\\.(kind$|status$|gateway$|processedAt$|amountSet${SHOP_MONEY})`,
    "^metafields\\[",
  ].join("|"),
);
const FULFILLMENT_STATUS: Record<string, string> = { FULFILLED: "FULFILLED", PARTIALLY_FULFILLED: "PARTIAL", RESTOCKED: "RESTOCKED" };

async function orderCreateInput(shop: string, item: ChangeItem) {
  const f = item.after.fields;
  refuse(f, [
    [/^refunds\[/, "refunded orders"],
    [/^cancelledAt$/, "cancelled orders"],
  ]);
  const taxLines = (p: string) =>
    itemKeys(f, `${p}taxLines`).map((t) => ({ title: f[`${p}taxLines[${t}].title`], rate: f[`${p}taxLines[${t}].rate`], priceSet: money(f, `${p}taxLines[${t}].priceSet`) }));

  const lineItems = await Promise.all(
    itemKeys(f, "lineItems").map(async (k) => {
      const p = `lineItems[${k}].`;
      const g = (x: string) => f[p + x];
      const handle = g("product.handle");
      // A line whose product was deleted becomes a custom line with the same title and price.
      const variantId = handle ? await resolveLabel(shop, `ProductVariant:${handle}/${g("sku") || g("variantTitle") || "Default Title"}`) : null;
      return {
        ...(variantId ? { variantId } : { title: g("name") }),
        quantity: Number(g("quantity")),
        priceSet: money(f, `${p}originalUnitPriceSet`),
        sku: g("sku"),
        variantTitle: g("variantTitle"),
        vendor: g("vendor"),
        requiresShipping: bool(g("requiresShipping")),
        taxable: bool(g("taxable")),
        properties: itemKeys(f, `${p}customAttributes`).map((a) => ({ name: g(`customAttributes[${a}].key`), value: g(`customAttributes[${a}].value`) })),
      };
    }),
  );
  const transactions = itemKeys(f, "transactions").map((t) => {
    const p = `transactions[${t}].`;
    return { kind: f[`${p}kind`], status: f[`${p}status`], gateway: f[`${p}gateway`], processedAt: f[`${p}processedAt`], amountSet: money(f, `${p}amountSet`) };
  });
  const email = f["customer.defaultEmailAddress.emailAddress"];
  const [code] = list(f.discountCodes);

  return {
    name: f.name,
    email: f.email,
    phone: f.phone,
    note: f.note,
    tags: list(f.tags),
    poNumber: f.poNumber,
    test: bool(f.test),
    processedAt: f.processedAt,
    closedAt: f.closedAt,
    currency: f.currencyCode,
    presentmentCurrency: f.presentmentCurrencyCode,
    taxesIncluded: bool(f.taxesIncluded),
    ...(email ? { customer: { toAssociate: { id: await customerId(shop, { "defaultEmailAddress.emailAddress": email }) } } } : {}),
    billingAddress: mailingAddress(f, "billingAddress"),
    shippingAddress: mailingAddress(f, "shippingAddress"),
    customAttributes: itemKeys(f, "customAttributes").map((a) => ({ key: f[`customAttributes[${a}].key`], value: f[`customAttributes[${a}].value`] })),
    lineItems,
    shippingLines: itemKeys(f, "shippingLines").map((s) => {
      const p = `shippingLines[${s}].`;
      return { title: f[`${p}title`], code: f[`${p}code`], source: f[`${p}source`], priceSet: money(f, `${p}originalPriceSet`) };
    }),
    taxLines: taxLines(""),
    transactions,
    // With transactions, Shopify works the financial status out from them.
    ...(transactions.length ? {} : { financialStatus: f.displayFinancialStatus }),
    fulfillmentStatus: FULFILLMENT_STATUS[f.displayFulfillmentStatus ?? ""],
    // shortcut: the order's first code carries its whole discount as a fixed amount; per-line and automatic discounts aren't split out.
    ...(code ? { discountCode: { itemFixedDiscountCode: { code, amountSet: money(f, "totalDiscountsSet") } } } : {}),
    metafields: await metafieldInputs(shop, item),
  };
}

// Order names (#1001) are per store: the same name in another store is a different order, so an order is only ever created.
const orderWriter: Writer = {
  load: (shop, item) => loadSection(shop, item.section),
  derived: (field) => !ORDER_WRITTEN.test(field),
  async write(shop, item, current, dryRun) {
    if (current) throw new Error(`${shop} has its own order ${item.key}; orders are created, never changed`);
    const order = await orderCreateInput(shop, item);
    if (!dryRun) {
      await mutate(shop, `mutation($order: OrderCreateOrderInput!, $options: OrderCreateOptionsInput) { r: orderCreate(order: $order, options: $options) { userErrors { field message } } }`, {
        order,
        options: { sendReceipt: false, sendFulfillmentReceipt: false, inventoryBehaviour: "BYPASS" },
      });
    }
    return `${changedFields(item).filter((k) => ORDER_WRITTEN.test(k)).join(", ")} (no emails sent, stock untouched)`;
  },
};

// ---- Metaobject and metafield definitions ----

const MO_DEF = "metaobject definition · ";
const MF_DEF = "metafield definition · ";

async function metaobjectDefinitionId(shop: string, type: string): Promise<string> {
  const d = await gql<{ d: { id: string } | null }>(shop, `query($t: String!) { d: metaobjectDefinitionByType(type: $t) { id } }`, { t: type });
  if (!d.d) throw new Error(`metaobject definition ${type} doesn't exist in ${shop}; promote it first`);
  return d.d.id;
}

/** Validations under `prefix`, with "MetaobjectDefinition:<type>" mapped back to the target's definition IDs. */
async function validationInputs(shop: string, f: Fields, prefix: string) {
  const out = [];
  for (const [k, v] of Object.entries(f)) {
    if (!k.startsWith(prefix) || v === null) continue;
    let value = v;
    for (const [label, type] of v.matchAll(/MetaobjectDefinition:([\w$:-]+)/g)) value = value.replace(label, await metaobjectDefinitionId(shop, type));
    out.push({ name: k.slice(prefix.length), value });
  }
  return out;
}

/** {name: {enabled}} for each capability.* field. */
function capabilityInputs(f: Fields, current?: Fields, unsupported: string[] = []) {
  const caps: Record<string, { enabled: boolean }> = {};
  for (const [k, v] of Object.entries(f)) {
    if (!k.startsWith("capability.") || v === null) continue;
    const name = k.slice("capability.".length);
    if (unsupported.includes(name)) {
      if (current?.[k] === v) continue; // unchanged: leave its settings alone
      // shortcut: these capabilities need settings (URL handle, SEO keys) the snapshot doesn't hold; turn them on in admin.
      if (v === "true") throw new Error(`the ${name} capability can't be turned on by the app yet`);
    }
    caps[name] = { enabled: v === "true" };
  }
  return caps;
}

/** Admin access can only be set on app-owned definitions; refuse instead of silently skipping it. */
function checkAdminAccess(item: ChangeItem) {
  if (changedFields(item).includes("access.admin") && item.status === "modified") throw new Error("admin access can't be changed by the app");
}

async function writeMetaobjectDefinition(shop: string, item: ChangeItem, current: Entry | undefined, dryRun: boolean) {
  const type = item.key.slice(MO_DEF.length);
  const f = item.after.fields;
  if (!current && /^(shopify|app)--/.test(type)) throw new Error(`${type} is a Shopify- or app-reserved type; enable it in ${shop} first`);
  checkAdminAccess(item);

  const order = JSON.parse(f.fieldOrder ?? "[]") as string[];
  const field = async (k: string) => ({
    key: k,
    name: f[`field.${k}.name`],
    description: f[`field.${k}.description`],
    required: f[`field.${k}.required`] === "true",
    validations: await validationInputs(shop, f, `field.${k}.validation.`),
  });
  const common = {
    name: f.name,
    description: f.description,
    displayNameKey: f.displayNameKey,
    access: { storefront: f["access.storefront"] },
    capabilities: capabilityInputs(f, current?.fields, ["onlineStore", "renderable"]),
  };

  if (!current) {
    const fieldDefinitions = await Promise.all(order.map(async (k) => ({ ...(await field(k)), type: f[`field.${k}.type`] })));
    if (!dryRun) {
      await mutate(
        shop,
        `mutation($d: MetaobjectDefinitionCreateInput!) { r: metaobjectDefinitionCreate(definition: $d) { userErrors { field message } } }`,
        { d: { type, ...common, fieldDefinitions } },
      );
    }
    return changedFields(item).join(", ");
  }

  const currentOrder = JSON.parse(current.fields.fieldOrder ?? "[]") as string[];
  const removed = currentOrder.filter((k) => !order.includes(k));
  if (removed.length) throw new Error(`removing field(s) ${removed.join(", ")} isn't applied (deletes are never applied)`);
  const ops = await Promise.all(
    order.map(async (k) => {
      if (!currentOrder.includes(k)) return { create: { ...(await field(k)), type: f[`field.${k}.type`] } };
      if (current.fields[`field.${k}.type`] !== f[`field.${k}.type`]) {
        throw new Error(`field ${k} changes type; Shopify can't change a field's type, so recreate it in ${shop}`);
      }
      return { update: await field(k) };
    }),
  );
  if (!dryRun) {
    await mutate(
      shop,
      `mutation($id: ID!, $d: MetaobjectDefinitionUpdateInput!) { r: metaobjectDefinitionUpdate(id: $id, definition: $d) { userErrors { field message } } }`,
      {
        id: await metaobjectDefinitionId(shop, type),
        d: { ...common, fieldDefinitions: ops, resetFieldOrder: current.fields.fieldOrder !== f.fieldOrder },
      },
    );
  }
  return changedFields(item).join(", ");
}

async function writeMetafieldDefinition(shop: string, item: ChangeItem, current: Entry | undefined, dryRun: boolean) {
  const [ownerType, nsKey] = item.key.slice(MF_DEF.length).split(" · ");
  const dot = nsKey.lastIndexOf(".");
  const f = item.after.fields;
  checkAdminAccess(item);
  if (current && current.fields.type !== f.type) throw new Error(`type changes from ${current.fields.type} to ${f.type}; Shopify can't change a metafield definition's type`);

  const definition = {
    namespace: nsKey.slice(0, dot),
    key: nsKey.slice(dot + 1),
    ownerType,
    name: f.name,
    description: f.description,
    validations: await validationInputs(shop, f, "validation."),
    pin: f.pinned === "true",
    access: { storefront: f["access.storefront"], customerAccount: f["access.customerAccount"] },
    capabilities: capabilityInputs(f),
  };
  if (!dryRun) {
    await (current
      ? mutate(shop, `mutation($d: MetafieldDefinitionUpdateInput!) { r: metafieldDefinitionUpdate(definition: $d) { userErrors { field message } } }`, { d: definition })
      : mutate(shop, `mutation($d: MetafieldDefinitionInput!) { r: metafieldDefinitionCreate(definition: $d) { userErrors { field message } } }`, {
          d: { ...definition, type: f.type },
        }));
  }
  return changedFields(item).join(", ");
}

const definitionWriter: Writer = {
  // Read only the owner type this definition belongs to; it may need a scope other owners don't.
  load: (shop, item) =>
    loadSection(shop, "definitions", { ownerTypes: item.key.startsWith(MF_DEF) ? [item.key.slice(MF_DEF.length).split(" · ")[0]] : [] }),
  write: (shop, item, current, dryRun) =>
    item.key.startsWith(MO_DEF) ? writeMetaobjectDefinition(shop, item, current, dryRun) : writeMetafieldDefinition(shop, item, current, dryRun),
};

// In the order a merge applies them: schema before entries, blogs before their articles,
// and the things menus, discounts and orders point at before them.
// A product metafield pointing at a metaobject added in the same merge fails; re-run the workflow once it's in.
const WRITERS: [string, Writer][] = [
  ["definitions", definitionWriter],
  ["products", productWriter], // before metaobject fields, collections, discounts, menus and orders that point at them
  ["metaobject:", metaobjectWriter],
  ["shop-metafields", shopMetafieldWriter],
  ["blogs", blogWriter],
  ["pages", pageWriter],
  ["articles", articleWriter],
  ["collections", collectionWriter],
  ["customers", customerWriter],
  ["discounts", discountWriter], // after the products and collections they apply to
  ["menus", menuWriter], // after what menus link to
  ["redirects", redirectWriter],
  ["orders", orderWriter], // after their products and customers
];
const rank = (section: string) => WRITERS.findIndex(([m]) => (m.endsWith(":") ? section.startsWith(m) : section === m));

/** Sections apply can write; the page only lets you tick these. */
export const APPLY_SUPPORTED = (section: string) => rank(section) >= 0;

export async function applyChangeSet(cs: ChangeSet, { dryRun = false } = {}): Promise<ItemResult[]> {
  if (cs.version !== 1) throw new Error(`Unknown change set version ${cs.version}`);
  if (!listStores().includes(cs.to)) throw new Error(`${cs.to} is not in STORES; refusing to write to it`);
  // Metaobject definitions before metafield definitions, which can reference them.
  const order = (i: ChangeItem) => rank(i.section) * 2 + (i.key.startsWith(MF_DEF) ? 1 : 0);
  const results: ItemResult[] = [];
  // Runs of the same section (and order), each applied together.
  const sorted = [...cs.items].sort((a, b) => order(a) - order(b) || a.section.localeCompare(b.section));
  const groups: ChangeItem[][] = [];
  for (const item of sorted) {
    const last = groups[groups.length - 1];
    if (last && last[0].section === item.section && order(last[0]) === order(item)) last.push(item);
    else groups.push([item]);
  }
  for (const group of groups) {
    if (!APPLY_SUPPORTED(group[0].section)) {
      // Tracked in the snapshot for history and diffs; there's no writer for it yet.
      for (const item of group) results.push({ item, outcome: "recorded", detail: `in the snapshot only; applying ${item.label} isn't supported yet` });
      continue;
    }
    try {
      results.push(...(await applySection(cs.to, group, dryRun, WRITERS[rank(group[0].section)][1])));
    } catch (e) {
      // Reading the section failed before anything was written.
      for (const item of group) results.push({ item, outcome: "failed", detail: e instanceof Error ? e.message : String(e) });
    }
  }
  return results;
}

export function renderReport(cs: ChangeSet, results: ItemResult[], dryRun: boolean): string {
  const icon: Record<Outcome, string> = { applied: "✅", "would apply": "🔍", "in sync": "➖", recorded: "📝", skipped: "⏭️", failed: "❌" };
  return [
    `## ${dryRun ? "Dry run of" : "Applied"} \`${cs.id}\` → \`${cs.to}\``,
    "",
    "| | Record | Result |",
    "|---|---|---|",
    ...results.map((r) => `| ${icon[r.outcome]} | ${r.item.label} · ${r.item.key} | ${r.outcome}: ${r.detail} |`),
  ].join("\n");
}
