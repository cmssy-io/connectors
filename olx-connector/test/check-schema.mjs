// @ts-check
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import {
  buildSchema,
  parse,
  validate,
  getOperationAST,
  getVariableValues,
} from "graphql";
import { createCommerceApi } from "@cmssy/core/commerce";
import { catalogProbePort } from "../../channel-connector/src/catalog-probe.mjs";
import { discoveryPort } from "../../channel-connector/src/discovery-wire.mjs";
import { approvedPage } from "../src/approved-catalog.mjs";
import { discoveryOffer } from "../src/discovery-offer.mjs";
import { fixture, listing, money, since } from "../src/fixture.mjs";

// Collect calls at the SDK boundary, then validate actual serialized operations
// and variables. No workspace credentials or network access are required.
const schema = buildSchema(readFileSync(0, "utf8"));
const w = fixture(),
  calls = [];
try {
  for (const area of ["listings", "sales"]) {
    const methods = w.cmssy[area];
    for (const [name, fn] of Object.entries(methods)) {
      methods[name] = async (input) => {
        calls.push({ area, name, input: structuredClone(input) });
        const result = await fn(input);
        if (area === "sales" && name === "import")
          throw new Error("lost import response");
        return result;
      };
    }
  }
  const id = await w.publish();
  w.operator.edit(id, { price: money(3199) });
  await w.command(id, "UPDATE_PRICE");
  w.buy();
  await assert.rejects(w.worker.orders(since), /lost import response/);
  await w.worker.orders(since);
  await w.worker.connector.observeStock({
    listingId: id,
    externalOfferId: "500",
  });
  w.operator.setOnHand(listing.sku, 0);
  await w.command(id, "UPDATE_STOCK");
} finally {
  w.close();
}
const scanId = "1".repeat(24);
const observedAt = "2026-03-01T10:00:00.000Z";
calls.push(
  {
    area: "discovery",
    name: "work",
    input: { marketplace: "olx", account: "42" },
  },
  {
    area: "discovery",
    name: "submit",
    input: {
      scanId,
      pass: 1,
      sequence: 0,
      cursor: null,
      nextCursor: "example",
      declaredTotal: 2,
      final: false,
      offers: [
        discoveryOffer(
          {
            id: 123,
            title: "QA",
            category_id: 100,
            status: "active",
            price: {
              value: 1,
              currency: "PLN",
              trade: false,
              budget: false,
              negotiable: false,
            },
          },
          observedAt,
        ),
      ],
    },
  },
  { area: "discovery", name: "defer", input: [scanId, observedAt] },
);
const probe = {
  planId: scanId,
  expectedRevision: "0".repeat(64),
  nonce: "00000000-cab5-4000-abcd-000000000000",
  accountId: "a".repeat(24),
  successorIntegrationId: "b".repeat(24),
  tokenId: "c".repeat(24),
  keys: [{ namespace: "adverts", externalOfferId: "123" }],
};
calls.push(
  {
    area: "probe",
    name: "check",
    input: [probe, { marketplace: "olx", account: "42" }],
  },
  {
    area: "probe",
    name: "answer",
    input: [
      probe,
      [
        discoveryOffer(
          { id: 123, title: "QA", status: "active", category_id: 100 },
          observedAt,
        ),
      ],
    ],
  },
);
calls.push({
  area: "catalog",
  name: "approvedPage",
  input: {
    accountId: scanId,
    source: { marketplace: "olx", account: "42" },
    assignmentRevision: 1,
    page: 1,
    setId: "2".repeat(24),
    approvalFingerprint: "a".repeat(64),
  },
});
const names = new Set();
for (const { area, name, input } of calls) {
  /** @type {{query:string,variables:Record<string,unknown>}[]} */
  const captures = [];
  const sdk = createCommerceApi({
    apiUrl: "https://offline.invalid/graphql",
    token: "fixture",
    retry: false,
    fetch: async (_, init) => {
      captures.push(JSON.parse(String(init.body)));
      return Response.json({ errors: [{ message: "offline capture" }] });
    },
  });
  await assert.rejects(
    area === "catalog"
      ? approvedPage(sdk, input)
      : area === "probe" && Array.isArray(input)
        ? catalogProbePort(sdk)[name](...input)
        : area === "discovery"
          ? discoveryPort(sdk)[name](
              ...(name === "defer" && Array.isArray(input) ? input : [input]),
            )
          : sdk[area][name](input),
    "transport must return a synthetic refusal",
  );
  assert.equal(captures.length, 1);
  const [body] = captures;
  assert.ok(body, "no serialized request for " + name);
  const document = parse(body.query);
  const op = getOperationAST(document);
  const errors = validate(schema, document);
  assert.deepEqual(
    errors.map((e) => e.message),
    [],
    name + " operation",
  );
  const values = getVariableValues(
    schema,
    op.variableDefinitions,
    body.variables,
  );
  assert.deepEqual(
    values.errors?.map((e) => e.message) ?? [],
    [],
    name + " variables",
  );
  names.add(area + "." + name);
}
for (const name of [
  "catalog.approvedPage",
  "probe.check",
  "probe.answer",
  "discovery.work",
  "discovery.submit",
  "discovery.defer",
  "listings.announceCapabilities",
  "listings.reportCategories",
  "listings.reportSchema",
  "listings.claimCommand",
  "listings.reportCommand",
  "listings.observeStock",
  "sales.check",
  "sales.import",
  "sales.result",
])
  assert.ok(names.has(name), name);
console.log(
  "Validated",
  calls.length,
  "requests across",
  names.size,
  "SDK operations",
);
