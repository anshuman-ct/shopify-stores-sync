// Run: node --test app/lib/*.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { flatten } from "./flatten.ts";
import { RESOURCES, withItemOrder } from "./resources.server.ts";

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

test("orders key on their name; customers on email, else phone, else name", () => {
  const key = (id: string, n: Record<string, unknown>) => RESOURCES.find((r) => r.id === id)!.key(n);
  assert.equal(key("orders", { name: "#1001" }), "#1001");
  assert.equal(key("customers", { defaultEmailAddress: { emailAddress: "a@b.co" }, displayName: "A" }), "a@b.co");
  assert.equal(key("customers", { defaultEmailAddress: null, defaultPhoneNumber: { phoneNumber: "+15550100" }, displayName: "A" }), "+15550100");
  assert.equal(key("customers", { defaultEmailAddress: null, defaultPhoneNumber: null, displayName: "A" }), "A");
});
