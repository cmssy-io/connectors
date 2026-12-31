import assert from "node:assert/strict";
import { test } from "node:test";
import { createCmssyModel } from "./cmssy-model.mjs";
import { reconcileStock, stockWorld } from "./stock-pilot.mjs";

function fixture() {
  const world = stockWorld();
  return { ...world, events: structuredClone(world.rescan) };
}

function append(w, ...events) {
  for (const event of events) w.events.push({ ...event, position: ++w.through });
  for (const scan of [w.first, w.second, w.physical]) scan.through = w.through;
}

test("a missed sale blocks reconciliation until full journal replay, even after a restart", () => {
  const world = stockWorld();
  assert.throws(() => reconcileStock({ ...world, events: world.live }), /^Error: GAP$/);
  const events = [...world.live, ...world.rescan, ...world.rescan].reverse();
  const results = reconcileStock({ ...world, events });
  const market = { marketplace: "demo-market", account: "seller-1" };
  const store = { marketplace: "store", account: "seller-1" };
  assert.deepEqual(results, [
    { sku: "CASE", variantId: "black", sold: 3, restocked: 1, balance: 6, observed: 6,
      coverage: "AMBIGUOUS", poolConflict: false, reserve: 1, offers: [
        { ...market, externalOfferId: "101", listed: 3, ceiling: 3 },
        { ...market, externalOfferId: "102", listed: 2, ceiling: 2 },
        { ...store, externalOfferId: "101", listed: 0, ceiling: 0 },
      ] },
    { sku: "CASE", variantId: "white", sold: 0, restocked: 0, balance: 1, observed: 1,
      coverage: "MATCH", poolConflict: false, reserve: 0, offers: [
        { ...market, externalOfferId: "103", listed: 1, ceiling: 1 },
        { ...store, externalOfferId: "103", listed: 0, ceiling: 0 },
      ] },
    { sku: "CASE", variantId: "red", sold: 2, restocked: 0, balance: 1, observed: 1,
      coverage: "DIFFERENT", poolConflict: false, reserve: 0, offers: [
        { ...market, externalOfferId: "104", listed: 0, ceiling: 0 },
        { ...store, externalOfferId: "104", listed: 1, ceiling: 1 },
      ] },
  ], "Sales reduce their own pools once. Physical returns stay unassigned. Refunds and observations have no stock effect.");
  assert.deepEqual(reconcileStock(fixture()), results, "A fresh replay must reconstruct the same balances.");
});

test("redelivered business movements at new positions cannot charge or restock again", () => {
  const w = fixture();
  append(w, w.events[0], w.events[2], w.events[3]);
  assert.deepEqual(reconcileStock(w), reconcileStock(fixture()), "Delivery position is not movement identity.");
});

test("the same order and offer IDs at a second seller debit only that seller's pool", () => {
  const w = fixture();
  for (const pool of w.products[0].offers) {
    if (pool.marketplace === "store") Object.assign(pool, { marketplace: "demo-market", account: "seller-2" });
  }
  for (const row of [...w.events, ...w.first.rows, ...w.second.rows]) {
    if (row.marketplace === "store" && row.externalOfferId === "101") {
      Object.assign(row, { marketplace: "demo-market", account: "seller-2" });
    }
  }
  const [black] = reconcileStock(w);
  assert.deepEqual([black.sold, black.restocked, black.balance], [3, 1, 6]);
  assert.deepEqual(black.offers.map((o) => [o.account, o.ceiling]), [
    ["seller-1", 3], ["seller-1", 2], ["seller-2", 0],
  ]);
  append(w, { ...w.events[1], kind: "RESTOCK", receiptId: w.events[3].receiptId });
  w.physical.rows[0].quantity = 7;
  const [again] = reconcileStock(w);
  assert.deepEqual([again.sold, again.restocked, again.balance], [3, 2, 7],
    "A receipt ID is scoped to its seller. The same ID at another seller is a separate return.");
});

test("a refund sharing its document ID with a return does not replace the return", () => {
  const w = fixture();
  w.events[2].receiptId = w.events[3].receiptId;
  assert.deepEqual(reconcileStock(w), reconcileStock(fixture()),
    "Receipt IDs are scoped per kind. The physical return must still restock once.");
});

test("each line of one sale debits and returns on its own", () => {
  const w = fixture();
  const second = { ...w.events[1], lineId: "2", quantity: 2 };
  append(w, second, { ...second, kind: "RESTOCK", receiptId: "return-2" });
  for (const scan of [w.first, w.second]) {
    scan.rows.find((row) => row.marketplace === "demo-market" && row.externalOfferId === "101").quantity = 1;
  }
  const [black] = reconcileStock(w);
  assert.deepEqual([black.sold, black.restocked, black.balance, black.reserve], [5, 3, 6, 3],
    "Line 2 is a separate movement, not a replay of line 1.");
  assert.deepEqual(black.offers.map((o) => o.ceiling), [1, 2, 0]);
});

test("a second partial receipt restocks another unit without raising an offer", () => {
  const w = fixture();
  w.events[2] = { ...w.events[2], kind: "RESTOCK", receiptId: "return-2" };
  w.physical.rows[0].quantity = 7;
  const [black] = reconcileStock(w);
  assert.deepEqual([black.balance, black.restocked, black.reserve], [7, 2, 2]);
  assert.deepEqual(black.offers.map((o) => o.ceiling), [3, 2, 0]);
});

test("physical drift blocks only the affected variant and exposes the discrepancy", () => {
  const w = fixture();
  w.physical.rows[0].quantity = 4;
  const [black, white] = reconcileStock(w);
  assert.deepEqual([black.balance, black.observed, black.poolConflict], [6, 4, true]);
  assert.deepEqual(black.offers.map((o) => o.ceiling), [0, 0, 0]);
  assert.equal(white.offers[0].ceiling, 1, "Another variant retains its own allocation.");
});

test("a second seller cannot count as the candidate or offer the same last unit", () => {
  const w = fixture();
  const other = { marketplace: "demo-market", account: "seller-2", externalOfferId: "103" };
  w.products[1].offers.push({ ...other, units: 0 });
  for (const scan of [w.first, w.second]) scan.rows.push({ ...other, quantity: 1 });
  const [, white] = reconcileStock(w);
  assert.deepEqual([white.coverage, white.poolConflict], ["MATCH", true],
    "Coverage of one seller cannot justify aggregate exposure.");
  assert.deepEqual(white.offers.map((o) => o.ceiling), [1, 0, 0]);
  w.candidate.account = "unknown";
  assert.equal(reconcileStock(w)[1].coverage, "MISSING");
});

test("a lower listing quantity cannot free a unit for another channel or be raised automatically", () => {
  const w = fixture();
  for (const scan of [w.first, w.second]) {
    scan.rows.find((row) => row.marketplace === "demo-market" && row.externalOfferId === "103").quantity = 0;
  }
  const [, white] = reconcileStock(w);
  assert.deepEqual([white.coverage, white.reserve, ...white.offers.map((o) => o.ceiling)],
    ["DIFFERENT", 0, 0, 0], "Without withdrawal evidence, the unlisted unit stays in its original pool.");
});

for (const [title, reason, alter] of [
  ["one unit assigned twice", "POOL_OVERLAP", (w) => w.products[1].offers[1].units++],
  ["negative opening", "PRODUCT", (w) => w.products[0].available = -1],
  ["one offer linked to two variants", "OFFER_MAPPING", (w) => w.products[1].offers.push(w.products[0].offers[0])],
  ["missing SKU", "PRODUCT", (w) => w.products[0].sku = ""],
  ["duplicate variant", "PRODUCT", (w) => w.products.push(w.products[0])],
  ["foreign workspace", "SCOPE", (w) => w.events[0].workspaceId = "other"],
  ["unknown seller", "SCOPE", (w) => w.events[0].account = "other"],
  ["missing movement in the middle", "GAP", (w) => w.events.splice(2, 1)],
  ["competing journal positions", "POSITION_CONFLICT", (w) => w.events[0].position = 2],
  ["conflicting replay", "MOVEMENT_CONFLICT", (w) => w.events.push({ ...w.events[0], quantity: 1 })],
  ["return without matching sale", "UNMATCHED_RECEIPT", (w) => w.events[3].saleId = "unknown"],
  ["return against wrong pool", "UNMATCHED_RECEIPT", (w) => w.events[3].externalOfferId = "103"],
  ["return against another line", "UNMATCHED_RECEIPT", (w) => w.events[3].lineId = "2"],
  ["over-return", "EXCESS_RETURN", (w) => w.events[3].quantity = 3],
  ["partial returns exceeding the sale", "EXCESS_RETURN",
    (w) => w.events[2] = { ...w.events[2], kind: "RESTOCK", receiptId: "return-2", quantity: 2 }],
  ["refund above the sale", "EXCESS_REFUND", (w) => w.events[2].quantity = 3],
  ["partial refunds exceeding the sale", "EXCESS_REFUND",
    (w) => append(w, { ...w.events[2], receiptId: "refund-2", quantity: 2 })],
  ["one return receipt moved to another sale", "RECEIPT_REBOUND", (w) => {
    w.events[0].quantity = 1;
    append(w, { ...w.events[0], saleId: "101" }, { ...w.events[3], saleId: "101" });
  }],
  ["changed receipt quantity", "MOVEMENT_CONFLICT", (w) => w.events.push({ ...w.events[3], quantity: 2 })],
  ["sale beyond pool", "POOL_EXHAUSTED", (w) => w.events[0].quantity = 3],
  ["fractional sale", "MOVEMENT", (w) => w.events[0].quantity = 0.5],
  ["unknown movement", "KIND", (w) => w.events[0].kind = "PAYMENT"],
  ["missing receipt identity", "RECEIPT", (w) => delete w.events[3].receiptId],
  ["unobserved position", "POSITION", (w) => w.events[0].position = 6],
  ["old observation", "CUTOFF", (w) => w.first.through--],
  ["foreign count", "CUTOFF", (w) => w.physical.workspaceId = "other"],
  ["partial scan", "INCOMPLETE", (w) => w.second.rows.pop()],
  ["missing variant count", "INCOMPLETE", (w) => w.physical.rows.pop()],
  ["duplicate record", "SCAN_ROW", (w) => w.first.rows.push(w.first.rows[0])],
  ["unknown quantity", "SCAN_ROW", (w) => w.first.rows[0].quantity = null],
  ["unresolved drift", "DRIFT", (w) => w.second.rows[0].quantity++],
]) {
  test("stock pilot refuses " + title, () => {
    const w = fixture();
    alter(w);
    assert.throws(() => reconcileStock(w), { message: reason }, "Never infer a safe balance from " + title);
  });
}

test("replayed store and marketplace debits agree with the existing Cmssy sales model", async () => {
  const w = fixture();
  const { workspaceId } = w;
  const actor = { workspaceId, integrationId: "link" };
  const { operator, connect, read } = createCmssyModel({ clock: () => new Date(5000) });
  operator.integration({ ...actor, scopes: ["sales:import"] });
  const { sales } = connect(actor);
  const ids = new Map();
  for (const product of w.products) {
    for (const { marketplace, account, externalOfferId } of product.offers) {
      const accountId = marketplace;
      operator.assign({ ...actor, accountId, marketplace, account });
      const sku = product.sku + "-" + product.variantId;
      const listingId = operator.listing({ workspaceId, accountId, sku, available: product.available, category: {} });
      ids.set(marketplace + externalOfferId, { sku, listingId });
    }
  }
  for (const event of [...w.live, ...w.events]) {
    if (event.kind !== "SALE") continue;
    const { marketplace, account, externalOfferId, saleId, lineId, quantity } = event;
    const { sku } = ids.get(marketplace + externalOfferId);
    const document = { source: { marketplace, account }, saleId, soldAt: new Date(1000).toISOString(),
      lines: [{ id: lineId, sku, quantity }] };
    const result = await sales.import({ document, stock: { mode: "LOCAL" } });
    assert.equal(result.status, "IMPORTED");
  }
  assert.deepEqual(read.effects(workspaceId, "STOCK_DRAWN").map((e) => e.quantity), [2, 1, 2]);
  for (const item of reconcileStock(w)) {
    const offer = item.offers[0];
    const { listingId } = ids.get(offer.marketplace + offer.externalOfferId);
    const { available } = read.listing(workspaceId, listingId);
    assert.equal(available + item.restocked, item.balance, "Replay must agree with the stored sales debits.");
  }
});
