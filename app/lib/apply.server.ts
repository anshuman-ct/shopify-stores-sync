// Writes merged snapshot edits to their target store. Each item is checked first:
// if the store already matches, nothing is written; if it no longer looks like the
// snapshot's before-state, the item is skipped instead of overwriting someone's
// later edit. Then it's written and read back. Nothing is ever deleted.
import { fetchDefinitions, fetchEntries, gql, listStores } from "./stores.server.ts";
import { definitionEntries } from "./definitions.ts";
import { RESOURCES, fetchResource } from "./resources.server.ts";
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
  } else if (kind === "Product" || kind === "ProductVariant") {
    const d = await gql<{ p: (Node & { variants: { nodes: Node[] } }) | null }>(
      shop,
      `query($h: String!) { p: productByIdentifier(identifier: {handle: $h}) { id variants(first: 250) { nodes { id sku title } } } }`,
      { h: first },
    );
    id = kind === "Product" ? d.p?.id : d.p?.variants.nodes.find((v) => v?.sku === second || v?.title === second)?.id;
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

/** Runs a mutation aliased `r` and throws its user errors. */
async function mutate(shop: string, query: string, variables: Record<string, unknown>) {
  const data = await gql<{ r: { userErrors: { field?: string[] | null; message: string }[] } }>(shop, query, variables);
  const errors = data.r.userErrors;
  if (errors.length) throw new Error(errors.map((e) => `${e.field?.join(".") ?? ""}: ${e.message}`).join("; "));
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

async function applyItem(shop: string, item: ChangeItem, dryRun: boolean, writer: Writer): Promise<ItemResult> {
  const find = async () => (await writer.load(shop, item)).find((e) => e.key === item.key);
  const own = (e: Entry): Entry =>
    writer.derived ? { ...e, fields: Object.fromEntries(Object.entries(e.fields).filter(([k]) => !writer.derived!(k, item))) } : e;
  const same = (a: Entry, b: Entry) => sameFields(own(a), own(b));

  const current = await find();
  // Snapshot PRs, and promotions applied earlier, land here: nothing to write.
  if (current && same(current, item.after)) return { item, outcome: "in sync", detail: `${shop} already matches` };
  if (item.status === "added" && current) return { item, outcome: "skipped", detail: `already exists in ${shop}` };
  if (item.status === "modified") {
    if (!current) return { item, outcome: "skipped", detail: `was deleted in ${shop} after the PR was raised` };
    if (!same(current, item.before!)) {
      return { item, outcome: "skipped", detail: `changed in ${shop} after the PR was raised; raise a new PR` };
    }
  }

  let wrote: string;
  try {
    wrote = (await writer.write(shop, item, current, dryRun)) || "the handle";
  } catch (e) {
    return { item, outcome: "failed", detail: e instanceof Error ? e.message : String(e) };
  }
  if (dryRun) return { item, outcome: "would apply", detail: `would write ${wrote}` };

  const written = await find();
  return written && same(written, item.after)
    ? { item, outcome: "applied", detail: `wrote ${wrote}` }
    : { item, outcome: "failed", detail: `written, but ${shop} still differs from the PR; check it in admin` };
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

/** MetafieldInputs for the record's metafields (flattened as metafields[ns.key].*). */
async function metafieldInputs(shop: string, item: ChangeItem) {
  const ids = new Set(
    [...Object.keys(item.after.fields), ...Object.keys(item.before?.fields ?? {})]
      .map((k) => /^metafields\[(.+?)\]\./.exec(k)?.[1])
      .filter((id): id is string => !!id),
  );
  const inputs = [];
  for (const id of ids) {
    const f = (name: string) => item.after.fields[`metafields[${id}].${name}`];
    if (f("value") == null) {
      if (item.before?.fields[`metafields[${id}].value`] != null) throw new Error(`removing metafield ${id} isn't applied (deletes are never applied)`);
      continue;
    }
    inputs.push({ namespace: f("namespace"), key: f("key"), type: f("type"), value: await targetValue(shop, f("type") ?? undefined, f("value")) });
  }
  return inputs;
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
  // shortcut: article images are CDN files (file:<name>); applying them needs read_files to find the file in the target.
  if (changedFields(item).some((k) => k.startsWith("image."))) throw new Error("article images can't be applied yet");
  return {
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

const shopMetafieldWriter: Writer = {
  load: (shop, item) => loadSection(shop, item.section),
  async write(shop, item, _current, dryRun) {
    const metafields = await metafieldInputs(shop, item);
    const { s } = await gql<{ s: { id: string } }>(shop, `{ s: shop { id } }`, {});
    if (!dryRun) {
      for (let i = 0; i < metafields.length; i += 25) {
        // metafieldsSet takes at most 25 at a time
        await mutate(shop, `mutation($m: [MetafieldsSetInput!]!) { r: metafieldsSet(metafields: $m) { userErrors { field message } } }`, {
          m: metafields.slice(i, i + 25).map((m) => ({ ...m, ownerId: s.id })),
        });
      }
    }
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

const isSmart = (f: Fields) => f["ruleSet.appliedDisjunctively"] != null;
const productHandles = (f: Fields) => Object.keys(f).filter((k) => /^products\[.+\]\.handle$/.test(k) && f[k]).map((k) => f[k]!);
const COLLECTION_PRODUCT_CAP = 200; // products(first: 200) in the compare query

async function waitForJob(shop: string, id: string) {
  for (let i = 0; i < 20; i++) {
    const d = await gql<{ j: { done: boolean } | null }>(shop, `query($id: ID!) { j: job(id: $id) { done } }`, { id });
    if (!d.j || d.j.done) return;
    await new Promise((r) => setTimeout(r, 500));
  }
}

// shortcut: uses the deprecated rule-set model (CollectionInput, collectionAddProducts/RemoveProducts), matching the
// ruleSet the compare reads; collections with several sources need the new `sources` model, which this can't express.
// Move both read and write to `sources` before the API version in use (2026-10) is retired.
const collectionWriter: Writer = {
  load: (shop, item) => loadSection(shop, item.section),
  // A smart collection's products follow its rules and each store's own catalogue.
  derived: (field, item) => isSmart(item.after.fields) && field.startsWith("products["),
  async write(shop, item, current, dryRun) {
    const f = item.after.fields;
    const smart = isSmart(f);
    // shortcut: collection images are CDN files (file:<name>); applying them needs read_files to find the file in the target.
    if (changedFields(item).some((k) => k.startsWith("image."))) throw new Error("collection images can't be applied yet");
    if (current && isSmart(current.fields) !== smart) throw new Error("Shopify can't turn a manual collection into a smart one or back; recreate it");

    const rules = Object.keys(f)
      .map((k) => /^ruleSet\.rules\[(\d+)\]\.column$/.exec(k)?.[1])
      .filter((i): i is string => i !== undefined)
      .sort((a, b) => Number(a) - Number(b))
      .map((i) => ({ column: f[`ruleSet.rules[${i}].column`]!, relation: f[`ruleSet.rules[${i}].relation`]!, condition: f[`ruleSet.rules[${i}].condition`] ?? "" }));
    // shortcut: metafield rules point at a metafield definition ID the snapshot doesn't hold; set them in admin.
    if (rules.some((r) => r.column.includes("METAFIELD"))) throw new Error("smart-collection rules on metafields can't be applied yet");

    const input = {
      title: f.title,
      handle: f.handle,
      descriptionHtml: html(shop, f.descriptionHtml),
      sortOrder: f.sortOrder ?? undefined,
      templateSuffix: f.templateSuffix,
      seo: { title: f["seo.title"], description: f["seo.description"] },
      metafields: await metafieldInputs(shop, item),
      ...(smart ? { ruleSet: { appliedDisjunctively: f["ruleSet.appliedDisjunctively"] === "true", rules } } : {}),
    };

    const wanted = smart ? [] : productHandles(f);
    const had = smart || !current ? [] : productHandles(current.fields);
    // shortcut: membership is compared on the first 200 products only; bigger manual collections need a paginated read.
    if (wanted.length >= COLLECTION_PRODUCT_CAP || had.length >= COLLECTION_PRODUCT_CAP) {
      throw new Error(`manual collections with ${COLLECTION_PRODUCT_CAP}+ products can't be applied yet`);
    }
    const ids = async (handles: string[]) => Promise.all(handles.map((h) => resolveLabel(shop, `Product:${h}`)));
    const add = await ids(wanted.filter((h) => !had.includes(h)));
    const remove = await ids(had.filter((h) => !wanted.includes(h)));
    const id = current ? await resolveLabel(shop, `Collection:${item.key}`) : null;

    if (!dryRun) {
      if (!id) {
        await mutate(shop, `mutation($input: CollectionInput!) { r: collectionCreate(input: $input) { userErrors { field message } } }`, { input: { ...input, products: add } });
      } else {
        await mutate(shop, `mutation($input: CollectionInput!) { r: collectionUpdate(input: $input) { userErrors { field message } } }`, { input: { ...input, id } });
        if (add.length) {
          await mutate(shop, `mutation($id: ID!, $p: [ID!]!) { r: collectionAddProducts(id: $id, productIds: $p) { userErrors { field message } } }`, { id, p: add });
        }
        if (remove.length) {
          // Takes products out of the collection; the products themselves are untouched.
          const d = await gql<{ r: { job: { id: string } | null; userErrors: { field?: string[]; message: string }[] } }>(
            shop,
            `mutation($id: ID!, $p: [ID!]!) { r: collectionRemoveProducts(id: $id, productIds: $p) { job { id } userErrors { field message } } }`,
            { id, p: remove },
          );
          if (d.r.userErrors.length) throw new Error(d.r.userErrors.map((e) => e.message).join("; "));
          if (d.r.job) await waitForJob(shop, d.r.job.id);
        }
      }
    }
    // shortcut: publishing to sales channels isn't in the snapshot; a new collection starts unpublished.
    const written = changedFields(item).filter((k) => !(smart && k.startsWith("products["))).join(", ");
    return id ? written : `${written} (created unpublished; publish it in admin)`;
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
// and the things menus link to before menus.
const WRITERS: [string, Writer][] = [
  ["definitions", definitionWriter],
  ["metaobject:", metaobjectWriter],
  ["shop-metafields", shopMetafieldWriter],
  ["blogs", blogWriter],
  ["pages", pageWriter],
  ["articles", articleWriter],
  ["collections", collectionWriter],
  ["menus", menuWriter], // after what menus link to
  ["redirects", redirectWriter],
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
  for (const item of [...cs.items].sort((a, b) => order(a) - order(b))) {
    if (!APPLY_SUPPORTED(item.section)) {
      // Tracked in the snapshot for history and diffs; there's no writer for it yet.
      results.push({ item, outcome: "recorded", detail: `in the snapshot only; applying ${item.label} isn't supported yet` });
      continue;
    }
    try {
      results.push(await applyItem(cs.to, item, dryRun, WRITERS[rank(item.section)][1]));
    } catch (e) {
      results.push({ item, outcome: "failed", detail: e instanceof Error ? e.message : String(e) });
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
