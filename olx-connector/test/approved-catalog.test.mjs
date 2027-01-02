// @ts-check
import test from "node:test";
import assert from "node:assert/strict";
import { digest } from "../../channel-connector/src/config.mjs";
import { discoveryOffer } from "../src/discovery-offer.mjs";
import { OlxError } from "../src/olx.mjs";
import {
  readApprovedCatalog,
  verifiedTarget,
} from "../src/approved-catalog.mjs";

const config = {
  workspaceId: "a".repeat(24),
  integrationId: "b".repeat(24),
  accountId: "c".repeat(24),
};
const setId = "d".repeat(24);
const observedAt = "2027-01-02T10:00:00.000Z";
const base = { config, sellerId: "42", assignmentRevision: 3 };

const link = (id, listingId = "e".repeat(24)) => ({
  namespace: "adverts",
  externalOfferId: String(id),
  listingId,
  mark: "f".repeat(64),
});
const pageOf = (page, pageCount, total, links, extra = {}) => ({
  setId,
  accountId: config.accountId,
  assignmentRevision: 3,
  page,
  pageCount,
  total,
  links,
  ...extra,
});
const skuMap = { lookup: (id) => (id === "900" ? null : "SKU-" + id) };

function reader(pages) {
  const calls = [];
  const readPage = async (request) => {
    calls.push(request);
    return structuredClone(pages[request.page]);
  };
  return { readPage, calls };
}
const read = (pages, extra = {}) => {
  const r = reader(pages);
  return {
    r,
    run: () =>
      readApprovedCatalog({ ...base, skuMap, readPage: r.readPage, ...extra }),
  };
};
const rejects = (promise) => assert.rejects(promise, OlxError);

test("reads every page, pins the first setId and keeps order, sku and mark", async () => {
  const { r, run } = read([
    pageOf(0, 2, 3, [link(101), link(900)]),
    pageOf(1, 2, 3, [link(102, "1".repeat(24))]),
  ]);
  const result = await run();
  assert.equal(result.setId, setId);
  assert.deepEqual(
    result.links.map((l) => [l.externalOfferId, l.sku, l.mark]),
    [
      ["101", "SKU-101", "f".repeat(64)],
      ["900", null, "f".repeat(64)],
      ["102", "SKU-102", "f".repeat(64)],
    ],
  );
  assert.deepEqual(r.calls, [
    {
      accountId: config.accountId,
      assignmentRevision: 3,
      page: 0,
      setId: null,
    },
    { accountId: config.accountId, assignmentRevision: 3, page: 1, setId },
  ]);
});

test("accepts empty pages and retains repeated listings for review", async () => {
  assert.deepEqual(await read([pageOf(0, 1, 0, [])]).run(), {
    setId,
    links: [],
  });
  const same = [link(1), link(2)];
  const { links } = await read([pageOf(0, 1, 2, same)]).run();
  assert.equal(links.length, 2);
});

test("does not truncate at the page and total limits", async () => {
  const full = Array.from({ length: 500 }, (_, i) => link(i + 1));
  assert.equal((await read([pageOf(0, 1, 500, full)]).run()).links.length, 500);
  await rejects(read([pageOf(0, 1, 501, [...full, link(501)])]).run());
  for (const page of [pageOf(0, 2, 250001, []), pageOf(0, 501, 0, [])]) {
    const invalid = read([page]);
    await rejects(invalid.run());
    assert.equal(invalid.r.calls.length, 1);
  }
  const boundary = read(
    Array.from({ length: 500 }, (_, i) =>
      pageOf(i, 500, 1, i === 499 ? [link(1)] : []),
    ),
  );
  assert.equal((await boundary.run()).links.length, 1);
  assert.equal(boundary.r.calls.length, 500);
});

test("rejects a drifting page", async () => {
  const good = (page) => pageOf(page, 2, 2, [link(page + 1)]);
  const drifts = [
    { setId: "9".repeat(24) },
    { accountId: "9".repeat(24) },
    { assignmentRevision: 4 },
    { page: 0 },
    { pageCount: 3 },
    { total: 3 },
  ];
  await rejects(read([pageOf(0, 2, 3, [link(1)]), good(1)]).run());
  await rejects(
    read([pageOf(0, 2, 2, [link(1)]), pageOf(1, 1, 2, [link(2)])]).run(),
  );
  for (const drift of drifts)
    await rejects(read([good(0), { ...good(1), ...drift }]).run());
});

test("rejects bad numbers, shape and counts", async () => {
  const bad = [
    pageOf(0, 0, 0, []),
    pageOf(0, 501, 0, []),
    pageOf(0, 1.5, 0, []),
    pageOf(0, 1, -1, []),
    pageOf(0, 1, 1, []),
    pageOf(0, 1, 0, [link(1)]),
    pageOf(0, 1, 0, null),
    { ...pageOf(0, 1, 0, []), links: "x" },
    { ...pageOf(0, 1, 0, []), setId: null },
  ];
  for (const page of bad) await rejects(read([page]).run());
});

test("rejects invalid links and duplicate offers across pages", async () => {
  const bad = [
    { ...link(1), namespace: "other" },
    { ...link(1), externalOfferId: "0" },
    { ...link(1), externalOfferId: "01" },
    { ...link(1), externalOfferId: 1 },
    { ...link(1), listingId: "E".repeat(24) },
    { ...link(1), mark: "F".repeat(64) },
    { ...link(1), mark: "f".repeat(63) },
    null,
  ];
  for (const one of bad) await rejects(read([pageOf(0, 1, 1, [one])]).run());
  await rejects(
    read([pageOf(0, 2, 2, [link(1)]), pageOf(1, 2, 2, [link(1)])]).run(),
  );
});

test("rejects bad scope and an SKU map that returns junk", async () => {
  const page = [pageOf(0, 1, 1, [link(1)])];
  for (const extra of [
    { sellerId: 42 },
    { sellerId: "" },
    { assignmentRevision: 0 },
    { config: { ...config, accountId: "nope" } },
    { skuMap: { lookup: () => undefined } },
    { skuMap: { lookup: () => " SKU" } },
    { skuMap: {} },
  ])
    await rejects(read(page, extra).run());
});

test("stops on a failing reader without returning partial links", async () => {
  const boom = new Error("transport down");
  await assert.rejects(
    readApprovedCatalog({
      ...base,
      skuMap,
      readPage: async ({ page }) => {
        if (page === 1) throw boom;
        return pageOf(0, 2, 1, [link(1)]);
      },
    }),
    boom,
  );
});

test("errors carry no catalog data", async () => {
  await assert.rejects(
    read([pageOf(0, 1, 1, [{ ...link(777), mark: "secret-sku" }])]).run(),
    (error) => error instanceof Error && !/777|secret-sku/.test(error.message),
  );
});

// verifiedTarget
const row = {
  id: 555,
  status: "active",
  title: "  Rower   górski ",
  category_id: 77,
  price: {
    value: 199.5,
    currency: "PLN",
    trade: false,
    budget: false,
    negotiable: false,
  },
  external_id: "SKU-WRONG-555",
  activated_at: "2027-01-01T00:00:00Z",
};
const offer = discoveryOffer(row, observedAt);
const mark = (sku, o = offer) =>
  digest([
    o.fingerprint,
    o.state,
    sku,
    o.categoryId,
    o.quantity,
    o.price?.amountMinor ?? null,
    o.price?.currency ?? null,
  ]);
const approved = (sku = "SKU-555") => ({
  ...link(555),
  sku,
  mark: mark(sku),
});
const verify = (over = {}) =>
  verifiedTarget({
    ...base,
    link: approved(),
    row,
    observedAt,
    ...over,
  });

test("verifiedTarget reproduces the preview input from the pinned SKU", () => {
  assert.deepEqual(verify(), {
    ...config,
    sellerId: "42",
    assignmentRevision: 3,
    listingId: "e".repeat(24),
    externalOfferId: "555",
    sku: "SKU-555",
    fingerprint: offer.fingerprint,
  });
});

test("verifiedTarget never takes the SKU from external_id", () => {
  // row.external_id is "SKU-WRONG-555"; the pinned link SKU wins.
  assert.equal(verify({ link: approved("SKU-A") }).sku, "SKU-A");
  assert.throws(() => verify({ link: { ...approved(), sku: null } }), OlxError);
});

test("verifiedTarget rejects every change the mark covers", () => {
  const changed = [
    { ...row, title: "Inny" },
    { ...row, category_id: 78 },
    { ...row, price: { ...row.price, value: 200 } },
    { ...row, price: undefined },
    { ...row, status: "paused" },
    { ...row, id: 556 },
    { ...row, activated_at: "2027-01-02T00:00:00Z" },
  ];
  for (const r of changed) assert.throws(() => verify({ row: r }), OlxError);
  assert.throws(
    () => verify({ link: { ...approved(), sku: "SKU-OTHER" } }),
    OlxError,
  );
  assert.throws(
    () => verify({ link: { ...approved(), mark: "0".repeat(64) } }),
    OlxError,
  );
});

test("verifiedTarget rejects bad scope and observation time", () => {
  for (const over of [
    { sellerId: "x" },
    { assignmentRevision: 1.5 },
    { observedAt: "2027-01-02T10:00:00+01:00" },
    { row: null },
    { link: { ...approved(), namespace: "x" } },
  ])
    assert.throws(() => verify(over), OlxError);
});
