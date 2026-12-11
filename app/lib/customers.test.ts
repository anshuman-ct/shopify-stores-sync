// Run: node --test app/lib/*.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { CUSTOMER_WRITTEN, addressesOf, consentInputs } from "./apply.server.ts";

test("customer consent copies the states apply can set, from email, SMS and WhatsApp", () => {
  const c = consentInputs({
    "defaultEmailAddress.marketingState": "PENDING",
    "defaultEmailAddress.marketingOptInLevel": "CONFIRMED_OPT_IN",
    "defaultPhoneNumber.smsMarketingConsent.state": "SUBSCRIBED",
    "defaultPhoneNumber.smsMarketingConsent.updatedAt": "2026-01-01T00:00:00Z",
    "defaultPhoneNumber.whatsAppMarketingConsent.state": "NEVER_SUBSCRIBED",
  });
  assert.deepEqual(c.email, { marketingState: "PENDING", marketingOptInLevel: "CONFIRMED_OPT_IN", consentUpdatedAt: undefined });
  assert.deepEqual(c.sms, { marketingState: "SUBSCRIBED", marketingOptInLevel: undefined, consentUpdatedAt: "2026-01-01T00:00:00Z" });
  assert.equal(c.whatsApp, undefined); // only Shopify sets "never subscribed"
  assert.ok(CUSTOMER_WRITTEN.test("defaultPhoneNumber.whatsAppMarketingConsent.state") && CUSTOMER_WRITTEN.test("dataSaleOptOut"));
});

test("customer addresses pair by their snapshot key", () => {
  const a = addressesOf({ "addressesV2[Ann Lee].city": "Pune", "addressesV2[Ann Lee].countryCodeV2": "IN", "addressesV2[1].city": null, "defaultAddress.city": "Pune" });
  assert.deepEqual([...a.keys()], ["Ann Lee"]); // an empty address isn't one
  assert.equal(a.get("Ann Lee")?.countryCode, "IN");
});
