import { useEffect, useRef, useState } from "react";
import type { ActionFunctionArgs, HeadersFunction, LoaderFunctionArgs, ShouldRevalidateFunction } from "react-router";
import { useFetcher, useLoaderData, useNavigation, useRevalidator, useSearchParams } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { authenticate } from "../shopify.server";
import {
  METAFIELD_OWNER_SCOPES,
  fetchDefinitions,
  fetchEntries,
  hasScope,
  listStores,
} from "../lib/stores.server";
import { definitionEntries } from "../lib/definitions";
import { RESOURCES, fetchResource } from "../lib/resources.server";
import { diffEntries, type Entry, type EntryDiff, type StoreDiff } from "../lib/metaobject-diff";
import { buildItem, renderPlan, type ChangeItem, type ChangeSet } from "../lib/changeset";
import { APPLY_SUPPORTED, loadSection, sectionMeta } from "../lib/apply.server";
import { openPullRequest, readFile, readTree } from "../lib/github.server";
import { poll } from "../lib/jobs.server";
import { parseSnapshot, sameRecord, serializeSnapshot, snapshotPath, toRecord, withoutDetails, type Snapshot, type SnapshotRecord } from "../lib/snapshot";

// "Pull request" view: what would change in the "to" store (main) if the "from"
// store (develop) were merged into it. Ticked records can be raised as a GitHub PR that
// edits the repo's snapshot of the "to" store (app/lib/snapshot.ts); merging it applies
// them to the store (see app/cli/sync.ts and .github/workflows).
// Query params: ?from=<store>&to=<store>&scope=<all | definitions | metaobjects | metaobject:<type> | resource id>

const MATCH_FIELD = "external_id"; // used when a type has it; otherwise entries match on handle

type TypeResult = { id: string; type: string; matchedOn: string; diff: StoreDiff; notCompared: string | null };

const EMPTY_DIFF: StoreDiff = { added: [], removed: [], modified: [], unchanged: 0, warnings: [] };

/** One section of the page; a failure (e.g. a scope not yet granted on a store) stays inside it. */
async function section(
  id: string,
  type: string,
  matchedOn: string,
  run: () => Promise<StoreDiff>,
): Promise<TypeResult> {
  const started = Date.now();
  // One line per section in the dev terminal, to see where a slow compare spends its time.
  const took = (what: string) => console.log(`[compare] ${id}: ${((Date.now() - started) / 1000).toFixed(1)}s, ${what}`);
  try {
    const diff = await run();
    took(`${diff.added.length} added, ${diff.modified.length} changed, ${diff.removed.length} removed, ${diff.unchanged} unchanged`);
    return { id, type, matchedOn, diff, notCompared: null };
  } catch (e) {
    took("not compared");
    return { id, type, matchedOn, diff: EMPTY_DIFF, notCompared: e instanceof Error ? e.message : String(e) };
  }
}

type Defs = Awaited<ReturnType<typeof fetchDefinitions>>;
const fieldKeys = (defs: Defs) => new Map(defs.metaobjects.map((d) => [d.type, d.fieldDefinitions.map((f) => f.key)]));
/** external_id when either store's definition has it, else handle. Same rule for the diff and the PR. */
const keyFieldFor = (from: Map<string, string[]>, to: Map<string, string[]>, type: string) =>
  [...(from.get(type) ?? []), ...(to.get(type) ?? [])].includes(MATCH_FIELD) ? MATCH_FIELD : undefined;

/** Stores (of the two) that haven't granted `scope`. Comparing then would show fake differences. */
async function storesMissing(scope: string | null, stores: string[]) {
  if (!scope) return [];
  const missing = await Promise.all(stores.map(async (s) => ((await hasScope(s, scope)) ? null : s)));
  return missing.filter((s): s is string => s !== null);
}

/** Metafield owner types whose definitions every store in `stores` can read, and notes on the rest. */
async function readableOwnerTypes(stores: string[]) {
  const ownerTypes: string[] = [];
  const skipped = new Map<string, string[]>(); // "<store> hasn't granted <scope>" → owner types
  for (const [owner, ownerScope] of Object.entries(METAFIELD_OWNER_SCOPES)) {
    const missing = await storesMissing(ownerScope, stores);
    if (!missing.length) ownerTypes.push(owner);
    else {
      const reason = `${missing.join(" and ")} hasn't granted ${ownerScope}`;
      skipped.set(reason, [...(skipped.get(reason) ?? []), owner]);
    }
  }
  const notes = [...skipped].map(([reason, owners]) => `Metafield definitions for ${owners.join(", ")} not compared: ${reason}`);
  return { ownerTypes, notes };
}

export const loader = async ({ request }: LoaderFunctionArgs) => {
  await authenticate.admin(request);
  const params = new URL(request.url).searchParams;
  const from = params.get("from") ?? "";
  const to = params.get("to") ?? "";
  const scope = params.get("scope") || "all";
  const resources = RESOURCES.map(({ id, label }) => ({ id, label }));
  const base = {
    from,
    to,
    scope,
    resources,
    stores: [] as string[],
    types: [] as string[],
    results: [] as TypeResult[],
    applicable: [] as string[],
    /** The compare is still running in the background; the page asks again. */
    pending: false,
  };

  try {
    const stores = listStores();
    if (!from || !to) return { ...base, stores, error: null };
    if (!stores.includes(from) || !stores.includes(to)) {
      return { ...base, stores, error: "Pick stores from the list." };
    }
    if (from === to) return { ...base, stores, error: "Pick two different stores." };

    const job = await poll(`compare\n${from}\n${to}\n${scope}`, async () => {
      const { ownerTypes, notes: skippedNotes } = await readableOwnerTypes([from, to]);

      const [fromDefs, toDefs] = await Promise.all([fetchDefinitions(from, ownerTypes), fetchDefinitions(to, ownerTypes)]);
      const fromTypes = fieldKeys(fromDefs);
      const toTypes = fieldKeys(toDefs);
      const types = [...new Set([...fromTypes.keys(), ...toTypes.keys()])].sort();
      const all = scope === "all";
      const metaobjectTypes =
        all || scope === "metaobjects" ? types : types.filter((t) => scope === `metaobject:${t}`);

      const results = await Promise.all([
        // Schema first, like migrations at the top of a PR.
        ...(all || scope === "definitions"
          ? [
              section("definitions", "Definitions", sectionMeta("definitions").matchedOn, async () => {
                const diff = diffEntries(
                  definitionEntries(toDefs.metaobjects, toDefs.metafields),
                  definitionEntries(fromDefs.metaobjects, fromDefs.metafields),
                );
                return { ...diff, warnings: [...skippedNotes, ...diff.warnings] };
              }),
            ]
          : []),
        ...metaobjectTypes.map((t) => {
          const keyField = keyFieldFor(fromTypes, toTypes, t);
          return section(`metaobject:${t}`, `Metaobjects · ${t}`, keyField ?? "handle", async () => {
            // A type missing from one store means all its entries are added/removed there.
            const [head, baseEntries] = await Promise.all([
              fromTypes.has(t) ? fetchEntries(from, t, keyField) : [],
              toTypes.has(t) ? fetchEntries(to, t, keyField) : [],
            ]);
            return diffEntries(baseEntries, head);
          });
        }),
        ...RESOURCES.filter((r) => all || scope === r.id).map((r) =>
          section(r.id, r.label, r.matchedOn, async () => {
            const missing = await storesMissing(r.scope, [from, to]);
            if (missing.length) throw new Error(`${missing.join(" and ")} hasn't granted ${r.scope} yet`);
            const [head, baseEntries] = await Promise.all([fetchResource(from, r), fetchResource(to, r)]);
            return diffEntries(baseEntries, head);
          }),
        ),
      ]);
      const applicable = results.filter((r) => APPLY_SUPPORTED(r.id)).map((r) => r.id);
      return { types, results, applicable };
    });
    if (!job.done) return { ...base, stores, pending: true, error: null };
    return { ...base, stores, ...job.value, error: null };
  } catch (e) {
    return { ...base, error: e instanceof Error ? e.message : String(e) };
  }
};

const shortName = (shop: string) => shop.replace(/\.myshopify\.com$/, "");

const prId = (label: string) =>
  `${new Date().toISOString().replace(/[-:]/g, "").slice(0, 13)}-${label}-${crypto.randomUUID().slice(0, 6)}`;

/**
 * "Raise PR": re-reads both stores (never trusts the browser's copy) and opens a PR that edits the
 * ticked records' files in the repo's snapshot of the "to" store.
 * "Snapshot": opens a PR that makes the repo's snapshot of the "to" store match the store as it is now.
 */
export const action = async ({ request }: ActionFunctionArgs) => {
  await authenticate.admin(request);
  const form = await request.formData();
  const job = await poll(`action\n${JSON.stringify([...form.entries()])}`, () => runAction(form));
  return job.done ? { ...job.value, pending: false } : { url: null, error: null, message: null, pending: true };
};

// The action only opens PRs, so it never changes what the loader shows: don't re-run the compare after it.
export const shouldRevalidate: ShouldRevalidateFunction = ({ formMethod, defaultShouldRevalidate }) =>
  formMethod === "POST" ? false : defaultShouldRevalidate;

async function runAction(form: FormData) {
  const from = String(form.get("from") ?? "");
  const to = String(form.get("to") ?? "");
  try {
    const stores = listStores();
    if (!stores.includes(from) || !stores.includes(to) || from === to) {
      throw new Error("Pick two different stores from the list.");
    }
    const [fromDefs, toDefs, { ownerTypes }, snapshotText] = await Promise.all([
      fetchDefinitions(from, []),
      fetchDefinitions(to, []),
      readableOwnerTypes([from, to]),
      readFile(snapshotPath(to)),
    ]);
    const current: Snapshot = snapshotText ? parseSnapshot(snapshotText) : {};
    const fromTypes = fieldKeys(fromDefs);
    const toTypes = fieldKeys(toDefs);
    // Same keys, labels and owner types as the compare, so records line up with what the page showed.
    const keyFieldOf = (id: string) => (id.startsWith("metaobject:") ? keyFieldFor(fromTypes, toTypes, id.slice("metaobject:".length)) : undefined);
    const meta = (id: string) => sectionMeta(id, keyFieldOf(id));
    const load = (shop: string, id: string) => loadSection(shop, id, { keyField: keyFieldOf(id), ownerTypes });

    if (form.get("intent") === "snapshot") {
      // Everything the page compares, including sections a merge can't apply yet: those are recorded only.
      const sections = ["definitions", ...[...toTypes.keys()].map((t) => `metaobject:${t}`), ...RESOURCES.map((r) => r.id)];
      const snapshot: Snapshot = {};
      const notes: string[] = [];
      for (const id of sections) {
        const { label, matchedOn, scope } = meta(id);
        if ((await storesMissing(scope, [to])).length) {
          notes.push(`${label}: ${to} hasn't granted ${scope}; kept as it was`);
          if (current[id]) snapshot[id] = current[id];
          continue;
        }
        const records: Record<string, SnapshotRecord> = {};
        for (const e of await load(to, id)) {
          if (!e.key) continue;
          if (records[e.key]) notes.push(`${label}: more than one record is keyed "${e.key}"; only the last is kept`);
          records[e.key] = toRecord(matchedOn, e);
        }
        if (Object.keys(records).length) snapshot[id] = records;
      }
      const changed = [...new Set([...Object.keys(current), ...Object.keys(snapshot)])].flatMap((id) =>
        [...new Set([...Object.keys(current[id] ?? {}), ...Object.keys(snapshot[id] ?? {})])].filter((k) => !sameRecord(current[id]?.[k], snapshot[id]?.[k])),
      ).length;
      // Files from the earlier one-file-per-record layout go away with the first snapshot.
      const legacy = [...(await readTree(`stores/${to}/`)).keys()];
      if (!changed && snapshotText && !legacy.length) {
        return { url: null, error: null, message: `The repo's snapshot of ${to} already matches the store.` };
      }
      const url = await openPullRequest({
        branch: `snapshot/${prId(shortName(to))}`,
        files: { [snapshotPath(to)]: serializeSnapshot(snapshot), ...Object.fromEntries(legacy.map((p) => [p, null])) },
        title: `Snapshot ${shortName(to)}: ${changed} record(s) changed`,
        body: [
          `Records ${to} as it is now in \`${snapshotPath(to)}\`, so promotion PRs diff against the real store. Merging this writes nothing to the store: every record already matches. Sections a merge can't apply yet are recorded only.`,
          ...(notes.length ? ["", "Notes:", ...notes.map((n) => `- ${n}`)] : []),
        ].join("\n"),
      });
      return { url, error: null, message: null };
    }

    const picks = JSON.parse(String(form.get("items") ?? "[]")) as { section: string; key: string }[];
    if (!Array.isArray(picks) || !picks.length) throw new Error("Tick at least one record.");
    const items: ChangeItem[] = [];
    const skipped: ChangeSet["skipped"] = [];

    for (const sectionId of new Set(picks.map((p) => String(p.section)))) {
      const keys = picks.filter((p) => p.section === sectionId).map((p) => String(p.key));
      const skip = (reason: string) => keys.forEach((key) => skipped.push({ section: sectionId, key, reason }));
      const type = sectionId.startsWith("metaobject:") ? sectionId.slice("metaobject:".length) : null;
      if (!APPLY_SUPPORTED(sectionId) || (type && !fromTypes.has(type))) {
        skip("applying this isn't supported yet");
        continue;
      }
      const { label, matchedOn, scope } = meta(sectionId);
      const missing = await storesMissing(scope, [from, to]);
      if (missing.length) {
        skip(`${missing.join(" and ")} hasn't granted ${scope}`);
        continue;
      }
      const [head, base] = await Promise.all([load(from, sectionId), type && !toTypes.has(type) ? ([] as Entry[]) : load(to, sectionId)]);
      const byKey = (entries: Entry[]) => new Map(entries.map((e) => [e.key, e]));
      const [heads, bases] = [byKey(head), byKey(base)];
      for (const key of keys) {
        const item = buildItem(sectionId, label, matchedOn, bases.get(key), heads.get(key));
        if (typeof item === "string") skipped.push({ section: sectionId, key, reason: item });
        else items.push(item);
      }
    }
    if (!items.length) throw new Error(`Nothing to promote: ${skipped.map((s) => `${s.key} (${s.reason})`).join(", ")}`);

    // The PR diff is only honest if the repo's records are what the store has now.
    if (!snapshotText) throw new Error(`There's no snapshot of ${to} in the repo yet. Press "Snapshot ${shortName(to)}", merge that PR, then raise this one.`);
    const stale = items.filter((i) => !sameRecord(withoutDetails(current[i.section]?.[i.key]), withoutDetails(i.before ? toRecord(i.matchedOn, i.before) : undefined)));
    if (stale.length) {
      throw new Error(
        `The repo's snapshot of ${to} doesn't match the store for ${stale.map((i) => i.key).join(", ")}. ` +
          `Press "Snapshot ${shortName(to)}", merge that PR, then raise this one again.`,
      );
    }

    const id = prId(`${shortName(from)}-to-${shortName(to)}`);
    const changeSet: ChangeSet = { version: 1, id, createdAt: new Date().toISOString(), from, to, items, skipped };
    // Promoted records keep the target's own details (IDs, timestamps); the next snapshot refreshes them.
    const url = await openPullRequest({
      branch: `sync/${id}`,
      files: { [snapshotPath(to)]: serializeSnapshot(items.reduce((snap, i) => ({ ...snap, [i.section]: { ...snap[i.section], [i.key]: { ...toRecord(i.matchedOn, i.after), details: current[i.section]?.[i.key]?.details } } }), current)) },
      title: `Promote ${items.length} record(s): ${shortName(from)} → ${shortName(to)}`,
      body: renderPlan(changeSet),
    });
    return { url, error: null, message: null };
  } catch (e) {
    return { url: null, error: e instanceof Error ? e.message : String(e), message: null };
  }
}

const LINE_STYLE = {
  "-": { background: "#ffebe9", color: "#82071e" },
  "+": { background: "#dafbe1", color: "#116329" },
};

/** null: can't go in a PR (the reason is shown instead of a checkbox). */
type Pick = { checked: boolean; toggle: () => void } | { reason: string };

function EntryBlock({ status, entry, pick }: { status: "A" | "M" | "D"; entry: EntryDiff; pick: Pick }) {
  return (
    <s-box padding="base" borderWidth="base" borderRadius="base">
      <s-stack direction="inline" gap="base">
        <s-heading>
          {`${status}  ${entry.key}${entry.handle !== entry.key ? `  (${entry.handle})` : ""}`}
        </s-heading>
        {"reason" in pick ? (
          <s-text color="subdued">{pick.reason}</s-text>
        ) : (
          // React 18 doesn't wire onChange on web components; the click bubbles to this span,
          // so our state toggles together with the box.
          // eslint-disable-next-line jsx-a11y/click-events-have-key-events, jsx-a11y/no-static-element-interactions
          <span onClick={pick.toggle}>
            <s-checkbox label="Include in PR" {...(pick.checked ? { checked: true } : {})} />
          </span>
        )}
      </s-stack>
      <pre style={{ margin: 0, whiteSpace: "pre-wrap", wordBreak: "break-word", fontSize: 13 }}>
        {entry.changes.flatMap(({ field, before, after }) =>
          (
            [
              ["-", before],
              ["+", after],
            ] as const
          )
            .filter(([, value]) => value !== null)
            .map(([sign, value]) => (
              <div key={`${field}${sign}`} style={LINE_STYLE[sign]}>
                {`${sign} ${field}: ${value}`}
              </div>
            )),
        )}
      </pre>
    </s-box>
  );
}

function TypeSection({ result, pickFor }: { result: TypeResult; pickFor: (status: "A" | "M" | "D", key: string) => Pick }) {
  const { diff } = result;
  if (result.notCompared !== null) {
    return (
      <s-section heading={result.type}>
        <s-banner tone="warning">Not compared: {result.notCompared}</s-banner>
      </s-section>
    );
  }
  return (
    <s-section heading={`${result.type} (matched on ${result.matchedOn})`}>
      <s-stack direction="block" gap="base">
        <s-paragraph>
          {/* Counts are records (one block each), not lines: one added record has a line per field. */}
          Records: {diff.modified.length} changed · {diff.added.length} added · {diff.removed.length} removed ·{" "}
          {diff.unchanged} unchanged · {diff.modified.concat(diff.added, diff.removed).reduce((n, e) => n + e.changes.length, 0)}{" "}
          field(s) differ
        </s-paragraph>
        {diff.warnings.map((w) => (
          <s-banner key={w} tone="warning">
            {w}
          </s-banner>
        ))}
        {diff.modified.map((e) => (
          <EntryBlock key={e.key} status="M" entry={e} pick={pickFor("M", e.key)} />
        ))}
        {diff.added.map((e) => (
          <EntryBlock key={e.key} status="A" entry={e} pick={pickFor("A", e.key)} />
        ))}
        {diff.removed.map((e) => (
          <EntryBlock key={e.key} status="D" entry={e} pick={pickFor("D", e.key)} />
        ))}
      </s-stack>
    </s-section>
  );
}

const hasChanges = ({ diff }: TypeResult) => diff.added.length + diff.removed.length + diff.modified.length > 0;
const isShown = (r: TypeResult) => hasChanges(r) || r.diff.warnings.length > 0 || r.notCompared !== null;

type Picker = HTMLElementTagNameMap["s-select"];

export default function Compare() {
  const data = useLoaderData<typeof loader>();
  const [searchParams, setSearchParams] = useSearchParams();
  const navigation = useNavigation();
  const fetcher = useFetcher<typeof action>();
  const revalidator = useRevalidator();
  useEffect(() => {
    if (!data.pending || revalidator.state !== "idle") return;
    const t = setTimeout(() => revalidator.revalidate(), 1000);
    return () => clearTimeout(t);
  }, [data, revalidator]);
  // The form last sent, to send again while its job is still running.
  const lastForm = useRef<Record<string, string> | null>(null);
  const submit = (form: Record<string, string>) => {
    lastForm.current = form;
    fetcher.submit(form, { method: "POST" });
  };
  useEffect(() => {
    if (!fetcher.data?.pending || fetcher.state !== "idle" || !lastForm.current) return;
    const form = lastForm.current;
    const t = setTimeout(() => fetcher.submit(form, { method: "POST" }), 1000);
    return () => clearTimeout(t);
  }, [fetcher]);
  const busy = fetcher.state !== "idle" || !!fetcher.data?.pending;

  // Ticked records, as "<section id>\n<record key>"; cleared on every new compare.
  const [picked, setPicked] = useState<Set<string>>(new Set());
  useEffect(() => setPicked(new Set()), [searchParams]);
  const pickFor = (sectionId: string) => (status: "A" | "M" | "D", key: string): Pick => {
    if (status === "D") return { reason: "Deletes are never applied" };
    if (!data.applicable.includes(sectionId)) return { reason: "Applying this isn't supported yet" };
    const id = `${sectionId}\n${key}`;
    return {
      checked: picked.has(id),
      toggle: () =>
        setPicked((prev) => {
          const next = new Set(prev);
          if (!next.delete(id)) next.add(id);
          return next;
        }),
    };
  };
  // Every record a PR can carry: added or changed, in sections apply supports (the same rule as pickFor).
  const allPickable = data.results
    .filter((r) => data.applicable.includes(r.id))
    .flatMap((r) => [...r.diff.added, ...r.diff.modified].map((e) => `${r.id}\n${e.key}`));
  const allPicked = allPickable.length > 0 && allPickable.every((id) => picked.has(id));
  const takeSnapshot = () => submit({ intent: "snapshot", from: data.from, to: data.to });
  const raisePr = () =>
    submit({
      from: data.from,
      to: data.to,
      items: JSON.stringify([...picked].map((p) => ({ section: p.split("\n")[0], key: p.split("\n")[1] }))),
    });
  const fromRef = useRef<Picker>(null);
  const toRef = useRef<Picker>(null);
  const scopeRef = useRef<Picker>(null);

  // Read the pickers on click: React 18 doesn't wire onChange on web components.
  const compare = () =>
    setSearchParams({
      from: fromRef.current?.value ?? "",
      to: toRef.current?.value ?? "",
      scope: scopeRef.current?.value || "all",
    });

  const changed = data.results.filter(hasChanges).length;
  const notCompared = data.results.filter((r) => r.notCompared !== null).length;
  const summary = [
    changed ? `${changed} section(s) with differences` : "No differences",
    ...(notCompared ? [`${notCompared} not compared (missing access, see below)`] : []),
  ].join(" · ");

  return (
    <s-page heading="Compare stores">
      <s-section heading="What would change in the “to” store if “from” were merged into it">
        <s-stack direction="block" gap="base">
          <s-stack direction="inline" gap="base">
            <s-select ref={fromRef} label="From (changes)" value={data.from}>
              <s-option value="">Choose a store</s-option>
              {data.stores.map((s) => (
                <s-option key={s} value={s}>
                  {s}
                </s-option>
              ))}
            </s-select>
            <s-select ref={toRef} label="To (receives changes)" value={data.to}>
              <s-option value="">Choose a store</s-option>
              {data.stores.map((s) => (
                <s-option key={s} value={s}>
                  {s}
                </s-option>
              ))}
            </s-select>
            <s-select ref={scopeRef} label="What to compare" value={data.scope}>
              <s-option value="all">Everything</s-option>
              <s-option value="definitions">Definitions</s-option>
              <s-option value="metaobjects">Metaobjects (all types)</s-option>
              {data.types.map((t) => (
                <s-option key={t} value={`metaobject:${t}`}>
                  {`Metaobjects · ${t}`}
                </s-option>
              ))}
              {data.resources.map((r) => (
                <s-option key={r.id} value={r.id}>
                  {r.label}
                </s-option>
              ))}
            </s-select>
          </s-stack>
          <s-button
            variant="primary"
            onClick={compare}
            {...(navigation.state === "loading" || data.pending ? { loading: true } : {})}
          >
            Compare
          </s-button>
          {data.pending && <s-paragraph>Comparing… big stores can take a few minutes. This page keeps checking.</s-paragraph>}
          {data.error !== null && <s-banner tone="critical">{data.error}</s-banner>}
          {data.results.length > 0 && (
            <s-paragraph>{summary}</s-paragraph>
          )}
          {data.results.length > 0 && (
            <s-stack direction="inline" gap="base">
              <s-button
                onClick={raisePr}
                {...(picked.size ? {} : { disabled: true })}
                {...(busy ? { loading: true } : {})}
              >
                {`Raise PR with ${picked.size} record(s)`}
              </s-button>
              <s-button onClick={() => setPicked(allPicked ? new Set() : new Set(allPickable))} {...(allPickable.length ? {} : { disabled: true })}>
                {allPicked ? "Untick all" : `Tick all ${allPickable.length} difference(s)`}
              </s-button>
              <s-button onClick={takeSnapshot} {...(busy ? { loading: true } : {})}>
                {`Snapshot ${data.to.replace(/\.myshopify\.com$/, "")}`}
              </s-button>
              <s-text color="subdued">
                Merging the PR applies the ticked records to {data.to}. The PR edits the repo&apos;s snapshot of {data.to};
                Snapshot refreshes it if the store changed outside a PR.
              </s-text>
            </s-stack>
          )}
          {fetcher.data?.pending && <s-paragraph>Working… re-reading the stores can take a few minutes.</s-paragraph>}
          {fetcher.data?.error && <s-banner tone="critical">{fetcher.data.error}</s-banner>}
          {fetcher.data?.message && <s-banner tone="info">{fetcher.data.message}</s-banner>}
          {fetcher.data?.url && (
            <s-banner tone="success">
              PR raised:{" "}
              <s-link href={fetcher.data.url} target="_blank">
                {fetcher.data.url}
              </s-link>
            </s-banner>
          )}
        </s-stack>
      </s-section>

      {/* Keyed by the compare so checkboxes start unticked after each compare. */}
      <s-stack key={searchParams.toString()} direction="block" gap="base">
        {data.results.filter(isShown).map((r) => (
          <TypeSection key={r.id} result={r} pickFor={pickFor(r.id)} />
        ))}
      </s-stack>
    </s-page>
  );
}

export const headers: HeadersFunction = (headersArgs) => boundary.headers(headersArgs);
