// Run: node --test app/lib/*.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { applySection } from "./apply.server.ts";
import { buildItem, type ChangeItem } from "./changeset.ts";
import type { Entry } from "./metaobject-diff.ts";

const entry = (key: string, title: string): Entry => ({ key, handle: key, fields: { handle: key, title } });
const item = (key: string, base: string | null, head: string) => {
  const i = buildItem("pages", "Pages", "handle", base === null ? undefined : entry(key, base), entry(key, head));
  assert.ok(typeof i !== "string");
  return i as ChangeItem;
};

/** A store of key → title, read through load and written through write, counting the reads. */
function fakeWriter(store: Map<string, string>) {
  let loads = 0;
  return {
    loads: () => loads,
    writer: {
      load: async () => {
        loads++;
        return [...store].map(([k, title]) => entry(k, title));
      },
      write: async (_shop: string, i: ChangeItem) => {
        if (i.key === "boom") throw new Error("refused");
        // "wrong" lands differently from the PR, so its read-back must fail.
        store.set(i.key, i.key === "wrong" ? "something else" : String(i.after.fields.title));
        return "the title";
      },
    },
  };
}

test("a section is read once before writing and once after, whatever its size", async () => {
  const store = new Map([["same", "A"], ["moved", "changed in admin"], ["wrong", "old"]]);
  const { writer, loads } = fakeWriter(store);
  const items = [item("new", null, "N"), item("same", null, "A"), item("moved", "old", "new"), item("wrong", "old", "new"), item("boom", null, "B")];
  const results = await applySection("shop", items, false, writer);
  assert.deepEqual(
    results.map((r) => `${r.item.key}: ${r.outcome}`),
    ["new: applied", "same: in sync", "moved: skipped", "wrong: failed", "boom: failed"],
  );
  assert.match(results[3].detail, /still differs/);
  assert.match(results[4].detail, /refused/);
  assert.equal(loads(), 2);
});

test("a dry run reads the section once and writes nothing", async () => {
  const store = new Map<string, string>();
  const { writer, loads } = fakeWriter(store);
  const results = await applySection("shop", [item("new", null, "N")], true, { ...writer, write: async () => "the title" });
  assert.equal(results[0].outcome, "would apply");
  assert.equal(loads(), 1);
  assert.equal(store.size, 0);
});
