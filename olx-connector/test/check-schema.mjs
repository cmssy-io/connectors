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
    sdk[area][name](input),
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
