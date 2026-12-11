// Run: node --test app/lib/*.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { flatten } from "./flatten.ts";
import { RESOURCES, byIdQuery, completeLists, nextPageQuery, withItemOrder, type NestedList } from "./resources.server.ts";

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

test("completeLists reads every remaining page, including lists inside list items and behind unions", async () => {
  const items: NestedList = { name: "metafields", first: 1, selection: "key" };
  const codes: NestedList = { name: "codes", first: 1, selection: "code" };
  const conn = (values: string[], field: string, more: boolean, cursor = "c1") => ({ nodes: values.map((v) => ({ [field]: v })), pageInfo: { hasNextPage: more, endCursor: cursor } });
  const record = {
    id: "gid://shopify/DiscountNode/1",
    discount: { __typename: "DiscountCodeBasic", codes: conn(["A"], "code", true) },
    variants: { nodes: [{ id: "gid://shopify/ProductVariant/9", metafields: conn(["x"], "key", true) }, { id: "v2", metafields: conn(["y"], "key", false) }] },
  };
  const asked: { query: string; variables: Record<string, unknown> }[] = [];
  // A fake store: two more code pages, one more metafield page.
  const run = async (query: string, variables: Record<string, unknown>) => {
    asked.push({ query, variables });
    if (query.includes("codes")) {
      return variables.after === "c1" ? { node: { discount: { codes: conn(["B"], "code", true, "c2") } } } : { node: { discount: { codes: conn(["C"], "code", false) } } };
    }
    return { node: { metafields: conn(["z"], "key", false) } };
  };
  await completeLists(
    record,
    [
      { path: "discount.codes", owner: "DiscountNode", list: codes },
      { path: "variants[].metafields", owner: "ProductVariant", list: items },
    ],
    run,
  );
  assert.deepEqual(record.discount.codes.nodes.map((n) => n.code), ["A", "B", "C"]);
  assert.deepEqual(record.variants.nodes[0].metafields.nodes.map((n) => n.key), ["x", "z"]);
  assert.equal(asked.length, 3); // the second variant had no more pages
  assert.deepEqual(asked[2].variables, { id: "gid://shopify/ProductVariant/9", after: "c1" });
  assert.equal(
    asked[0].query,
    nextPageQuery("DiscountNode", [{ field: "discount", typename: "DiscountCodeBasic" }], codes),
  );
  assert.match(asked[0].query, /node\(id: \$id\) \{ \.\.\. on DiscountNode \{ discount \{ \.\.\. on DiscountCodeBasic \{ codes\(first: 1, after: \$after\)/);
});

test("a next-page query declares the @include gates its selection uses, and gets their values", async () => {
  const list: NestedList = { name: "lineItems", first: 1, selection: "id staffMember @include(if: $users) { id }" };
  const query = nextPageQuery("Order", [], list);
  assert.match(query, /query NextPage\(\$id: ID!, \$after: String, \$users: Boolean!\)/);
  assert.doesNotMatch(query, /\$returns/);
  const record = { id: "o1", lineItems: { nodes: [{ id: "l1" }], pageInfo: { hasNextPage: true, endCursor: "c" } } };
  const sent: Record<string, unknown>[] = [];
  await completeLists(record, [{ path: "lineItems", owner: "Order", list }], async (_q, v) => {
    sent.push(v);
    return { node: { lineItems: { nodes: [{ id: "l2" }], pageInfo: { hasNextPage: false, endCursor: null } } } };
  }, { users: false, returns: true });
  assert.deepEqual(sent, [{ users: false, id: "o1", after: "c" }]);
  assert.deepEqual(record.lineItems.nodes.map((n) => n.id), ["l1", "l2"]);
});

test("a one-record-per-page query becomes a read by ID, keeping its gates and selection", () => {
  const paged = `query P($after: String, $users: Boolean!) {
    products(first: 1, after: $after) {
      nodes { id handle staff @include(if: $users) { id } }
      pageInfo { hasNextPage endCursor }
    }
  }`;
  const q = byIdQuery(paged, "products", "Product");
  assert.equal(q.replace(/\s+/g, " "), "query P($ids: [ID!]!, $users: Boolean!) { nodes(ids: $ids) { ... on Product { id handle staff @include(if: $users) { id } } } }");
  for (const r of RESOURCES.filter((x) => x.type)) assert.doesNotThrow(() => byIdQuery(r.query!, r.root!, r.type!));
  assert.throws(() => byIdQuery(paged.replace("first: 1", "first: 50"), "products", "Product"));
});
