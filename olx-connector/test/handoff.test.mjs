// @ts-check
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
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
