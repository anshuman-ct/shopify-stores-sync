// The repo holds one snapshot file per target store, stores/<shop>.json:
//   { "<section>": { "<record key>": { handle, matchedOn, fields, fieldTypes, details } } }
// fields are store-neutral (compared and promoted); details are the store's own values (IDs, timestamps, raw references).
// Everything is sorted and each field sits on its own line, so a PR that changes one
// field shows a one-line diff. Pure, so it can be unit-tested.
import type { Entry } from "./metaobject-diff.ts";

export type SnapshotRecord = {
  matchedOn: string;
  handle: string;
  fields: Record<string, string | null>;
  fieldTypes?: Record<string, string>;
  /** The store's own values (IDs, timestamps, raw references, full URLs); not compared or promoted. */
  details?: Record<string, string | null>;
};
/** Section id (e.g. "pages", "metaobject:<type>") → record key → record. */
export type Snapshot = Record<string, Record<string, SnapshotRecord>>;

export const snapshotPath = (shop: string) => `stores/${shop}.json`;
/** Group 1 is the shop. */
export const SNAPSHOT_FILE = /^stores\/([^/]+)\.json$/;

// Sorted at every level so the same content always serialises the same way, whichever store it came from.
const canon = (v: unknown): unknown =>
  v && typeof v === "object" && !Array.isArray(v)
    ? Object.fromEntries(
        Object.entries(v)
          .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
          .map(([k, x]) => [k, canon(x)]),
      )
    : v;

export const serializeSnapshot = (s: Snapshot) => `${JSON.stringify(canon(s), null, 2)}\n`;

export const toRecord = (matchedOn: string, e: Entry): SnapshotRecord => ({
  matchedOn,
  handle: e.handle,
  fields: e.fields,
  ...(e.fieldTypes ? { fieldTypes: e.fieldTypes } : {}),
  ...(e.details && Object.keys(e.details).length ? { details: e.details } : {}),
});

export const toEntry = (key: string, r: SnapshotRecord): Entry => ({
  key,
  handle: r.handle,
  fields: r.fields,
  fieldTypes: r.fieldTypes,
  ...(r.details ? { details: r.details } : {}),
});

/** What `flat` (everything, as the store has it) holds that `fields` leaves out or rewrites. */
export const detailsOf = (flat: Record<string, string | null>, fields: Record<string, string | null>) =>
  Object.fromEntries(Object.entries(flat).filter(([k, v]) => fields[k] !== v));

/** A record without its details: what promotion compares, since IDs and timestamps change with no edit. */
export const withoutDetails = (r?: SnapshotRecord) => r && { ...r, details: undefined };

/** Same record as it would be written to the file (missing on both sides counts as the same). */
export const sameRecord = (a?: SnapshotRecord, b?: SnapshotRecord) => JSON.stringify(canon(a ?? null)) === JSON.stringify(canon(b ?? null));

export function parseSnapshot(text: string): Snapshot {
  const s = JSON.parse(text);
  const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
  const ok =
    isObject(s) &&
    Object.values(s).every(
      (records) =>
        isObject(records) &&
        Object.values(records).every((r) => isObject(r) && typeof r.handle === "string" && typeof r.matchedOn === "string" && isObject(r.fields)),
    );
  if (!ok) throw new Error("not a store snapshot (needs section → key → { handle, matchedOn, fields })");
  return s as Snapshot;
}
