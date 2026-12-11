// Run: node --test app/lib/*.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildItem, renderPlan, sameFields, type ChangeSet } from "./changeset.ts";
import type { Entry } from "./metaobject-diff.ts";

const entry = (fields: Record<string, string | null>, handle = "delivery_countries"): Entry => ({
  key: "delivery_countries",
  handle,
  fields: { external_id: "delivery_countries", ...fields },
});

test("modified item keeps the target's before-state and only the changed fields", () => {
  const item = buildItem("metaobject:kb", "Metaobjects · kb", "external_id", entry({ source: "admin" }), entry({ source: "manual" }));
  assert.ok(typeof item !== "string");
  assert.equal(item.status, "modified");
  assert.deepEqual(item.changes, [{ field: "source", before: "admin", after: "manual" }]);
  assert.equal(item.before?.fields.source, "admin");
});

test("added, removed and unchanged keys", () => {
  const added = buildItem("s", "S", "handle", undefined, entry({ source: "x" }));
  assert.ok(typeof added !== "string" && added.status === "added" && added.before === null);
  assert.match(buildItem("s", "S", "handle", entry({}), undefined) as string, /deletes are never applied/);
  assert.equal(buildItem("s", "S", "handle", entry({ a: "1" }), entry({ a: "1" })), "no longer differs");
});

test("sameFields follows the diff's normalisation", () => {
  assert.ok(sameFields(entry({ note: "" }), entry({ note: null })));
  assert.ok(!sameFields(entry({ source: "admin" }), entry({ source: "manual" })));
});

test("PR description shows the red/green lines per record", () => {
  const item = buildItem("metaobject:kb", "Metaobjects · kb", "external_id", entry({ source: "admin" }), entry({ source: "manual" }));
  const cs: ChangeSet = {
    version: 1,
    id: "x",
    createdAt: "2026-12-08T10:00:00Z",
    from: "dev.myshopify.com",
    to: "stage.myshopify.com",
    items: [item as Exclude<typeof item, string>],
    skipped: [{ section: "products", key: "p", reason: "applying products is not supported yet" }],
  };
  const md = renderPlan(cs);
  assert.match(md, /### Metaobjects · kb/);
  assert.match(md, /\*\*M delivery_countries\*\*/);
  assert.match(md, /- source: admin\n\+ source: manual/);
  assert.match(md, /products · p: applying products is not supported yet/);
});

test("a PR description past GitHub's limit lists the records without fields, then cuts the list", () => {
  const item = buildItem("metaobject:kb", "Metaobjects · kb", "external_id", entry({ source: "admin" }), entry({ source: "manual" }));
  const items = Array.from({ length: 50 }, (_, i) => ({ ...(item as Exclude<typeof item, string>), key: `rec${i}` }));
  const cs: ChangeSet = { version: 1, id: "x", createdAt: "2026-12-08T10:00:00Z", from: "dev.myshopify.com", to: "stage.myshopify.com", items, skipped: [] };
  const full = renderPlan(cs);
  assert.match(full, /- source: admin/);
  const short = renderPlan(cs, full.length - 1);
  assert.doesNotMatch(short, /- source: admin/);
  assert.match(short, /- \*\*M rec49\*\* \(matched on external_id\), 1 field\(s\)/);
  assert.match(short, /see the Files changed tab/);
  const cut = renderPlan(cs, 1000);
  assert.ok(cut.length <= 1000);
  assert.match(cut, /- \*\*M rec0\*\*/);
  assert.match(cut, /list cut short/);
});
