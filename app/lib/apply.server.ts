// Writes merged snapshot edits to their target store. Each item is checked first:
// if the store already matches, nothing is written; if it no longer looks like the
// snapshot's before-state, the item is skipped instead of overwriting someone's
// later edit. Nothing is ever deleted.
import { fetchEntries, gql, listStores } from "./stores.server.ts";
import { sameFields, type ChangeItem, type ChangeSet } from "./changeset.ts";
import { HANDLE_FIELD } from "./metaobject-diff.ts";

export type Outcome = "applied" | "would apply" | "in sync" | "skipped" | "failed";
/** Outcomes that don't need anyone's attention. */
export const OK_OUTCOMES: Outcome[] = ["applied", "would apply", "in sync"];
export type ItemResult = { item: ChangeItem; outcome: Outcome; detail: string };

/** Sections apply can write today; the page only lets you tick these. */
export const APPLY_SUPPORTED = (section: string) => section.startsWith("metaobject:");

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

/** A metaobject field value with its references rewritten to the target store's IDs. */
async function targetValue(shop: string, type: string | undefined, value: string | null): Promise<string> {
  if (value === null) return ""; // empty string clears a field
  if (!type?.includes("reference")) return value;
  if (!type.startsWith("list.")) return resolveLabel(shop, value);
  return JSON.stringify(await Promise.all((JSON.parse(value) as string[]).map((l) => resolveLabel(shop, l))));
}

async function applyMetaobject(shop: string, item: ChangeItem, dryRun: boolean): Promise<ItemResult> {
  const type = item.section.slice("metaobject:".length);
  const keyField = item.matchedOn === "handle" ? undefined : item.matchedOn;
  const find = async () => (await fetchEntries(shop, type, keyField)).find((e) => e.key === item.key);

  const current = await find();
  // Snapshot PRs, and promotions applied earlier, land here: nothing to write.
  if (current && sameFields(current, item.after)) return { item, outcome: "in sync", detail: `${shop} already matches` };
  if (item.status === "added" && current) return { item, outcome: "skipped", detail: `already exists in ${shop}` };
  if (item.status === "modified") {
    if (!current) return { item, outcome: "skipped", detail: `was deleted in ${shop} after the PR was raised` };
    if (!sameFields(current, item.before!)) {
      return { item, outcome: "skipped", detail: `changed in ${shop} after the PR was raised; raise a new PR` };
    }
  }

  // Modified: write only what the PR shows. Added: write every field.
  const keys =
    item.status === "modified"
      ? item.changes.map((c) => c.field).filter((f) => f !== HANDLE_FIELD)
      : Object.keys(item.after.fields).filter((k) => item.after.fields[k] !== null);
  let fields: { key: string; value: string }[];
  try {
    fields = await Promise.all(
      keys.map(async (key) => ({ key, value: await targetValue(shop, item.after.fieldTypes?.[key], item.after.fields[key]) })),
    );
  } catch (e) {
    return { item, outcome: "failed", detail: e instanceof Error ? e.message : String(e) };
  }
  if (dryRun) return { item, outcome: "would apply", detail: `would write ${keys.join(", ") || "the handle"}` };

  const handleChanged = item.changes.some((c) => c.field === HANDLE_FIELD);
  const data = await gql<{ metaobjectUpsert: { userErrors: { field: string[]; message: string }[] } }>(
    shop,
    `mutation($handle: MetaobjectHandleInput!, $metaobject: MetaobjectUpsertInput!) {
      metaobjectUpsert(handle: $handle, metaobject: $metaobject) { metaobject { id } userErrors { field message } }
    }`,
    {
      handle: { type, handle: current?.handle ?? item.after.handle },
      metaobject: { fields, ...(handleChanged ? { handle: item.after.handle } : {}) },
    },
  );
  const errors = data.metaobjectUpsert.userErrors;
  if (errors.length) return { item, outcome: "failed", detail: errors.map((e) => `${e.field?.join(".")}: ${e.message}`).join("; ") };

  const written = await find();
  return written && sameFields(written, item.after)
    ? { item, outcome: "applied", detail: `wrote ${keys.join(", ") || "the handle"}` }
    : { item, outcome: "failed", detail: `written, but ${shop} still differs from the PR; check it in admin` };
}

export async function applyChangeSet(cs: ChangeSet, { dryRun = false } = {}): Promise<ItemResult[]> {
  if (cs.version !== 1) throw new Error(`Unknown change set version ${cs.version}`);
  if (!listStores().includes(cs.to)) throw new Error(`${cs.to} is not in STORES; refusing to write to it`);
  const results: ItemResult[] = [];
  for (const item of cs.items) {
    if (!APPLY_SUPPORTED(item.section)) {
      results.push({ item, outcome: "skipped", detail: `applying ${item.label} isn't supported yet` });
      continue;
    }
    try {
      results.push(await applyMetaobject(cs.to, item, dryRun));
    } catch (e) {
      results.push({ item, outcome: "failed", detail: e instanceof Error ? e.message : String(e) });
    }
  }
  return results;
}

export function renderReport(cs: ChangeSet, results: ItemResult[], dryRun: boolean): string {
  const icon: Record<Outcome, string> = { applied: "✅", "would apply": "🔍", "in sync": "➖", skipped: "⏭️", failed: "❌" };
  return [
    `## ${dryRun ? "Dry run of" : "Applied"} \`${cs.id}\` → \`${cs.to}\``,
    "",
    "| | Record | Result |",
    "|---|---|---|",
    ...results.map((r) => `| ${icon[r.outcome]} | ${r.item.label} · ${r.item.key} | ${r.outcome}: ${r.detail} |`),
  ].join("\n");
}
