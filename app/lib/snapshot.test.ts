// Run: node --test app/lib/*.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { SNAPSHOT_FILE, blobSha, parse, serialize, snapshotPath } from "./snapshot.ts";

test("blobSha matches git's blob ids", () => {
  assert.equal(blobSha(""), "e69de29bb2d1d6434b8b29ae775ad8c2e48c5391"); // git hash-object of an empty file
  assert.equal(blobSha("hello\n"), "ce013625030ba8dba906f756967f9e9ca394464a");
});

test("serialize is field-order independent, one field per line, and round-trips", () => {
  const a = serialize("kb", "external_id", { key: "k", handle: "h", fields: { b: "2", a: null } });
  const b = serialize("kb", "external_id", { key: "k", handle: "h", fields: { a: null, b: "2" } });
  assert.equal(a, b);
  assert.match(a, /\n {4}"a": null,\n {4}"b": "2"\n/);
  assert.deepEqual(parse(a), { type: "kb", matchedOn: "external_id", entry: { key: "k", handle: "h", fields: { a: null, b: "2" }, fieldTypes: undefined } });
});

test("snapshotPath escapes keys and SNAPSHOT_FILE reads the shop back", () => {
  const path = snapshotPath("s.myshopify.com", "kb", "a/b c");
  assert.equal(path, "stores/s.myshopify.com/metaobjects/kb/a%2Fb%20c.json");
  assert.equal(SNAPSHOT_FILE.exec(path)?.[1], "s.myshopify.com");
});

test("parse rejects files that aren't records", () => {
  assert.throws(() => parse('{"type":"kb"}'), /not a snapshot record/);
});
