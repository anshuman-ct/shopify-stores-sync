// Run: node --test app/lib/*.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { SNAPSHOT_FILE, detailsOf, parseSnapshot, sameRecord, serializeSnapshot, snapshotPath, toEntry, toRecord, withoutDetails } from "./snapshot.ts";
import { flatten, storeNeutral } from "./flatten.ts";

const page = (fields: Record<string, string | null>) => toRecord("handle", { key: "about", handle: "about", fields });

test("serialize sorts sections, keys and fields, one field per line, and round-trips", () => {
  const a = serializeSnapshot({ pages: { b: page({ y: "2", x: null }), a: page({}) }, blogs: {} });
  const b = serializeSnapshot({ blogs: {}, pages: { a: page({}), b: page({ x: null, y: "2" }) } });
  assert.equal(a, b);
  assert.ok(a.indexOf('"blogs"') < a.indexOf('"pages"'));
  assert.match(a, /\n {8}"x": null,\n {8}"y": "2"\n/);
  assert.deepEqual(parseSnapshot(a).pages.b.fields, { x: null, y: "2" });
});

test("sameRecord ignores key order and treats two missing records as the same", () => {
  assert.ok(sameRecord(page({ a: "1", b: "2" }), page({ b: "2", a: "1" })));
  assert.ok(!sameRecord(page({ a: "1" }), page({ a: "2" })));
  assert.ok(!sameRecord(page({}), undefined));
  assert.ok(sameRecord(undefined, undefined));
});

test("toEntry is the inverse of toRecord", () => {
  const e = { key: "k", handle: "h", fields: { a: "1" }, fieldTypes: { a: "id" } };
  assert.deepEqual(toEntry("k", toRecord("external_id", e)), e);
});

test("one file per store", () => {
  assert.equal(snapshotPath("s.myshopify.com"), "stores/s.myshopify.com.json");
  assert.equal(SNAPSHOT_FILE.exec("stores/s.myshopify.com.json")?.[1], "s.myshopify.com");
  assert.equal(SNAPSHOT_FILE.exec("stores/s.myshopify.com/pages/about.json"), null);
});

test("parseSnapshot rejects files that aren't snapshots", () => {
  assert.throws(() => parseSnapshot('{"pages":{"about":{"handle":"about"}}}'), /not a store snapshot/);
  assert.throws(() => parseSnapshot("[]"), /not a store snapshot/);
});

test("details keep what fields drop or rewrite, and promotion ignores them", () => {
  const node = { id: "gid://shopify/Page/7", createdAt: "2026-01-01T00:00:00Z", title: "About", related: "gid://shopify/Product/9" };
  const fields = storeNeutral(flatten(node), new Map([["gid://shopify/Product/9", "Product:board"]]), "a.myshopify.com");
  const details = detailsOf(flatten(node, "", {}, new Set()), fields);
  assert.deepEqual(fields, { title: "About", related: "Product:board" });
  assert.deepEqual(details, { id: "gid://shopify/Page/7", createdAt: "2026-01-01T00:00:00Z", related: "gid://shopify/Product/9" });

  const record = toRecord("handle", { key: "about", handle: "about", fields, details });
  assert.deepEqual(toEntry("about", record).details, details);
  const touched = { ...record, details: { ...details, createdAt: "2026-02-02T00:00:00Z" } };
  assert.equal(sameRecord(record, touched), false); // a snapshot refreshes them
  assert.equal(sameRecord(withoutDetails(record), withoutDetails(touched)), true); // the stale check doesn't care
  assert.equal("details" in toRecord("handle", { key: "x", handle: "x", fields, details: {} }), false);
});
