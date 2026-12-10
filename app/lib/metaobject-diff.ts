// Generic "git diff main..develop" for metaobject entries: base = Store B (main),
// head = Store A (develop). Knows nothing about field names; works off whatever
// fields the entries have. Pure, so it can be unit-tested without Shopify.

export type Entry = {
  /** Value of the matching field (e.g. external_id); null if the entry has none. */
  key: string | null;
  handle: string;
  fields: Record<string, string | null>;
  /** Shopify field type per field (metaobjects only), so apply knows which values are references. */
  fieldTypes?: Record<string, string>;
  /** What `fields` leaves out or rewrites, as the store has it (IDs, timestamps, raw references, full URLs). Never diffed. */
  details?: Record<string, string | null>;
};

export type FieldChange = { field: string; before: string | null; after: string | null };
export type EntryDiff = { key: string; handle: string; changes: FieldChange[] };

export type StoreDiff = {
  added: EntryDiff[]; // only in head (Store A): would be created in Store B
  removed: EntryDiff[]; // only in base (Store B): would be deleted from Store B
  modified: EntryDiff[];
  unchanged: number;
  warnings: string[];
};

export const HANDLE_FIELD = "(handle)";

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((k) => [k, sortKeys((value as Record<string, unknown>)[k])]),
    );
  }
  return value;
}

/** Empty and missing are the same; JSON (lists, rich text, json fields) compares by content, not formatting. */
export function normalize(value: string | null | undefined): string | null {
  if (value == null || value === "") return null;
  const trimmed = value.trim();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      return JSON.stringify(sortKeys(JSON.parse(trimmed)));
    } catch {
      // Not actually JSON: compare as plain text.
    }
  }
  return value;
}

function index(entries: Entry[], side: string, warnings: string[]) {
  const byKey = new Map<string, Entry>();
  for (const entry of entries) {
    if (!entry.key) {
      warnings.push(`${side}: entry "${entry.handle}" has no matching key, skipped`);
    } else if (byKey.has(entry.key)) {
      warnings.push(`${side}: key "${entry.key}" is used by more than one entry, only the first is compared`);
    } else {
      byKey.set(entry.key, entry);
    }
  }
  return byKey;
}

function fieldChanges(before: Entry | undefined, after: Entry | undefined): FieldChange[] {
  const changes: FieldChange[] = [];
  const b = before && normalize(before.handle);
  const a = after && normalize(after.handle);
  // Only a rename is a handle change; for added/removed entries the block heading already shows it.
  if (before && after && b !== a) changes.push({ field: HANDLE_FIELD, before: b ?? null, after: a ?? null });

  const names = new Set([...Object.keys(before?.fields ?? {}), ...Object.keys(after?.fields ?? {})]);
  for (const field of [...names].sort()) {
    const was = normalize(before?.fields[field]);
    const now = normalize(after?.fields[field]);
    if (was !== now) changes.push({ field, before: was, after: now });
  }
  return changes;
}

export function diffEntries(base: Entry[], head: Entry[]): StoreDiff {
  const warnings: string[] = [];
  const baseByKey = index(base, "Store B (main)", warnings);
  const headByKey = index(head, "Store A (develop)", warnings);
  const result: StoreDiff = { added: [], removed: [], modified: [], unchanged: 0, warnings };

  const keys = [...new Set([...baseByKey.keys(), ...headByKey.keys()])].sort();
  for (const key of keys) {
    const before = baseByKey.get(key);
    const after = headByKey.get(key);
    const changes = fieldChanges(before, after);
    const handle = (after ?? before)!.handle;
    if (!before) result.added.push({ key, handle, changes });
    else if (!after) result.removed.push({ key, handle, changes });
    else if (changes.length) result.modified.push({ key, handle, changes });
    else result.unchanged++;
  }
  return result;
}
