// A change set is a list of records to promote: what the target looked like
// before (so apply can refuse to overwrite later edits) and what to write. The
// compare page builds one for the PR description; the CLI builds one from a
// merge's snapshot diff. Pure, so it can be unit-tested.
import { diffEntries, type Entry, type FieldChange } from "./metaobject-diff.ts";

export type ChangeItem = {
  /** Section id, e.g. "metaobject:shopify--knowledge-base-fact". */
  section: string;
  label: string;
  key: string;
  status: "added" | "modified";
  matchedOn: string;
  changes: FieldChange[];
  /** Target record when the PR was raised; apply skips the item if the target no longer matches it. */
  before: Entry | null;
  /** Source record to write. */
  after: Entry;
};

export type ChangeSet = {
  version: 1;
  id: string;
  createdAt: string;
  from: string;
  to: string;
  items: ChangeItem[];
  skipped: { section: string; key: string; reason: string }[];
};

/** The item to promote, or why there is nothing to promote for this key. */
export function buildItem(
  section: string,
  label: string,
  matchedOn: string,
  base: Entry | undefined,
  head: Entry | undefined,
): ChangeItem | string {
  if (!head) return "only in the target store; deletes are never applied";
  const diff = diffEntries(base ? [base] : [], [head]);
  const entry = diff.added[0] ?? diff.modified[0];
  if (!entry) return diff.warnings[0] ?? "no longer differs";
  return {
    section,
    label,
    key: entry.key,
    status: base ? "modified" : "added",
    matchedOn,
    changes: entry.changes,
    before: base ?? null,
    after: head,
  };
}

/** Same record content, using the diff's own rules (empty = missing, JSON by content). */
export function sameFields(a: Entry, b: Entry): boolean {
  return diffEntries([a], [{ ...b, key: a.key }]).unchanged === 1;
}

const fence = (lines: string[]) => ["```diff", ...lines, "```"].join("\n");

/** GitHub refuses a PR description longer than 65,536 characters. */
const BODY_LIMIT = 65_000;

/**
 * PR description: the same red/green diff the compare page shows, for the ticked records. Past GitHub's
 * length limit it lists the records without their fields; the PR's Files changed tab still shows every field.
 */
export function renderPlan(cs: ChangeSet, limit = BODY_LIMIT): string {
  const full = render(cs, true);
  if (full.length <= limit) return full;
  const short = render(cs, false);
  if (short.length <= limit) return short;
  const cut = "\n\n… list cut short: the Files changed tab has every record.";
  return short.slice(0, short.lastIndexOf("\n", limit - cut.length)) + cut;
}

function render(cs: ChangeSet, withFields: boolean): string {
  const out = [
    `## Promote \`${cs.from}\` → \`${cs.to}\``,
    "",
    `${cs.items.length} record(s) · change set \`${cs.id}\` · raised ${cs.createdAt}`,
    "",
    `Merging this PR writes these records to **${cs.to}**. A record that changed in ${cs.to} after this PR was raised is skipped, not overwritten. Nothing is ever deleted.`,
    ...(withFields ? [] : ["", "Too many changes to show each field here: see the Files changed tab."]),
  ];
  for (const label of [...new Set(cs.items.map((i) => i.label))]) {
    out.push("", `### ${label}`);
    for (const item of cs.items.filter((i) => i.label === label)) {
      const lines = item.changes.flatMap(({ field, before, after }) => [
        ...(before !== null ? [`- ${field}: ${before}`] : []),
        ...(after !== null ? [`+ ${field}: ${after}`] : []),
      ]);
      const title = `**${item.status === "added" ? "A" : "M"} ${item.key}** (matched on ${item.matchedOn})`;
      if (withFields) out.push("", title, fence(lines));
      else out.push(`- ${title}, ${item.changes.length} field(s)`);
    }
  }
  if (cs.skipped.length) {
    out.push("", "### Not included");
    for (const s of cs.skipped) out.push(`- ${s.section} · ${s.key}: ${s.reason}`);
  }
  return out.join("\n");
}
