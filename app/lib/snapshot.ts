// The repo holds a snapshot of each target store, one file per record under
// stores/<shop>/metaobjects/<type>/<key>.json. A promotion PR edits those files,
// so GitHub's diff shows only the lines that change. Pure, so it can be unit-tested.
import { createHash } from "node:crypto";
import type { Entry } from "./metaobject-diff.ts";

export type SnapshotRecord = { type: string; matchedOn: string; entry: Entry };

export const snapshotDir = (shop: string) => `stores/${shop}/metaobjects/`;

export const snapshotPath = (shop: string, type: string, key: string) =>
  `${snapshotDir(shop)}${encodeURIComponent(type)}/${encodeURIComponent(key)}.json`;

/** Matches snapshotPath; group 1 is the shop. */
export const SNAPSHOT_FILE = /^stores\/([^/]+)\/metaobjects\/[^/]+\/[^/]+\.json$/;

// Sorted so the same record always serialises the same way, whichever store it came from.
const sorted = (o?: Record<string, unknown>) =>
  o && Object.fromEntries(Object.entries(o).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));

/** One field per line, so a changed field is a one-line diff. */
export function serialize(type: string, matchedOn: string, e: Entry): string {
  const record = { type, matchedOn, key: e.key, handle: e.handle, fields: sorted(e.fields), fieldTypes: sorted(e.fieldTypes) };
  return `${JSON.stringify(record, null, 2)}\n`;
}

export function parse(text: string): SnapshotRecord {
  const { type, matchedOn, key, handle, fields, fieldTypes } = JSON.parse(text);
  if (typeof type !== "string" || typeof key !== "string" || typeof handle !== "string" || !fields || typeof fields !== "object") {
    throw new Error("not a snapshot record (needs type, key, handle and fields)");
  }
  return { type, matchedOn: typeof matchedOn === "string" ? matchedOn : "handle", entry: { key, handle, fields, fieldTypes } };
}

/** Git's blob id for this text, to compare with the repo's tree without downloading every file. */
export function blobSha(text: string): string {
  const bytes = Buffer.from(text);
  return createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
}
