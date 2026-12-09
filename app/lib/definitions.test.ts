// Run: node --test app/lib/*.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { definitionEntries, type MetafieldDefinitionNode, type MetaobjectDefinitionNode } from "./definitions.ts";
import { diffEntries } from "./metaobject-diff.ts";

const field = (key: string, extra: Partial<MetaobjectDefinitionNode["fieldDefinitions"][number]> = {}) => ({
  key,
  name: key,
  description: null,
  required: false,
  type: { name: "single_line_text_field" },
  validations: [],
  ...extra,
});

const kb = (storeId: string, fields: MetaobjectDefinitionNode["fieldDefinitions"]): MetaobjectDefinitionNode => ({
  id: `gid://shopify/MetaobjectDefinition/${storeId}`,
  type: "shopify--knowledge-base-fact",
  name: "Knowledge Base Facts",
  description: null,
  displayNameKey: "title",
  access: { admin: "PUBLIC_READ_WRITE", storefront: "NONE" },
  capabilities: { publishable: { enabled: false }, renderable: null },
  fieldDefinitions: fields,
});

const choices = (list: string[]) => [{ name: "choices", value: JSON.stringify(list) }];

test("identical schemas in two stores (different IDs) have no diff", () => {
  const base = definitionEntries([kb("1", [field("title"), field("source")])], []);
  const head = definitionEntries([kb("2", [field("title"), field("source")])], []);
  assert.equal(diffEntries(base, head).unchanged, 1);
});

test("added field, changed validation, required and field order all show", () => {
  const base = definitionEntries([kb("1", [field("source", { validations: choices(["admin", "manual"]) })])], []);
  const head = definitionEntries(
    [
      kb("2", [
        field("country_code", { required: true }),
        field("source", { validations: choices(["admin", "manual", "api"]) }),
      ]),
    ],
    [],
  );
  const changes = Object.fromEntries(diffEntries(base, head).modified[0].changes.map((c) => [c.field, c]));
  assert.equal(changes["field.country_code.type"].after, "single_line_text_field");
  assert.equal(changes["field.country_code.required"].after, "true");
  assert.equal(changes["field.source.validation.choices"].after, '["admin","manual","api"]');
  assert.equal(changes.fieldOrder.after, '["country_code","source"]');
});

test("removed field shows only before values", () => {
  const base = definitionEntries([kb("1", [field("title"), field("old")])], []);
  const head = definitionEntries([kb("2", [field("title")])], []);
  const changes = diffEntries(base, head).modified[0].changes;
  assert.ok(changes.some((c) => c.field === "field.old.type" && c.after === null));
});

test("metaobject reference validations compare by type, not store-specific ID", () => {
  const ref = (storeId: string): MetaobjectDefinitionNode => ({
    ...kb(`9${storeId}`, [
      field("fact", {
        type: { name: "metaobject_reference" },
        validations: [{ name: "metaobject_definition_id", value: `gid://shopify/MetaobjectDefinition/${storeId}` }],
      }),
    ]),
    type: "faq",
  });
  const base = definitionEntries([kb("1", []), ref("1")], []);
  const head = definitionEntries([kb("2", []), ref("2")], []);
  const diff = diffEntries(base, head);
  assert.equal(diff.unchanged, 2);
  assert.equal(
    base.find((e) => e.key?.endsWith("faq"))!.fields["field.fact.validation.metaobject_definition_id"],
    "MetaobjectDefinition:shopify--knowledge-base-fact",
  );
});

test("metafield definitions are keyed by owner + namespace.key", () => {
  const mf = (type: string): MetafieldDefinitionNode => ({
    namespace: "custom",
    key: "care",
    name: "Care",
    description: null,
    ownerType: "PRODUCT",
    type: { name: type },
    validations: [],
    pinnedPosition: 1,
    access: { admin: "PUBLIC_READ_WRITE", storefront: "PUBLIC_READ", customerAccount: "NONE" },
    capabilities: { adminFilterable: { enabled: false } },
  });
  const diff = diffEntries(definitionEntries([], [mf("single_line_text_field")]), definitionEntries([], [mf("multi_line_text_field")]));
  assert.equal(diff.modified[0].key, "metafield definition · PRODUCT · custom.care");
  assert.deepEqual(diff.modified[0].changes, [
    { field: "type", before: "single_line_text_field", after: "multi_line_text_field" },
  ]);
});

test("pin position doesn't show as a change, pinning does", () => {
  const mf = (pinnedPosition: number | null): MetafieldDefinitionNode => ({
    namespace: "custom", key: "care", name: "Care", description: null, ownerType: "PRODUCT", type: { name: "boolean" },
    validations: [], pinnedPosition, access: { admin: "PUBLIC_READ_WRITE", storefront: "NONE", customerAccount: "NONE" }, capabilities: {},
  });
  assert.equal(diffEntries(definitionEntries([], [mf(1)]), definitionEntries([], [mf(3)])).modified.length, 0);
  assert.deepEqual(diffEntries(definitionEntries([], [mf(null)]), definitionEntries([], [mf(2)])).modified[0].changes, [
    { field: "pinned", before: "false", after: "true" },
  ]);
});
