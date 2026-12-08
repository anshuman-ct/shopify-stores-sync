// Run: node --test app/lib/metaobject-diff.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { diffEntries, HANDLE_FIELD, type Entry } from "./metaobject-diff.ts";

const entry = (key: string | null, fields: Record<string, string | null>, handle = key ?? "h"): Entry => ({
  key,
  handle,
  fields: { external_id: key, ...fields },
});

test("identical entries, ignoring empty-vs-null and JSON formatting", () => {
  const b = [entry("a", { title: "T", notes: null, tags: '["x", "y"]', meta: '{"b":1,"a":2}' })];
  const a = [entry("a", { title: "T", notes: "", tags: '["x","y"]', meta: '{ "a": 2, "b": 1 }' })];
  const diff = diffEntries(b, a);
  assert.equal(diff.unchanged, 1);
  assert.deepEqual([diff.added, diff.removed, diff.modified, diff.warnings], [[], [], [], []]);
});

test("field-level changes on matched entries, any field name", () => {
  const diff = diffEntries(
    [entry("delivery_countries", { source: "admin", title: "Delivery countries" })],
    [entry("delivery_countries", { source: "manual", title: "Delivery countries", new_field: "x" })],
  );
  assert.deepEqual(diff.modified, [
    {
      key: "delivery_countries",
      handle: "delivery_countries",
      changes: [
        { field: "new_field", before: null, after: "x" },
        { field: "source", before: "admin", after: "manual" },
      ],
    },
  ]);
});

test("list order still matters", () => {
  const diff = diffEntries([entry("a", { tags: '["x","y"]' })], [entry("a", { tags: '["y","x"]' })]);
  assert.equal(diff.modified.length, 1);
});

test("handle change is reported", () => {
  const diff = diffEntries([entry("a", {}, "old-handle")], [entry("a", {}, "new-handle")]);
  assert.deepEqual(diff.modified[0].changes, [{ field: HANDLE_FIELD, before: "old-handle", after: "new-handle" }]);
});

test("added and removed entries", () => {
  const diff = diffEntries([entry("only_b", { title: "B" })], [entry("only_a", { title: "A" })]);
  assert.deepEqual(diff.added.map((e) => e.key), ["only_a"]);
  assert.deepEqual(diff.removed.map((e) => e.key), ["only_b"]);
  assert.ok(diff.added[0].changes.some((c) => c.field === "title" && c.before === null && c.after === "A"));
  assert.ok(diff.removed[0].changes.some((c) => c.field === "title" && c.before === "B" && c.after === null));
});

test("entries without a key or with a duplicate key are warned about, not matched", () => {
  const diff = diffEntries([], [entry(null, {}, "no-key"), entry("dup", {}, "one"), entry("dup", {}, "two")]);
  assert.equal(diff.warnings.length, 2);
  assert.deepEqual(diff.added.map((e) => e.handle), ["one"]);
});
