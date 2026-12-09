// Run: node --test app/lib/*.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { flatten } from "./flatten.ts";
import { withItemOrder } from "./resources.server.ts";

test("menu item order uses the same keys flatten gives the items, duplicates included", () => {
  const menu = {
    handle: "main",
    items: [
      { title: "Shop", url: "/collections/all", items: [{ title: "B", items: [] }, { title: "A", items: [] }] },
      { title: "Home", url: "/", items: [] },
      { title: "Shop", url: "/pages/shop", items: [] },
    ],
  };
  const f = flatten(withItemOrder(menu));
  assert.equal(f.itemOrder, '["Shop","Home","Shop#2"]');
  assert.equal(f["items[Shop].itemOrder"], '["B","A"]');
  assert.equal(f["items[Shop#2].url"], "/pages/shop");
  assert.equal(f["items[Home].itemOrder"], undefined); // no line for leaves
});
