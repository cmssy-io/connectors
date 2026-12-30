// @ts-check
import test from "node:test";
import assert from "node:assert/strict";
import { createOlxReader } from "../src/olx.mjs";
import { sampleAdverts, simulate } from "../src/simulation.mjs";

function reader(transport) {
  return createOlxReader({ transport, token: "fixture", sellerId: "42" });
}
function pages(...rows) {
  return reader(async (url) =>
    url.endsWith("/me")
      ? Response.json({ data: { id: 42 } })
      : Response.json({ data: rows.shift() }),
  );
}
const advert = sampleAdverts()[1];

test("maps the seller and discards private fields, quantity and untrusted SKU hints", async () => {
  const api = pages(
    [
      {
        ...advert,
        contact: { name: "private" },
        quantity: 100,
        external_id: "test-sku",
      },
    ],
    [],
  );
  assert.deepEqual(api.identity(), {
    marketplace: "olx",
    account: "42",
    namespace: "adverts",
  });
  assert.deepEqual(await api.scan(), {
    offers: [
      {
        id: "1001",
        title: "Etui QA 1",
        state: "ACTIVE",
        price: { amountMinor: 2999, currency: "PLN" },
      },
    ],
    skipped: 0,
  });
});
test("rejects other or ambiguous sellers before fetching adverts", async () => {
  for (const profile of [
    { id: 43 },
    { id: 42, data: { id: 43 } },
    { data: { id: 42 }, id: 43 },
    { id: 0 },
    {},
  ]) {
    const calls = [];
    const api = reader(async (url) => {
      calls.push(url);
      return Response.json(profile);
    });
    await assert.rejects(api.scan(), /seller mismatch|Invalid OLX identifier/);
    assert.deepEqual(calls, ["https://www.olx.pl/api/partner/users/me"]);
  }
});
test("does not round or invent an ordinary PLN price", async () => {
  const prices = [
    { value: "0.01" },
    { value: 1.1 },
    { value: 1.001 },
    { value: -1 },
    { value: "0.00" },
    { currency: "EUR" },
    { trade: true },
    { negotiable: true },
    { budget: true },
    { value: 21474836.48 },
  ];
  const rows = prices.map((patch, i) => ({
    ...advert,
    id: i + 1,
    price: { ...advert.price, ...patch },
  }));
  const { offers } = await pages(rows, []).scan();
  assert.deepEqual(
    offers.map((row) => row.price?.amountMinor ?? null),
    [1, 110, null, null, null, null, null, null, null, null],
  );
});
test("continues after short pages and fails on duplicate or malformed responses", async () => {
  const offset = [];
  const api = reader(async (url) => {
    if (url.endsWith("/me")) return Response.json({ id: 42 });
    offset.push(new URL(url).search);
    return Response.json({
      data:
        offset.length === 1
          ? [{ ...advert, status: "moderated" }]
          : offset.length === 2
            ? [{ ...advert, id: 123 }]
            : [],
    });
  });
  assert.deepEqual(await api.scan().then((s) => [s.skipped, s.offers[0].id]), [
    1,
    "123",
  ]);
  assert.deepEqual(offset, [
    "?offset=0&limit=50",
    "?offset=1&limit=50",
    "?offset=2&limit=50",
  ]);
  await assert.rejects(pages([advert], [advert]).scan(), /Duplicate/);
  await assert.rejects(pages(null).scan(), /Invalid OLX page/);
  await assert.rejects(
    pages([{ ...advert, id: Number.MAX_SAFE_INTEGER + 1 }]).scan(),
    /Invalid OLX identifier/,
  );
});
test("refuses redirects, expired tokens, throttling and upstream failures without echoing bodies", async () => {
  for (const status of [302, 401, 403, 429, 500]) {
    const api = reader(async () => new Response("fixture-secret", { status }));
    await assert.rejects(
      api.scan(),
      (err) =>
        err instanceof Error &&
        err.message.startsWith("OLX HTTP " + status + " ") &&
        !err.message.includes("fixture-secret"),
    );
  }
  await assert.rejects(
    reader(async () => {
      throw new Error("fixture-secret");
    }).scan(),
    { message: "OLX unavailable or invalid JSON" },
  );
});
test("two scans in different order converge across OLX and Cmssy page boundaries", async () => {
  const rows = sampleAdverts();
  const session = await simulate(rows, rows.toReversed());
  assert.equal(session.phase, "READY");
  assert.equal(session.digests.length, 3);
  assert.deepEqual(
    session.items.map((i) => i.externalOfferId),
    Array.from({ length: 102 }, (_, i) => String(1000 + i)),
  );
  assert.equal(session.items[0].namespace, "adverts");
  assert.equal(session.items[0].price, undefined);
  assert.equal(session.items[1].price.amountMinor, 2999);
});
test("a price change between scans blocks import", async () => {
  const rows = sampleAdverts();
  const changed = structuredClone(rows);
  changed[68].price.value = 99;
  await assert.rejects(simulate(rows, changed), { code: "CONFLICT" });
});
