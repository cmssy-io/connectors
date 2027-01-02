// @ts-check
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createPilotPartner, OlxRateLimit } from "../src/olx.mjs";
import { createBody } from "../src/adverts.mjs";
import { discoveryOffer } from "../src/discovery-offer.mjs";
import {
  createFakeCmssy,
  openJournal,
} from "../../channel-connector/src/index.mjs";
import { hasPendingWrite } from "../src/handoff.mjs";
import { createPilot } from "../src/pilot.mjs";
import { fixture, listing, money, profile, since } from "../src/fixture.mjs";

async function existing(
  t,
  externalId = "merchant-reference",
  listingsOnly = false,
) {
  const w = fixture({ listingsOnly });
  t.after(w.close);
  await w.worker.cycle(since);
  w.operator.requestSchema("123");
  await w.worker.cycle(since);
  // Only the operator's side has a binding when catalog handoff completes.
  const row = {
    ...createBody({ ...listing, media: [] }, profile, externalId, 5),
    id: 701,
    status: "active",
  };
  if (externalId === null) delete row.external_id;
  w.rows.set("701", row);
  const listingId = w.operator.createListing(listing);
  const offer = discoveryOffer(row, since);
  w.operator.edit(listingId, {
    price: null,
    observedState: "ACTIVE",
    bindings: [
      {
        namespace: "adverts",
        externalOfferId: "701",
        validFrom: 0,
        validTo: null,
      },
    ],
  });
  const { workspaceId, integrationId, accountId } = w.config;
  const target = {
    workspaceId,
    integrationId,
    accountId,
    sellerId: "42",
    listingId,
    externalOfferId: "701",
    sku: listing.sku,
    fingerprint: offer.fingerprint,
    assignmentRevision: 1,
  };
  return { w, target };
}

test("a handed-off advert survives lost price acknowledgement, content, zero and end without republishing", async (t) => {
  const { w, target } = await existing(t);
  const id = target.listingId;
  const preview = await w.worker.previewExisting(target);
  assert.equal(w.worker.marketplace.binding("701"), undefined);
  assert.equal(await w.worker.attachExisting(target, preview.approval), true);
  assert.equal(await w.worker.attachExisting(target, preview.approval), false);
  assert.equal(w.worker.marketplace.binding("701").sku, "CASE-1");
  assert.deepEqual(w.writes, []);
  // The fake operator starts without a price observation. Confirm current price first.
  assert.equal((await w.command(id, "UPDATE_PRICE")).outcome, "SUCCEEDED");
  assert.equal(w.writes.length, 0);
  w.operator.edit(id, { price: money(3499) });
  w.flags.loseResponse = true;
  assert.equal((await w.command(id, "UPDATE_PRICE")).outcome, "SUCCEEDED");
  assert.equal(w.rows.get("701").price.value, 34.99);
  w.operator.edit(id, { title: "Nowe etui", price: null });
  assert.equal((await w.command(id, "UPDATE_CONTENT")).outcome, "SUCCEEDED");
  assert.equal(w.rows.get("701").title, "Nowe etui");
  await w.worker.connector.observeStock({
    listingId: id,
    externalOfferId: "701",
  });
  w.operator.setOnHand("CASE-1", 0);
  assert.equal((await w.command(id, "UPDATE_STOCK")).outcome, "SUCCEEDED");
  assert.equal(w.rows.get("701").quantity, 0);
  assert.equal(w.rows.get("701").status, "active");
  assert.equal((await w.command(id, "END")).outcome, "SUCCEEDED");
  assert.equal(w.rows.get("701").status, "removed_by_user");
  assert.deepEqual(
    w.writes.map((x) => [x.method, x.path]),
    [
      ["PUT", "adverts/701"],
      ["PUT", "adverts/701"],
      ["PUT", "adverts/701"],
      ["POST", "adverts/701/commands"],
    ],
  );
  assert.equal(w.rows.get("701").external_id, "merchant-reference");
  assert.ok(
    !readFileSync(join(w.dir, "journal.jsonl"), "utf8").includes(
      "merchant-reference",
    ),
  );
});

test("reject other scope, stale discovery and wrong seller before attaching", async (t) => {
  const { w, target } = await existing(t);
  for (const key of [
    "workspaceId",
    "accountId",
    "integrationId",
    "fingerprint",
    "sellerId",
    "assignmentRevision",
  ]) {
    const value =
      key === "sellerId"
        ? "43"
        : key === "assignmentRevision"
          ? 9
          : "0".repeat(target[key].length);
    await assert.rejects(
      w.worker.previewExisting({ ...target, [key]: value }),
      /OLX/,
    );
  }
  const { approval } = await w.worker.previewExisting(target);
  w.flags.seller = 43;
  await assert.rejects(
    w.worker.attachExisting(target, approval),
    /seller mismatch/,
  );
  assert.equal(w.worker.marketplace.binding("701"), undefined);
  assert.deepEqual(w.writes, []);
});

test("no external reference is required, a different listing cannot end the advert", async (t) => {
  const { w, target } = await existing(t, null);
  const { approval } = await w.worker.previewExisting(target);
  await w.worker.attachExisting(target, approval);
  const other = w.operator.createListing(listing);
  w.operator.edit(other, {
    price: null,
    bindings: w.operator.listing(target.listingId).bindings,
  });
  assert.equal((await w.command(other, "END")).outcome, "REJECTED");
  assert.deepEqual(w.writes, []);
  assert.equal((await w.command(target.listingId, "END")).outcome, "SUCCEEDED");
  assert.equal(w.writes.length, 1);
});

test("CMS-2950 attach re-verifies: a SKU swap or a description change after preview is refused", async (t) => {
  const { w, target } = await existing(t);
  const { approval } = await w.worker.previewExisting(target);
  const description = w.rows.get("701").description;
  await assert.rejects(
    w.worker.attachExisting({ ...target, sku: "CASE-2" }, approval),
    /OLX/,
    "Approval reused for another SKU must be refused",
  );
  w.rows.get("701").description = "Edited by seller after preview";
  await assert.rejects(
    w.worker.attachExisting(target, approval),
    /OLX/,
    "Description changed between preview and attach must be refused",
  );
  assert.ok(
    !w.worker.marketplace.binding("701"),
    "Refused attach must not store binding 701",
  );
  assert.equal(w.writes.length, 0, "Refused attach must not write to OLX");
  w.rows.get("701").description = description;
  assert.equal(
    await w.worker.attachExisting(target, approval),
    true,
    "Unchanged advert must attach on first call",
  );
  assert.ok(w.worker.marketplace.binding("701"));
  assert.equal(w.writes.length, 0, "Attach is read-only on OLX");
});

test("CMS-2950 reads after attach are refused once the assignment revision changes", async (t) => {
  const { w, target } = await existing(t);
  const { approval } = await w.worker.previewExisting(target);
  assert.equal(await w.worker.attachExisting(target, approval), true);
  const original = w.cmssy.listings.effectiveCapabilities;
  w.cmssy.listings.effectiveCapabilities = async (...args) => ({
    ...(await original.apply(w.cmssy.listings, args)),
    assignmentRevision: 3,
  });
  await assert.rejects(
    w.worker.marketplace.offer("701"),
    /OLX/,
    "Offer read under a changed assignment must be refused",
  );
  assert.ok(
    w.worker.marketplace.binding("701"),
    "Refused read must leave binding 701 untouched",
  );
  assert.equal(w.writes.length, 0, "Refused read must not write to OLX");
});

test("revoked claim at final dispatch prevents termination", async (t) => {
  const { w, target } = await existing(t);
  const { approval } = await w.worker.previewExisting(target);
  await w.worker.attachExisting(target, approval);
  const original = w.cmssy.listings.command;
  let checks = 0;
  w.cmssy.listings.command = async (input) => {
    const command = await original(input);
    return ++checks === 1 ? command : { ...command, status: "REJECTED" };
  };
  assert.equal((await w.command(target.listingId, "END")).outcome, "REJECTED");
  assert.equal(checks, 2);
  assert.deepEqual(w.writes, []);
});

test("an offers-only installation skips sales and does not certify stock reconciliation", async (t) => {
  const { w, target } = await existing(t, null, true);
  const { approval } = await w.worker.previewExisting(target);
  await w.worker.attachExisting(target, approval);
  await assert.rejects(
    w.worker.connector.observeStock({
      listingId: "9".repeat(24),
      externalOfferId: "701",
    }),
    /OLX listing mismatch/,
  );
  await assert.rejects(w.worker.orders(since), /sales not enabled/);
  await assert.rejects(
    w.worker.connector.importSale("bad00401-4311-4f20-ae00-001112223334"),
    /sales not enabled/,
  );
  const observed = await w.worker.connector.observeStock(target);
  assert.equal(observed.reconciled, false);
  assert.equal(
    w.operator.listing(target.listingId).stock.reconciledThrough,
    null,
  );
  assert.equal((await w.command(target.listingId, "END")).outcome, "SUCCEEDED");
  assert.deepEqual(
    w.cmssy.calls.filter((x) => x.startsWith("sales.")),
    [],
  );
});

test("a separately assigned seller can process an accepted sale and continue to END", async (t) => {
  const { w, target } = await existing(t);
  const { approval } = await w.worker.previewExisting(target);
  await w.worker.attachExisting(target, approval);
  const at = w.clock().toISOString();
  const id = "bad00401-4311-4f20-ae00-001112223334";
  w.operator.setOnHand("CASE-1", 5);
  w.sales.set(id, {
    id,
    status: "ACCEPTED",
    created_at: at,
    updated_at: at,
    cost: { total: 2999, currency: "PLN" },
    items: [
      {
        ad_id: 701,
        title: "Etui",
        price: { value: 2999, currency: "PLN" },
        quantity: 1,
      },
    ],
  });
  const run = await w.worker.cycle(since);
  assert.equal(run.paused, false);
  assert.equal(w.journal.get("order:" + id).stage, "IMPORTED");
  assert.equal((await w.command(target.listingId, "END")).outcome, "SUCCEEDED");
  assert.equal(w.cmssy.calls.filter((x) => x === "sales.import").length, 1);
});

test("discard observations crossing assignments and require fresh approval on return", async (t) => {
  const { w, target } = await existing(t);
  const { approval } = await w.worker.previewExisting(target);
  await w.worker.attachExisting(target, approval);
  const original = w.cmssy.listings.effectiveCapabilities;
  let calls = 0;
  w.cmssy.listings.effectiveCapabilities = async (input) => ({
    ...(await original(input)),
    assignmentRevision: ++calls < 3 ? 1 : 3,
  });
  await assert.rejects(
    w.worker.connector.observeStock(target),
    /assignment changed/,
  );
  assert.equal(w.operator.listing(target.listingId).stock, null);
  const next = { ...target, assignmentRevision: 3 };
  const fresh = await w.worker.previewExisting(next);
  await assert.rejects(w.worker.attachExisting(next, approval), /OLX handoff/);
  assert.equal(await w.worker.attachExisting(next, fresh.approval), true);
  assert.equal((await w.worker.marketplace.offer("701")).sku, "CASE-1");
});

test("reopen the stored link, refuse seller edits during claim recheck", async (t) => {
  const { w, target } = await existing(t);
  const { approval } = await w.worker.previewExisting(target);
  await w.worker.attachExisting(target, approval);
  const reopened = openJournal({
    dir: w.dir,
    scope: "fixture",
    readOnly: true,
  });
  assert.equal(reopened.get("advert:701").approval, approval);
  assert.equal(reopened.get("advert:701").listingId, target.listingId);
  reopened.close();
  const original = w.cmssy.listings.command;
  let calls = 0;
  w.cmssy.listings.command = async (input) => {
    if (++calls === 2) w.rows.get("701").external_id = "changed";
    return original(input);
  };
  w.operator.edit(target.listingId, { title: "Zmiana", price: null });
  const result = await w.command(target.listingId, "UPDATE_CONTENT");
  assert.equal(result.outcome, "REJECTED");
  assert.equal(w.rows.get("701").external_id, "changed");
  assert.deepEqual(w.writes, []);
});

test("require explicit workspace and integration in both installation and handoff", async (t) => {
  const { w, target } = await existing(t);
  const empty = openJournal({
    dir: join(w.dir, "empty"),
    scope: "missing",
    readOnly: false,
  });
  t.after(() => empty.close());
  const missing = { workspaceId: undefined, integrationId: undefined };
  const broken = createPilot({
    ...w,
    profile,
    journal: empty,
    config: { ...w.config, ...missing },
    policy: {},
    available: () => 0,
    approveIncrease: () => false,
  });
  await assert.rejects(
    broken.previewExisting({ ...target, ...missing }),
    /OLX handoff/,
  );
});

test("do not adopt over a pending write after restart", async (t) => {
  const { w, target } = await existing(t);
  const { approval } = await w.worker.previewExisting(target);
  await w.worker.attachExisting(target, approval);
  const link = w.worker.marketplace.binding("701");
  w.journal.put("write:interrupted", { link });
  const journal = openJournal({ dir: w.dir, scope: "fixture", readOnly: true });
  t.after(() => journal.close());
  const original = w.cmssy.listings.effectiveCapabilities;
  w.cmssy.listings.effectiveCapabilities = async (input) => ({
    ...(await original(input)),
    assignmentRevision: 3,
  });
  const changed = { ...target, assignmentRevision: 3 };
  const next = await w.worker.previewExisting(changed);
  const reopened = createPilot({
    ...w,
    profile,
    policy: {},
    available: () => 0,
    approveIncrease: () => false,
    journal: {
      ...journal,
      put: (key, entry) => {
        if (key !== "owner")
          assert.fail("Unexpected write on unresolved handoff");
      },
    },
  });
  await assert.rejects(
    reopened.attachExisting(changed, next.approval),
    /OLX handoff/,
  );
  assert.equal(journal.get("advert:701").assignmentRevision, 1);
});

test("a retired advert from an earlier assignment cannot stall the feed", async (t) => {
  const { w, target } = await existing(t);
  const { approval } = await w.worker.previewExisting(target);
  await w.worker.attachExisting(target, approval);
  assert.equal((await w.command(target.listingId, "END")).outcome, "SUCCEEDED");
  const next = createFakeCmssy({
    ...w.config,
    clock: w.clock,
    faults: undefined,
    assignmentRevision: 3,
  });
  Object.assign(w.cmssy.listings, next.listings);
  const read = w.partner.request;
  w.partner.request = async (...args) => {
    assert.notEqual(args[1], "adverts/701");
    return read(...args);
  };
  assert.equal((await w.worker.cycle(since)).paused, false);
  assert.equal(w.journal.get("feed:adverts").cursor, "2");
  assert.equal((await w.worker.cycle(since)).changes.processed, 0);
  assert.equal(w.writes.length, 1);
});

test("operator rejection clears a lost intent across restart without resending", async (t) => {
  const { w, target } = await existing(t);
  const { approval } = await w.worker.previewExisting(target);
  await w.worker.attachExisting(target, approval);
  const read = w.partner.request;
  w.partner.request = async (method, path, body, beforeSend) => {
    if (method === "GET") return read(method, path, body, beforeSend);
    await beforeSend();
    throw new Error("Dropped after intent");
  };
  const id = target.listingId;
  const { commandId } = await w.command(id, "END");
  const remote = w.operator.command(commandId);
  assert.equal(remote.status, "UNKNOWN");
  assert.equal(await w.worker.connector.refreshDecision(commandId), "UNKNOWN");
  w.cmssy.listings.command = async () => ({
    ...remote,
    status: "REJECTED",
    listingId: "9".repeat(24),
  });
  await assert.rejects(
    w.worker.connector.refreshDecision(commandId),
    /different command/,
  );
  assert.equal(hasPendingWrite(w.journal, "701"), true);
  w.cmssy.listings.command = async () => ({ ...remote, status: "REJECTED" });
  assert.equal(await w.worker.connector.refreshDecision(commandId), "REJECTED");
  const original = w.cmssy.listings.effectiveCapabilities;
  w.cmssy.listings.effectiveCapabilities = async (input) => ({
    ...(await original(input)),
    assignmentRevision: 3,
  });
  const next = { ...target, assignmentRevision: 3 };
  const preview = await w.worker.previewExisting(next);
  const reopened = openJournal({
    dir: w.dir,
    scope: "fixture",
    readOnly: true,
  });
  t.after(() => reopened.close());

  assert.equal(await w.worker.attachExisting(next, preview.approval), true);
  assert.equal(hasPendingWrite(reopened, "701"), false);
  assert.equal(w.rows.get("701").status, "active");
  assert.deepEqual(w.writes, []);
});

test("listings-only worker omits publish, refuses positive quantities and allows zero", async (t) => {
  const { w, target } = await existing(t, null, true);
  const caps = await w.cmssy.listings.effectiveCapabilities({
    accountId: w.config.accountId,
  });
  assert.deepEqual(caps.operations.map((x) => x.operation).sort(), [
    "END",
    "IMPORT",
    "UPDATE_CONTENT",
    "UPDATE_PRICE",
    "UPDATE_STOCK",
  ]);
  const { approval } = await w.worker.previewExisting(target);
  await w.worker.attachExisting(target, approval);
  await w.worker.connector.observeStock(target);
  w.operator.setOnHand("CASE-1", 3);
  assert.equal(
    (await w.command(target.listingId, "UPDATE_STOCK")).outcome,
    "REJECTED",
  );
  assert.deepEqual(w.writes, []);
  w.operator.setOnHand("CASE-1", 0);
  assert.equal(
    (await w.command(target.listingId, "UPDATE_STOCK")).outcome,
    "SUCCEEDED",
  );
  assert.equal(w.rows.get("701").quantity, 0);
});

test("late order for retired assignment advances cursor into review without importing", async (t) => {
  const { w, target } = await existing(t);
  const { approval } = await w.worker.previewExisting(target);
  await w.worker.attachExisting(target, approval);
  w.operator.setOnHand("CASE-1", 5);
  const at = w.clock().toISOString();
  assert.equal((await w.command(target.listingId, "END")).outcome, "SUCCEEDED");
  const next = createFakeCmssy({
    ...w.config,
    clock: w.clock,
    faults: undefined,
    assignmentRevision: 3,
  });
  Object.assign(w.cmssy.listings, next.listings);
  const id = "bad00401-4311-4f20-ae00-001112223334";
  w.sales.set(id, {
    id,
    status: "ACCEPTED",
    created_at: at,
    updated_at: at,
    cost: { total: 2999, currency: "PLN" },
    items: [
      {
        ad_id: 701,
        title: "Etui",
        price: { value: 2999, currency: "PLN" },
        quantity: 1,
      },
    ],
  });
  const run = await w.worker.cycle(since);
  assert.equal(run.paused, true);
  assert.equal(run.sales.review, 1);
  assert.equal(w.journal.get("order:" + id).stage, "REVIEW");
  assert.equal(w.journal.get("feed:orders").cursor, "1");
  assert.equal((await w.worker.cycle(since)).sales.processed, 0);
  assert.equal(w.cmssy.calls.includes("sales.import"), false);
  const consent = {
    snapshot: w.journal.get("order:" + id).snapshot,
    updatedAt: at,
    approvals: { 701: approval },
  };
  const old = await w.worker.retryOrder(id, { ...consent, updatedAt: since });
  assert.equal(old.stage, "REVIEW");
  assert.equal(
    (await w.worker.retryOrder(id, { ...consent, approvals: { 701: "wrong" } }))
      .stage,
    "REVIEW",
  );
  assert.equal(w.cmssy.calls.includes("sales.import"), false);
  const sale = w.sales.get(id);
  sale.items[0].quantity = 2;
  sale.cost.total = 5998;
  const changed = await w.worker.retryOrder(id, consent);
  assert.equal(changed.stage, "REVIEW");
  assert.notEqual(changed.snapshot, consent.snapshot);
  assert.equal(w.cmssy.calls.includes("sales.import"), false);
  sale.items[0].quantity = 1;
  sale.cost.total = 2999;
  assert.equal((await w.worker.retryOrder(id)).stage, "REVIEW");
  assert.equal((await w.worker.retryOrder(id, consent)).stage, "IMPORTED");
  assert.equal((await w.worker.cycle(since)).paused, false);
  assert.equal(w.cmssy.calls.filter((x) => x === "sales.import").length, 1);
  assert.equal(w.operator.onHand("CASE-1"), 4);
  assert.equal(w.writes.length, 1);
});

test("rebuild confirmed content after restart only when the advert matches the lost PUT", async (t) => {
  const { w, target } = await existing(t);
  const { approval } = await w.worker.previewExisting(target);
  await w.worker.attachExisting(target, approval);
  const beforeEdit = structuredClone(w.rows.get("701"));
  const original = w.partner.request;
  w.partner.request = async (method, path, ...args) => {
    const response = await original(method, path, ...args);
    if (method === "GET" && path === "adverts/701" && w.writes.length) {
      response.data.title = "Stale title during readback";
    }
    return response;
  };
  w.operator.edit(target.listingId, { title: "Nowe etui", price: null });
  const { commandId } = await w.command(target.listingId, "UPDATE_CONTENT");
  const remote = w.operator.command(commandId);
  assert.equal(remote.status, "UNKNOWN");
  assert.equal(w.rows.get("701").title, "Nowe etui");
  w.cmssy.listings.command = async () => ({ ...remote, status: "SUCCEEDED" });
  assert.equal(
    await w.worker.connector.refreshDecision(commandId),
    "SUCCEEDED",
  );
  const dir = join(w.dir, "restart");
  const journal = openJournal({ dir, scope: "fixture" });
  t.after(() => journal.close());
  for (const [key, value] of w.journal.entries()) journal.put(key, value);
  const restarted = createPilot({
    ...w,
    profile,
    journal,
    policy: {},
    available: () => 0,
    approveIncrease: () => false,
  });
  // The confirmed intent survives restart, but the cached link still has the old content.
  const staleRead = w.partner.request;
  const updated = w.rows.get("701");
  w.rows.set("701", beforeEdit);
  w.partner.request = original;
  const scan = await restarted.previewExistingBatch([target]);
  assert.deepEqual((await scan.nextPage()).counts, { REVIEW: 1 });
  await assert.rejects(
    restarted.attachExisting(target, approval),
    /handoff changed/,
  );
  const parcel = { externalOfferId: "701", approval };
  await assert.rejects(
    restarted.previewDelivery({
      assignmentRevision: 1,
      priceUnit: "grosz",
      packageIds: ["small"],
      parcels: [parcel],
    }),
    /delivery preview/,
  );
  w.rows.set("701", updated);
  w.partner.request = staleRead;
  const end = () =>
    restarted.marketplace.apply(
      "test-end",
      { type: "STATE", state: "ENDED", offerId: "701" },
      {
        listingId: target.listingId,
        assignmentRevision: 1,
        claimActive: async () => true,
      },
    );
  await assert.rejects(end());
  assert.equal(w.writes.length, 1);
  w.partner.request = original;
  // A later sale can reduce quantity independently of editorial content.
  w.rows.get("701").quantity = 4;
  assert.equal((await end()).externalOfferId, "701");
  assert.equal(w.rows.get("701").quantity, 4);
  const oldKey =
    "write:" +
    [w.config.workspaceId, w.config.accountId, "command", commandId].join("/");
  const disk = openJournal({ dir, scope: "fixture", readOnly: true });
  t.after(() => disk.close());
  assert.equal(disk.get(oldKey).result?.externalOfferId, "701");
  assert.deepEqual(
    w.writes.map((x) => x.method),
    ["PUT", "POST"],
  );
});

test("after offline reassignment park an applied command instead of polling the old advert", async (t) => {
  const { w, target } = await existing(t);
  const { approval } = await w.worker.previewExisting(target);
  await w.worker.attachExisting(target, approval);
  const { commandId } = await w.command(target.listingId, "END");
  const key = [
    w.config.workspaceId,
    w.config.accountId,
    "command",
    commandId,
  ].join("/");
  const { command } = w.journal.get(key);
  w.journal.put(key, {
    command,
    state: "APPLIED",
    result: { namespace: "adverts", externalOfferId: "701" },
  });
  const next = createFakeCmssy({
    ...w.config,
    clock: w.clock,
    faults: undefined,
    assignmentRevision: 3,
  });
  Object.assign(w.cmssy.listings, next.listings);
  const read = w.partner.request;
  w.partner.request = async (method, path, ...args) => {
    assert.notEqual(path, "adverts/701");
    return read(method, path, ...args);
  };
  const run = await w.worker.cycle(since);
  assert.deepEqual(run.commands.needsOperator, [commandId]);
  assert.equal(w.journal.get(key).reason, "ASSIGNMENT_CHANGED");
  assert.equal(run.commands.announced, true);
  assert.equal((await w.worker.cycle(since)).commands.commands.length, 0);
  assert.equal(w.writes.length, 1);
});

test("recheck the claim after the last provider read", async (t) => {
  const { w, target } = await existing(t);
  const { approval } = await w.worker.previewExisting(target);
  await w.worker.attachExisting(target, approval);
  let reads = 0;
  const read = w.partner.request;
  w.partner.request = async (method, path, ...args) => {
    if (method === "GET" && path === "adverts/701") reads++;
    return read(method, path, ...args);
  };
  const lookup = w.cmssy.listings.command;
  w.cmssy.listings.command = async (input) => {
    const current = await lookup(input);
    return reads >= 3 ? { ...current, status: "REJECTED" } : current;
  };
  assert.equal((await w.command(target.listingId, "END")).outcome, "REJECTED");
  assert.equal(reads, 3);
  assert.deepEqual(w.writes, []);
});

test("batch preview approval equals the individual one and never attaches", async (t) => {
  const { w, target } = await existing(t);
  const single = await w.worker.previewExisting(target);
  const progress = await w.worker.previewExistingBatch([target]);
  const page = await progress.nextPage();
  assert.equal(page.done, true);
  assert.equal(page.checked, 1);
  assert.equal(page.total, 1);
  assert.deepEqual(page.items, [
    {
      externalOfferId: "701",
      listingId: target.listingId,
      sku: target.sku,
      code: "READY",
      approval: single.approval,
    },
  ]);
  assert.equal(
    w.worker.marketplace.binding("701"),
    undefined,
    "Preview must not attach",
  );
  assert.equal(w.journal.get("advert:701"), undefined);
  assert.deepEqual(w.writes, []);
  assert.equal(
    await w.worker.attachExisting(target, page.items[0].approval),
    true,
    "Explicit attach is still required and works",
  );
  assert.ok(w.worker.marketplace.binding("701"));
  assert.deepEqual(w.writes, []);
});

test("advert edited after the batch scan fails attach with the scanned approval", async (t) => {
  const { w, target } = await existing(t);
  const progress = await w.worker.previewExistingBatch([target]);
  const { items } = await progress.nextPage();
  assert.equal(items[0].code, "READY");
  w.rows.get("701").description = "Edited by seller after scan";
  await assert.rejects(
    w.worker.attachExisting(target, items[0].approval),
    /OLX/,
    "Stale scan approval must be refused",
  );
  assert.equal(w.worker.marketplace.binding("701"), undefined);
  assert.equal(w.journal.get("advert:701"), undefined);
  assert.deepEqual(w.writes, []);
});

test("batch rejects one listingId mapped to two external ids before any IO", async (t) => {
  const { w, target } = await existing(t);
  let calls = 0;
  const read = w.cmssy.listings.effectiveCapabilities;
  w.cmssy.listings.effectiveCapabilities = (...args) => {
    calls++;
    return read(...args);
  };
  const twin = { ...target, externalOfferId: "702" };
  await assert.rejects(async () => {
    const progress = await w.worker.previewExistingBatch([target, twin]);
    await progress.nextPage();
  }, /OLX/);
  assert.equal(calls, 0, "Duplicate listingId must fail before any request");
  assert.equal(w.worker.marketplace.binding("701"), undefined);
  assert.equal(w.worker.marketplace.binding("702"), undefined);
  assert.deepEqual(w.writes, []);
});

function nextTarget(target, id) {
  return {
    ...target,
    listingId: id.toString(16).padStart(24, "0"),
    externalOfferId: String(id),
  };
}

test("batch rejects mixed assignments, foreign targets and repeated adverts before reading", async (t) => {
  const { w, target } = await existing(t);
  let calls = 0;
  const read = w.cmssy.listings.effectiveCapabilities;
  w.cmssy.listings.effectiveCapabilities = (input) => {
    calls++;
    return read(input);
  };
  const other = nextTarget(target, 702);
  for (const change of [
    { workspaceId: "f".repeat(24) },
    { integrationId: "f".repeat(24) },
    { accountId: "f".repeat(24) },
    { sellerId: "43" },
    { externalOfferId: "701" },
    { assignmentRevision: 2 },
    { sku: " SKU" },
    { fingerprint: null },
  ]) {
    await assert.rejects(
      w.worker.previewExistingBatch([target, { ...other, ...change }]),
      /handoff changed/,
    );
  }
  await assert.rejects(w.worker.previewExistingBatch([]), /handoff changed/);
  assert.equal(calls, 0);
});

test("batch reports only matching approvals in input order and checks bindings at completion", async (t) => {
  const { w, target } = await existing(t);
  const stale = nextTarget(target, 702);
  const conflict = nextTarget(target, 703);
  const missing = nextTarget(target, 704);
  const row = w.rows.get("701");
  w.rows.set("702", { ...row, id: 702 });
  const third = { ...row, id: 703 };
  w.rows.set("703", third);
  conflict.fingerprint = discoveryOffer(third, since).fingerprint;
  const session = await w.worker.previewExistingBatch([
    missing,
    stale,
    target,
    conflict,
  ]);
  target.sku = "CHANGED";
  const first = session.nextPage();
  assert.equal(first, session.nextPage());
  assert.deepEqual(await first, { done: false, checked: 3, total: 4 });
  const original = { ...target, sku: listing.sku };
  const { approval } = await w.worker.previewExisting(original);
  await w.worker.attachExisting(original, approval);
  const other = { ...conflict, sku: "OTHER" };
  await w.worker.attachExisting(
    other,
    (await w.worker.previewExisting(other)).approval,
  );
  const result = await session.nextPage();
  assert.deepEqual(result.counts, {
    NOT_FOUND: 1,
    REVIEW: 2,
    ALREADY_ATTACHED: 1,
  });
  assert.deepEqual(result.items, [
    {
      externalOfferId: "704",
      listingId: missing.listingId,
      sku: missing.sku,
      code: "NOT_FOUND",
    },
    {
      externalOfferId: "702",
      listingId: stale.listingId,
      sku: stale.sku,
      code: "REVIEW",
    },
    {
      externalOfferId: "701",
      listingId: original.listingId,
      sku: original.sku,
      code: "ALREADY_ATTACHED",
      approval,
    },
    {
      externalOfferId: "703",
      listingId: conflict.listingId,
      sku: conflict.sku,
      code: "REVIEW",
    },
  ]);
  await assert.rejects(session.nextPage(), /handoff changed/);
  assert.deepEqual(w.writes, []);
});

test("batch withholds approvals on seller change between pages", async (t) => {
  const { w, target } = await existing(t);
  const scan = await w.worker.previewExistingBatch([
    target,
    nextTarget(target, 702),
  ]);
  assert.deepEqual(await scan.nextPage(), {
    done: false,
    checked: 1,
    total: 2,
  });
  w.flags.seller = 43;
  await assert.rejects(scan.nextPage(), /seller mismatch/);
  w.flags.seller = 42;
  assert.equal(w.journal.get("advert:701"), undefined);
  assert.deepEqual(w.writes, []);
});

test("batch withholds approval for an unresolved write even on a previously attached row", async (t) => {
  const { w, target } = await existing(t);
  const { approval } = await w.worker.previewExisting(target);
  await w.worker.attachExisting(target, approval);
  const { pendingAdverts } = await import("../src/handoff.mjs");
  w.journal.put("write:unknown", { link: w.journal.get("advert:701") });
  pendingAdverts(w.journal).set("701", "unknown");
  const session = await w.worker.previewExistingBatch([target]);
  const result = await session.nextPage();
  assert.deepEqual(result.items, [
    {
      externalOfferId: "701",
      sku: target.sku,
      listingId: target.listingId,
      code: "REVIEW",
    },
  ]);
});

test("batch captures targets on invocation and reads only list pages across a throttle", async (t) => {
  const { w, target } = await existing(t);

  const row = w.rows.get("701");
  const rows = Array.from({ length: 51 }, (_, index) => ({
    ...row,
    id: 701 + index,
  }));
  const last = nextTarget(target, 751);
  last.fingerprint = discoveryOffer(rows[50], since).fingerprint;
  const calls = [];
  let throttled = false;
  w.partner.request = createPilotPartner({
    token: "fixture",
    sellerId: "42",
    transport: async (url, init) => {
      const u = new URL(url);
      const path = u.pathname.split("/partner/")[1] + u.search;
      calls.push([init.method, path]);
      if (path === "users/me") return Response.json({ id: 42 });
      if (!throttled && u.searchParams.get("offset") === "50") {
        throttled = true;
        return new Response(null, {
          status: 429,
          headers: { "retry-after": "31" },
        });
      }
      const offset = Number(u.searchParams.get("offset"));
      return Response.json({ data: rows.slice(offset, offset + 50) });
    },
  }).request;
  const submitted = w.worker.previewExistingBatch([last, target]);
  last.sku = "EDITED";
  const progress = await submitted;
  assert.deepEqual(await progress.nextPage(), {
    done: false,
    checked: 1,
    total: 2,
  });
  await assert.rejects(
    progress.nextPage(),
    (e) => e instanceof OlxRateLimit && e.retryAfter === "31",
  );
  const final = await progress.nextPage();
  assert.deepEqual(final.counts, { READY: 2 });
  assert.deepEqual(
    final.items.map(({ externalOfferId, sku }) => [externalOfferId, sku]),
    [
      ["751", target.sku],
      ["701", target.sku],
    ],
  );
  assert.deepEqual(
    calls,
    [0, 50, 50].flatMap((offset) => [
      ["GET", "users/me"],
      ["GET", "adverts?offset=" + offset + "&limit=50"],
    ]),
  );
});

test("batch and single reads stop at every reassignment check", async (t) => {
  const { w, target } = await existing(t);
  const { approval } = await w.worker.previewExisting(target);

  const calls = [];
  const read = w.cmssy.listings.effectiveCapabilities;
  w.partner.request = createPilotPartner({
    token: "fixture",
    sellerId: "42",
    transport: async (url) => {
      const path = new URL(url).pathname.split("/partner/")[1];
      calls.push(path);
      if (path === "users/me") return Response.json({ id: 42 });
      const row = w.rows.get("701");
      return Response.json({ data: path === "adverts" ? [row] : row });
    },
  }).request;
  const scan = await w.worker.previewExistingBatch([target]);
  for (const { path, run } of [
    { path: "adverts", run: () => scan.nextPage() },
    { path: "adverts/701", run: () => w.worker.previewExisting(target) },
    {
      path: "adverts/701",
      run: () => w.worker.attachExisting(target, approval),
    },
  ]) {
    for (const fence of [1, 2, 3]) {
      calls.length = 0;
      let checks = 0;
      w.cmssy.listings.effectiveCapabilities = async (input) => ({
        ...(await read(input)),
        assignmentRevision: ++checks === fence ? 2 : 1,
      });
      await assert.rejects(run(), /handoff changed/);
      assert.deepEqual(calls, ["users/me", path].slice(0, fence - 1));
      assert.equal(w.journal.get("advert:701"), undefined);
    }
  }
});

test("batch treats a seller revert after a confirmed content change as a conflict", async (t) => {
  const { w, target } = await existing(t);
  const { approval } = await w.worker.previewExisting(target);
  await w.worker.attachExisting(target, approval);
  const original = structuredClone(w.rows.get("701"));
  w.operator.edit(target.listingId, {
    title: "Updated by operator",
    price: null,
  });
  assert.equal(
    (await w.command(target.listingId, "UPDATE_CONTENT")).outcome,
    "SUCCEEDED",
  );
  assert.equal(w.rows.get("701").title, "Updated by operator");
  w.rows.set("701", original);
  const result = await (
    await w.worker.previewExistingBatch([target])
  ).nextPage();
  assert.deepEqual(result.counts, { REVIEW: 1 });
  await assert.rejects(
    w.worker.attachExisting(target, approval),
    /handoff changed/,
  );
});

test("individual preview and attach capture mapping before queued work", async (t) => {
  const { w, target } = await existing(t);
  const buffer = { ...target };
  const preview = w.worker.previewExisting(buffer);
  buffer.sku = "CHANGED";
  const { sku, approval } = await preview;
  assert.equal(sku, target.sku);
  buffer.sku = target.sku;
  const attached = w.worker.attachExisting(buffer, approval);
  buffer.sku = "CHANGED";
  assert.equal(await attached, true);
  assert.equal(w.worker.marketplace.binding("701").sku, target.sku);
});
