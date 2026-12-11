// Run: node --test app/lib/*.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { flatten, gidsIn, storeNeutral, unsigned } from "./flatten.ts";

test("nested objects, connections and keyed lists flatten to paths", () => {
  const product = {
    id: "gid://shopify/Product/1",
    handle: "red-snowboard",
    tags: ["winter", "sale"],
    seo: { title: "Red", description: null },
    updatedAt: "2026-01-01",
    variants: { nodes: [{ sku: "RS-1", price: "10.00", selectedOptions: [{ name: "Size", value: "M" }] }] },
    metafields: { nodes: [{ namespace: "custom", key: "care", type: "multi_line_text_field", value: "Wax" }] },
  };
  assert.deepEqual(flatten(product), {
    handle: "red-snowboard",
    tags: '["winter","sale"]',
    "seo.title": "Red",
    "seo.description": null,
    "variants[RS-1].sku": "RS-1",
    "variants[RS-1].price": "10.00",
    "variants[RS-1].selectedOptions[Size].name": "Size",
    "variants[RS-1].selectedOptions[Size].value": "M",
    "metafields[custom.care].namespace": "custom",
    "metafields[custom.care].key": "care",
    "metafields[custom.care].type": "multi_line_text_field",
    "metafields[custom.care].value": "Wax",
  });
});

test("list items pair by identity, so inserting one does not shift the others", () => {
  const a = flatten({ variants: [{ sku: "A", price: "1" }, { sku: "B", price: "2" }] });
  const b = flatten({ variants: [{ sku: "NEW", price: "9" }, { sku: "A", price: "1" }, { sku: "B", price: "2" }] });
  assert.equal(a["variants[B].price"], b["variants[B].price"]);
});

test("duplicate natural keys are kept, not overwritten", () => {
  const out = flatten({ variants: [{ sku: "X", price: "1" }, { sku: "X", price: "2" }] });
  assert.equal(out["variants[X].price"], "1");
  assert.equal(out["variants[X#2].price"], "2");
});

test("store-specific IDs, CDN URLs and domains are neutralised", () => {
  const fields = {
    "metafields[custom.related].value": '["gid://shopify/Product/11","gid://shopify/Product/99"]',
    "image.url": "https://cdn.shopify.com/s/files/1/0001/files/board.jpg?v=123",
    "items[Home].url": "https://bmc-dev-poc.myshopify.com/collections/all",
    "items[Orders].url": "https://shopify.com/81301307530/account/orders",
  };
  assert.deepEqual(gidsIn(fields), ["gid://shopify/Product/11", "gid://shopify/Product/99"]);
  const labels = new Map([["gid://shopify/Product/11", "Product:red-snowboard"]]);
  assert.deepEqual(storeNeutral(fields, labels, "bmc-dev-poc.myshopify.com"), {
    "metafields[custom.related].value": '["Product:red-snowboard","gid://shopify/Product/99"]',
    "image.url": "file:board.jpg",
    "items[Home].url": "https://{store}/collections/all",
    "items[Orders].url": "https://shopify.com/{store}/account/orders",
  });
});

test("signed storage links read the same every time: a file label in fields, the bare address in details", () => {
  const signed = (sig: string) => `https://shopify-shop-assets.storage.googleapis.com/s/files/1/d/7dd1/files/gift_card.jpg?X-Goog-Algorithm=GOOG4-RSA-SHA256&X-Goog-Signature=${sig}`;
  assert.deepEqual(storeNeutral({ url: signed("a1") }, new Map(), "x.myshopify.com"), { url: "file:gift_card.jpg" });
  assert.deepEqual(unsigned({ url: signed("a1") }), unsigned({ url: signed("b2") }));
  assert.equal(unsigned({ url: signed("a1") }).url, "https://shopify-shop-assets.storage.googleapis.com/s/files/1/d/7dd1/files/gift_card.jpg");
  assert.equal(storeNeutral({ img: "https://cdn.shopify.com/s/files/1/x/a.png?v=1" }, new Map(), "x.myshopify.com").img, "file:a.png");
});
