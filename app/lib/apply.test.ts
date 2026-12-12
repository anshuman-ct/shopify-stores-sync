// Run: node --test app/lib/*.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { CUSTOMER_WRITTEN, ORDER_WRITTEN, PRODUCT_WRITTEN, conditionInput, discountValue, itemKeys, mailingAddress, minimumRequirement } from "./apply.server.ts";
import { flatten } from "./flatten.ts";
import { RESOURCES } from "./resources.server.ts";

test("a collection source condition reads back as the input that recreates it", async () => {
  // Shaped as the compare query's aliases return it.
  const collection = RESOURCES.find((r) => r.id === "collections")!;
  const node = {
    handle: "cheap",
    sources: [
      {
        __typename: "CollectionConditionsSource",
        title: "Rules",
        inclusion: {
          matchType: "ALL",
          conditions: [
            { __typename: "CollectionSourceInclusionConditionVariantPrice", variantPrice: "LESS_THAN", variantPriceValue: { amount: "800.0", currencyCode: "INR" } },
            { __typename: "CollectionSourceInclusionConditionProductTag", productTag: "TAGGED_WITH", productTagValues: ["Snow", "Sale"], productTagMatchType: "ANY" },
          ],
          selections: { nodes: [{ product: { id: "gid://shopify/Product/1", handle: "board" }, variantIds: null }] },
        },
        exclusion: null,
      },
    ],
  };
  const f = flatten(collection.unwrap!(node));
  assert.equal(f["sources[Rules].inclusion.selections[board].handle"], "board"); // keyed by product, not position
  const p = (i: number) => `sources[Rules].inclusion.conditions[${i}].`;
  assert.deepEqual(await conditionInput("shop", f, p(0)), { variantPrice: { relation: "LESS_THAN", value: { amount: "800.0", currencyCode: "INR" } } });
  assert.deepEqual(await conditionInput("shop", f, p(1)), { productTag: { relation: "TAGGED_WITH", matchType: "ANY", values: ["Snow", "Sale"] } });
  await assert.rejects(conditionInput("shop", { "c.__typename": "CollectionSourceInclusionConditionUnknown" }, "c."), /can't be applied yet/);
});

test("itemKeys lists each flattened list item once, nested lists included", () => {
  const f = {
    "variants[Red].price": "1",
    "variants[Red].selectedOptions[Color].value": "Red",
    "variants[Blue].price": "2",
    "variantsCount.count": "2",
    title: "x",
  };
  assert.deepEqual(itemKeys(f, "variants"), ["Red", "Blue"]);
  assert.deepEqual(itemKeys(f, "variants[Red].selectedOptions"), ["Color"]);
  assert.deepEqual(itemKeys(f, "media"), []);
});

test("mailingAddress maps the country code, and is undefined when the address is empty", () => {
  assert.deepEqual(mailingAddress({ "a.address1": "1 Main St", "a.countryCodeV2": "IN", "a.city": null }, "a"), {
    firstName: undefined,
    lastName: undefined,
    company: undefined,
    address1: "1 Main St",
    address2: undefined,
    city: undefined,
    provinceCode: undefined,
    zip: undefined,
    countryCode: "IN",
    phone: undefined,
  });
  assert.equal(mailingAddress({ a: null, "a.city": null }, "a"), undefined);
});

test("discount values and minimums become their input shapes", () => {
  const bxgy = {
    "customerGets.value.__typename": "DiscountOnQuantity",
    "customerGets.value.effect.__typename": "DiscountPercentage",
    "customerGets.value.effect.percentage": "0.1",
    "customerGets.value.quantity.quantity": "1",
  };
  assert.deepEqual(discountValue(bxgy, "customerGets.value"), { discountOnQuantity: { quantity: "1", effect: { percentage: 0.1 } } });
  assert.deepEqual(discountValue({ "v.__typename": "DiscountAmount", "v.amount.amount": "5.0", "v.appliesOnEachItem": "false" }, "v"), {
    discountAmount: { amount: "5.0", appliesOnEachItem: false },
  });
  assert.throws(() => discountValue({ "v.__typename": "Other" }, "v"), /can't be applied yet/);

  assert.deepEqual(minimumRequirement({ "minimumRequirement.__typename": "DiscountMinimumQuantity", "minimumRequirement.greaterThanOrEqualToQuantity": "3" }), {
    quantity: { greaterThanOrEqualToQuantity: "3" },
  });
  assert.equal(minimumRequirement({}), undefined);
});

test("apply checks the product fields it writes, not the ones Shopify works out", () => {
  for (const k of ["title", "descriptionHtml", "category.fullName", "options[Color].optionValues[Red].name", "variants[Red].price", "variants[Red].inventoryItem.unitCost.amount", "variants[Red].selectedOptions[Color].value",
    "media[0].alt", "media[0].image.url", "featuredMedia.image.url", "media[1].originUrl", "mediaCount.count",
    "resourcePublicationsV2[Online Store].isPublished", "unpublishedPublications[Point of Sale].channels[Point of Sale].name",
    "variants[Red].inventoryItem.inventoryLevels[Shop location].quantities[on_hand].quantity"]) {
    assert.ok(PRODUCT_WRITTEN.test(k), k);
  }
  for (const k of ["totalInventory", "priceRangeV2.minVariantPrice.amount", "media[0].image.width", "media[0].preview.image.url", "media[0].status", "options[Color].values", "options[Color].optionValues[Red].swatch.color",
    "variants[Red].title", "variants[Red].inventoryQuantity", "variants[Red].inventoryItem.inventoryLevels[Shop location].quantities[available].quantity", "marketPublications[0].isPublished", "resourcePublications[Online Store].isPublished"]) {
    assert.ok(!PRODUCT_WRITTEN.test(k), k);
  }
});

test("apply checks the order and customer fields it writes, not the ones Shopify works out", () => {
  for (const k of ["name", "lineItems[SKU-1].quantity", "lineItems[SKU-1].originalUnitPriceSet.shopMoney.amount", "shippingAddress.zip", "transactions[0].kind", "metafields[a.b].value"]) {
    assert.ok(ORDER_WRITTEN.test(k), k);
  }
  for (const k of ["risk.recommendation", "totalPriceSet.shopMoney.amount", "lineItems[SKU-1].originalUnitPriceSet.presentmentMoney.amount", "shippingAddress.latitude", "confirmationNumber", "fulfillments[0].status"]) {
    assert.ok(!ORDER_WRITTEN.test(k), k);
  }
  assert.ok(CUSTOMER_WRITTEN.test("addressesV2[0].city") && CUSTOMER_WRITTEN.test("defaultEmailAddress.marketingState"));
  assert.ok(!CUSTOMER_WRITTEN.test("statistics.rfmGroup") && !CUSTOMER_WRITTEN.test("orders[#1001].name"));
});
