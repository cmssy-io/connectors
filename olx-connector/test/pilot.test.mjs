// @ts-check
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  fixture,
  orderId,
  listing,
  money,
  profile,
  since,
} from "../src/fixture.mjs";
import { createPilot } from "../src/pilot.mjs";
import { createOlxReader, createPilotPartner } from "../src/olx.mjs";
import { createBody } from "../src/adverts.mjs";
import { readOrder, saleForOrder } from "../src/orders.mjs";

function setup(t) {
  const w = fixture();
  t.after(w.close);
  return w;
}
const observe = (w, id) =>
  w.worker.connector.observeStock({ listingId: id, externalOfferId: "500" });

test("publish via Cmssy claim, read actual OLX result, bind external id only once", async (t) => {
  const w = setup(t);
  w.flags.loseResponse = true;
  const id = await w.publish();
  assert.equal(w.writes.length, 1);
  const [{ path, method, body }] = w.writes;
  assert.deepEqual(
    [
      path,
      method,
      body.quantity,
      body.price.value,
      body.ad_delivery.delivery_package_ids,
    ],
    ["adverts", "POST", 5, 29.99, ["qa-small"]],
  );
  assert.deepEqual(body.attributes, [{ code: "color", value: "blue" }]);
  assert.match(body.external_id, /^[a-f0-9]{32}$/);
  assert.equal(w.operator.listing(id).bindings[0].externalOfferId, "500");
  await w.worker.cycle(since);
  assert.equal(w.rows.size, 1);
  assert.equal(w.writes.length, 1);
});

test("update price without sending stale quantity and preserve a manual price change", async (t) => {
  const w = setup(t);
  const id = await w.publish();
  w.rows.get("500").quantity = 2;
  w.operator.edit(id, { price: money(3599) });
  assert.equal((await w.command(id, "UPDATE_PRICE")).outcome, "SUCCEEDED");
  assert.equal(w.rows.get("500").price.value, 35.99);
  assert.equal(w.rows.get("500").quantity, 2);
  assert.equal(Object.hasOwn(w.writes[1].body, "quantity"), false);
  w.rows.get("500").price.value = 17;
  w.operator.edit(id, { price: money(4599) });
  assert.equal((await w.command(id, "UPDATE_PRICE")).outcome, "REJECTED");
  assert.equal(w.writes.length, 2);
  assert.equal(w.rows.get("500").price.value, 17);
});

test("stock zero keeps the advert, increase requires fresh reconciliation and opt-in", async (t) => {
  const w = setup(t);
  const id = await w.publish();
  await observe(w, id);
  w.operator.setOnHand(listing.sku, 0);
  assert.equal((await w.command(id, "UPDATE_STOCK")).outcome, "SUCCEEDED");
  assert.equal(w.rows.get("500").quantity, 0);
  assert.equal(w.rows.get("500").status, "active");
  await observe(w, id);
  w.operator.setOnHand(listing.sku, 7);
  assert.equal((await w.command(id, "UPDATE_STOCK")).outcome, "REJECTED");
  assert.equal(w.rows.get("500").quantity, 0);
  w.flags.increase = true;
  await observe(w, id);
  assert.equal((await w.command(id, "UPDATE_STOCK")).outcome, "SUCCEEDED");
  assert.equal(w.rows.get("500").quantity, 7);
});

test("changed stock after observation never gets overwritten", async (t) => {
  const w = setup(t);
  const id = await w.publish();
  await observe(w, id);
  w.rows.get("500").quantity = 4;
  w.operator.setOnHand(listing.sku, 3);
  assert.equal((await w.command(id, "UPDATE_STOCK")).outcome, "REJECTED");
  assert.equal(w.rows.get("500").quantity, 4);
  assert.equal(w.writes.length, 1);
});
test("rejects manual content edits, foreign external ids, and a switched seller", async (t) => {
  const w = setup(t);
  const id = await w.publish();
  w.rows.get("500").title = "Edited by seller";
  w.operator.edit(id, { price: money(4599) });
  assert.equal((await w.command(id, "UPDATE_PRICE")).outcome, "REJECTED");
  w.rows.get("500").external_id = "foreign";
  await assert.rejects(w.worker.marketplace.offer("500"), /Foreign/);
  w.flags.seller = 43;
  await assert.rejects(w.worker.cycle(since), /seller mismatch/);
  assert.equal(w.writes.length, 1);
});
test("a workspace or integration cannot adopt another pilot's journal", (t) => {
  const w = setup(t);
  for (const key of ["workspaceId", "accountId", "integrationId", "apiUrl"]) {
    assert.throws(
      () =>
        createPilot({
          ...w,
          profile,
          available: async () => 0,
          policy: {},
          approveIncrease: () => false,
          config: { ...w.config, [key]: "other" },
        }),
      /Foreign OLX journal/,
    );
  }
});

test("real client refuses writes, malformed IDs and non-OLX destinations", async () => {
  const calls = [];
  const options = {
    token: "fixture",
    sellerId: "42",
    transport: async (url) => {
      calls.push(url);
      return Response.json({ id: 42 });
    },
  };
  const client = createOlxReader(options);
  await assert.rejects(client.request("POST", "adverts", {}), /write disabled/);
  await assert.rejects(
    client.request("GET", "https://evil.invalid"),
    /Unexpected/,
  );
  assert.deepEqual(
    calls,
    Array(2).fill("https://www.olx.pl/api/partner/users/me"),
  );
  assert.throws(
    () => createPilotPartner({ ...options, transport: fetch }),
    /offline/,
  );
});
test("publishing never defaults empty stock to one and validates images and categories", () => {
  const content = {
    ...listing,
    media: ["https://assets.example.org/case.png"],
  };
  for (const n of [0, -1, 1001, 1.2, null])
    assert.throws(() => createBody(content, profile, "id", n));
  const body = createBody(content, profile, "id", 1000);
  assert.deepEqual(body.images, [
    { url: "https://assets.example.org/case.png" },
  ]);
  assert.equal(body.quantity, 1000);
  for (const patch of [
    { values: [] },
    { media: ["http://example.org"] },
    { categoryId: "404" },
    { price: { amountMinor: 1, currency: "EUR" } },
  ])
    assert.throws(() => createBody({ ...content, ...patch }, profile, "id", 1));
  const plain = createBody(
    content,
    { ...profile, deliveryPackages: null },
    "id",
    5,
  );
  assert.equal("quantity" in plain, false);
});

test("OLX order imported and attributed once after duplicate signal, private data excluded", async (t) => {
  const w = setup(t);
  await w.publish();
  w.buy();
  assert.equal((await w.worker.orders(since)).processed, 1);
  const first = await w.worker.connector.importSale(orderId);
  assert.deepEqual(first.offers, ["MATCHED"]);
  assert.equal(first.status, "IMPORTED");
  assert.deepEqual(await w.worker.connector.importSale(orderId), first);
  assert.equal(w.operator.onHand(listing.sku), 3);
  assert.equal(
    JSON.stringify(w.journal.entries()).includes("PRIVATE FIXTURE"),
    false,
  );
  const order = await readOrder(w.partner, orderId);
  assert.equal("buyer_invoice" in order, false);
  const doc = await w.worker.marketplace.documentForSale(order);
  assert.deepEqual(doc.totals, {
    subtotal: 5998,
    discount: 0,
    shipping: 0,
    tax: 1122,
    total: 5998,
  });
  assert.deepEqual(doc.source, { marketplace: "olx", account: "42" });
});
test("blocked payouts, unknown and cancelled states pause writes and do not assume refund or stock", async (t) => {
  for (const status of ["PAYOUT_BLOCKED", "CANCELLED", "UNRECOGNIZED"]) {
    const w = setup(t);
    await w.publish();
    w.buy();
    w.sales.get(orderId).status = status;
    const report = await w.worker.cycle(since);
    assert.equal(report.paused, true);
    assert.equal(report.sales.review, 1);
    assert.equal(w.operator.onHand(listing.sku), 5);
    assert.equal(w.writes.length, 1);
  }
});
test("order requiring review does not block later orders, retry cannot double import", async (t) => {
  const w = setup(t);
  await w.publish();
  w.buy();
  const order = w.sales.get(orderId);
  const later = {
    ...structuredClone(order),
    id: "501c2baf-af64-4dfb-b1b4-24d16e410066",
  };
  w.sales.set(later.id, later);
  order.cost.total += 100;
  assert.deepEqual(await w.worker.orders(since), {
    pages: 1,
    processed: 2,
    hasMore: false,
    review: 1,
  });
  assert.equal(w.journal.get("order:" + later.id).stage, "IMPORTED");
  assert.equal(w.operator.onHand(listing.sku), 3);
  order.cost.total -= 100;
  order.items[0].ad_id = 777;
  assert.equal((await w.worker.retryOrder(orderId)).stage, "REVIEW");
  order.items[0].ad_id = 500;
  assert.equal((await w.worker.retryOrder(orderId)).stage, "IMPORTED");
  await assert.rejects(w.worker.retryOrder(orderId), /No order to retry/);
  assert.equal(w.operator.onHand(listing.sku), 1);
});
test("stale sales prohibit even a positive decrease", async (t) => {
  const w = setup(t);
  await w.publish();
  const previous = await w.worker.marketplace.offer("500");
  for (let i = 0; i < 62; i++) w.clock();
  await assert.rejects(
    w.worker.marketplace.apply("stale", {
      type: "QUANTITY",
      offerId: "500",
      quantity: 2,
      ifVersion: previous.version,
    }),
    /UNSUPPORTED/,
  );
  assert.equal(w.writes.length, 1);
});
test("multi-line orders require explicit VAT, unit price convention and exact totals", async (t) => {
  const w = setup(t);
  await w.publish();
  w.buy();
  const base = await readOrder(w.partner, orderId);
  const row = {
    ...base,
    total: 6498,
    items: [
      ...base.items,
      { ...base.items[0], advertId: "456", quantity: 1, price: 500 },
    ],
  };
  const policy = {
    importStatuses: ["ACCEPTED"],
    prices: "unit-grosz",
    vatBySku: new Map([
      ["500", 23],
      ["456", 8],
    ]),
  };
  const convert = (order, p) =>
    saleForOrder(order, w.partner, (id) => ({ id, sku: id }), p);
  assert.equal(convert(row, policy).lines.length, 2);
  for (const patch of [{ prices: "PLN" }, { vatBySku: new Map() }])
    assert.throws(() => convert(row, { ...policy, ...patch }), /Unverified/);
  for (const patch of [
    { blocked: true },
    { currency: "EUR" },
    { items: [base.items[0], base.items[0]] },
  ])
    assert.throws(() => convert({ ...row, ...patch }, policy), /Unverified/);
});
test("content update preserves stock and price; end verifies deactivation", async (t) => {
  const w = setup(t);
  const id = await w.publish();
  w.operator.edit(id, {
    title: "Etui do telefonu, niebieskie",
    price: undefined,
  });
  assert.equal((await w.command(id, "UPDATE_CONTENT")).outcome, "SUCCEEDED");
  const row = w.rows.get("500");
  assert.equal(row.title, "Etui do telefonu, niebieskie");
  assert.equal(row.price.value, 29.99);
  assert.equal(row.quantity, 5);
  assert.equal((await w.command(id, "END")).outcome, "SUCCEEDED");
  assert.deepEqual(w.writes.at(-1).body, {
    command: "deactivate",
    is_success: false,
  });
  assert.ok(w.operator.listing(id).bindings[0].validTo);
});
test("duplicate concurrent requests cannot publish twice", async (t) => {
  const w = setup(t);
  await w.worker.orders(since);
  w.operator.setOnHand(listing.sku, 2);
  const run = () =>
    w.worker.marketplace.apply("publish-once", {
      type: "CREATE",
      offer: { ...listing, media: [] },
    });
  const [one, two] = await Promise.all([run(), run()]);
  assert.deepEqual(one, two);
  assert.equal(w.writes.length, 1);
  await assert.rejects(
    w.worker.marketplace.apply("publish-once", {
      type: "CREATE",
      offer: { ...listing, title: "Other" },
    }),
    /Conflicting/,
  );
});
test("concurrent polling consumes one order exactly once", async (t) => {
  const w = setup(t);
  await w.publish();
  w.buy();
  const run = () => w.worker.orders(since);
  assert.deepEqual(
    (await Promise.all([run(), run()])).map((r) => r.processed),
    [1, 0],
  );
  assert.equal(w.operator.onHand(listing.sku), 3);
});
test("missing OLX quantity never becomes a made-up stock observation", async (t) => {
  const w = setup(t);
  const id = await w.publish();
  delete w.rows.get("500").quantity;
  await assert.rejects(observe(w, id), /not observable/);
  assert.equal(w.operator.listing(id).stock, null);
});
test("unknown write without a unique OLX match is never repeated", async (t) => {
  const w = setup(t);
  const send = w.partner.request;
  w.partner.request = async (method, path, body) => {
    if (path.startsWith("adverts?external_id=")) return { data: [] };
    return send(method, path, body);
  };
  w.flags.loseResponse = true;
  await assert.rejects(w.publish(), /UNKNOWN/);
  await w.worker.cycle(since);
  assert.equal(w.writes.length, 1);
  assert.equal(w.rows.size, 1);
});
