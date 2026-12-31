import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { randomUUID } from "node:crypto";
import { createFakeCmssy as createRuntimeModel } from "../../runtime/fake-cmssy.mjs";
import { createRuntimeWorker } from "../../runtime/index.mjs";
import { openSqliteProgressStore } from "../../progress/src/sqlite.mjs";
import { createLifecycle } from "../src/lifecycle.mjs";
import { createConnector, createManagedConnector, MarketplaceError } from "../src/index.mjs";
import { ACCOUNT, createWorld, MUG, PLN, WORKSPACE } from "./world.mjs";

const config = {
  accountId: ACCOUNT, workspaceId: WORKSPACE, integrationId: "c".repeat(24),
  environment: "SANDBOX", hostingMode: "MANAGED",
};
const installation = {
  ...config, marketplace: "demo-market", sellerId: "seller-1", listingsRevision: 1,
  fingerprint: "a".repeat(64), capabilities: [
    { operation: "PUBLISH", contractVersion: 2 },
    { operation: "UPDATE_STOCK", contractVersion: 3 },
  ],
};

async function setup(t) {
  const world = createWorld(t);
  await world.ready();
  const open = async (name = "progress.db", requireLease = true) => {
    const store = await openSqliteProgressStore({ path: join(world.dir, name), requireLease });
    t.after(() => store.close());
    return store;
  };
  const store = await open();
  const { cmssy, marketplace, clock, operator } = world;
  const calls = { checks: [], sends: [], stock: [], reads: [], offers: [] };
  const policy = { allowed: true, stock: true };
  cmssy.execute = async (document, variables) => {
    if (document.includes("mutation ReportCreatedOffer"))
      return { listing: { reportCommand: await cmssy.listings.reportCommand(variables) } };
    assert.match(document, /integration\s*\{\s*connectorAllowed\(operation: \$operation, fingerprint: \$fingerprint\)/);
    calls.checks.push(variables);
    return { integration: { connectorAllowed: policy.allowed } };
  };
  const apply = marketplace.apply;
  marketplace.apply = async (...args) => {
    calls.sends.push(args);
    return apply(...args);
  };
  const result = marketplace.result;
  marketplace.result = async (...args) => {
    calls.reads.push(args);
    return result(...args);
  };
  const offer = marketplace.offer;
  marketplace.offer = async (...args) => {
    calls.offers.push(args);
    return offer(...args);
  };
  const managed = {
    store, owner: "worker-a", ttlMs: 60_000, installation,
    checkStockAuthority(input) {
      calls.stock.push(input);
      return policy.stock;
    },
  };
  const options = { cmssy, marketplace, config, clock, managed };
  const start = (patch = {}) => createManagedConnector({ ...options, ...patch });
  const queue = (key = "publish") =>
    operator.queue(operator.createListing({ ...MUG, price: PLN(4900) }), "PUBLISH", key);
  const head = async () => (await store.snapshot()).partitions[0];
  return { world, open, store, calls, policy, managed, options, start, queue, head };
}

test("durable intent precedes dispatch, resolution follows the matching report", async (t) => {
  const { calls, queue, start, head, world } = await setup(t);
  const { commandId } = queue();
  const pending = [];
  const worker = start({
    async faults(point) {
      if (point === "connector.applying" || point === "connector.reporting")
        pending.push((await head()).receipts[0].status);
    },
  });
  const result = await worker.sync();
  const partition = await head();
  assert.deepEqual(pending, ["PENDING", "PENDING"], "Resolving on apply would lose a late report");
  assert.deepEqual([partition.scope, partition.cursor, partition.pending], [{
    workspaceId: WORKSPACE, integrationId: config.integrationId, environment: "SANDBOX",
    accountId: ACCOUNT, stream: "commands",
  }, null, 0]);
  assert.deepEqual(partition.receipts.map(({ operationId, status }) => [operationId, status]),
    [["command:" + commandId, "SUCCEEDED"]]);
  assert.deepEqual([result.commands[0].state, world.operator.command(commandId).status, calls.sends.length],
    ["DONE", "SUCCEEDED", 1]);
  assert.deepEqual([calls.offers.length, calls.checks.length], [1, 6],
    "Check approval at claim, begin, dispatch, readback, report and local resolution");
  for (const check of calls.checks)
    assert.deepEqual(check, { operation: "PUBLISH", fingerprint: "a".repeat(64) });
  assert.doesNotMatch(JSON.stringify(partition), /leaseToken|Blue mug|ci_/);
  assert.deepEqual(Object.keys(worker), ["sync", "unresolved", "waiting", "inFlight", "pending", "refreshDecision", "fingerprint"],
    "Unfenced imports or schema writes must not be reachable");
  assert.equal(await worker.refreshDecision("any"), "UNKNOWN", "A managed commitment is released by the operator's restore, never by a readback");
});

async function resumeManaged({ start, managed }) {
  const model = createRuntimeModel({ hostingMode: "MANAGED", authorized: ["LISTINGS"], now: () => 0 });
  const connector = start({ managed: { ...managed, installation: { ...installation, fingerprint: model.fingerprint } } });
  const life = createLifecycle({ connector, execute: model.execute, fingerprint: model.fingerprint, now: () => 0 });
  await life.claim();
  model.operator.request({
    fingerprint: model.fingerprint, expectedVersion: model.operator.runtime().version,
    requestId: randomUUID(), action: "RESUME", streams: ["LISTINGS"],
  });
  return { connector, life, model };
}

test("a managed connector carries the lifecycle without quarantining itself", async (t) => {
  const { queue, start, world, managed } = await setup(t);
  const { commandId } = queue();
  await world.ready();
  const { life, model } = await resumeManaged({ start, managed });
  await life.turn();
  assert.equal(world.operator.command(commandId).status, "SUCCEEDED");
  assert.deepEqual([life.status().unknown, life.status().unresolved, model.operator.runtime().status], [false, 0, "RUNNING"],
    "The managed connector lacked unresolved() or inFlight(), so the lifecycle quarantined every turn.");
});

test("managed preclaim stock denial fails a sample without quarantining the next turn", async (t) => {
  const { queue, start, managed, policy, world, calls } = await setup(t);
  const { commandId } = queue();
  const { connector, life, model } = await resumeManaged({ start, managed });
  policy.stock = false;
  await life.turn();
  const view = model.operator.runtime();
  assert.deepEqual([view.unknown, view.streams[0].failure, life.status().unresolved, await connector.pending(),
    world.operator.command(commandId).status, calls.sends.length], [false, "AUTH_FAILED", 0, [], "PENDING", 0],
  "Stock authority was denied before claiming, so there is no uncertain effect to quarantine");
  policy.stock = true;
  await life.turn();
  assert.deepEqual([world.operator.command(commandId).status, calls.sends.length], ["SUCCEEDED", 1],
    "A refused preclaim prevented a new authorized attempt");
});

test("another installation fingerprint cannot claim a managed runtime", async (t) => {
  const { start } = await setup(t);
  const model = createRuntimeModel({ hostingMode: "MANAGED", now: () => 0 });
  assert.throws(() => createLifecycle({
    connector: start(), execute: model.execute, fingerprint: model.fingerprint,
  }), { code: "FINGERPRINT_MISMATCH" });
  assert.deepEqual(model.calls, [], "A mismatched installation contacted the runtime");
});

async function recoverySession() {
  let ms = 0;
  const now = () => ms;
  const model = createRuntimeModel({ hostingMode: "MANAGED", authorized: ["LISTINGS"], now });
  const session = { execute: model.execute, fingerprint: model.fingerprint, now };
  const lost = createRuntimeWorker(session);
  await lost.claim();
  await lost.report({ observed: "UNKNOWN", inFlight: 1, ack: false, streams: [] });
  ms += 90_001;
  model.operator.request({
    fingerprint: model.fingerprint, expectedVersion: model.operator.runtime().version,
    requestId: randomUUID(), action: "RECOVER",
  });
  return { model, session };
}

test("a fresh managed RECOVER checks durable pending receipts under the seller lease", async (t) => {
  const { queue, start, open, world, calls, head, managed } = await setup(t);
  const { model, session } = await recoverySession();
  const bound = { ...managed, installation: { ...installation, fingerprint: model.fingerprint } };
  const { commandId } = queue();
  world.failOnce("cmssy.reportCommand:after");
  await assert.rejects(start({ managed: bound }).sync(), /connection reset/);
  assert.equal(world.operator.command(commandId).status, "SUCCEEDED");
  const other = await open();
  const reads = [];
  const observed = { ...other, scope(scope, fence) {
    const part = other.scope(scope, fence);
    return { ...part, async pending() {
      await other.unresolved(fence);
      reads.push(fence.owner);
      return part.pending();
    } };
  } };
  const connector = start({ managed: { ...bound, store: observed, owner: "worker-b" } });
  const life = createLifecycle({ connector, ...session });
  await life.claim();
  const before = [...world.cmssy.calls];
  await life.turn();
  const view = model.operator.runtime();
  assert.deepEqual([view.command?.action, view.inFlight, life.status().unresolved, reads],
    ["RECOVER", 1, 1, ["worker-b"]], "An empty boot cache hid a durable intent");
  assert.deepEqual([world.cmssy.calls, calls.sends.length, (await head()).receipts[0].status],
    [before, 1, "PENDING"], "A terminal Cmssy report cannot resolve a managed commitment");
});

test("RECOVER with a foreign seller intent withholds acknowledgement and hides its identity", async (t) => {
  const { queue, start, world, managed } = await setup(t);
  const { commandId } = queue();
  world.failOnce("marketplace.apply:before");
  await start().sync();
  const { model, session } = await recoverySession();
  const next = { ...config, workspaceId: "e".repeat(24), integrationId: "d".repeat(24) };
  const connector = start({ config: next, managed: {
    ...managed, installation: { ...installation, ...next, fingerprint: model.fingerprint },
  } });
  const life = createLifecycle({ connector, ...session });
  await life.claim();
  await life.turn();
  assert.equal(model.operator.runtime().command?.action, "RECOVER", "An unrelated tenant acknowledged a shared seller's pending write");
  assert.deepEqual(connector.unresolved(), []);
  assert.doesNotMatch(JSON.stringify([model.calls, life.status()]), new RegExp(commandId), "A foreign command escaped its scope");
});

test("managed RECOVER requires a successful leased read even with no local commands", async (t) => {
  const { start, managed, store } = await setup(t);
  const { model, session } = await recoverySession();
  let failed = true;
  const interrupted = { ...store, scope(...args) {
    const part = store.scope(...args);
    return { ...part, async pending() {
      if (failed) throw new Error("storage offline");
      return part.pending();
    } };
  } };
  const connector = start({ managed: {
    ...managed, store: interrupted, installation: { ...installation, fingerprint: model.fingerprint },
  } });
  const life = createLifecycle({ connector, ...session });
  await life.claim();
  await life.turn();
  assert.equal(model.operator.runtime().command?.action, "RECOVER", "An unreadable partition appeared empty");
  failed = false;
  await life.turn();
  assert.deepEqual([model.operator.runtime().command, life.status().unknown], [null, true]);
});

test("old engine, store, SDK, journal and unrelated installations fail closed", async (t) => {
  const { options, managed, start, calls, world } = await setup(t);
  assert.throws(() => createConnector({ ...options, journal: world.journal }), /createManagedConnector/);
  assert.throws(() => createConnector({ ...options, config: world.config }), /createManagedConnector/);
  assert.throws(() => start({ journal: world.journal }), /Legacy journals/);
  for (const patch of [
    { managed: undefined },
    { managed: { ...managed, store: { ...managed.store, requireLease: false } } },
    { managed: { ...managed, checkStockAuthority: undefined } },
    { cmssy: { ...world.cmssy, execute: undefined } },
    { managed: { ...managed, installation: { ...installation, sellerId: "other" } } },
    { config: { ...config, accountId: "other" } },
    { config: { ...config, environment: "PRODUCTION" } },
  ]) assert.throws(() => start(patch), { code: "MANAGED_CONFIG_REQUIRED" });
  assert.equal(calls.sends.length, 0);
});

for (const [label, change, code] of [
  ["revoked approval", ({ policy }) => { policy.allowed = false; }, "ACCESS_DENIED"],
  ["malformed approval", ({ policy }) => { policy.allowed = "true"; }, "ACCESS_DENIED"],
  ["revoked stock", ({ policy }) => { policy.stock = false; }, "STOCK_DENIED"],
  ["reassigned seller", ({ world }) => {
    const original = world.cmssy.listings.command;
    world.cmssy.listings.command = async (args) => ({ ...await original(args), assignmentRevision: 3 });
  }, "COMMAND_LEASE_LOST"],
  ["replaced command attempt", ({ world }) => {
    const original = world.cmssy.listings.command;
    world.cmssy.listings.command = async (args) => ({ ...await original(args), attempt: 9 });
  }, "COMMAND_LEASE_LOST"],
  ["command lease elapsed", ({ world }) => {
    for (let n = 0; n < 300; n++) world.clock();
  }, "COMMAND_LEASE_LOST"],
]) test(label + " during a pause after begin stops the send", async (t) => {
  const rig = await setup(t);
  const { commandId } = rig.queue();
  const worker = rig.start({ faults(point) { if (point === "connector.applying") change(rig); } });
  if (code === "COMMAND_LEASE_LOST") {
    const stopped = await worker.sync();
    assert.deepEqual([stopped.needsOperator, stopped.commands[0].reason], [[commandId], code]);
  } else await assert.rejects(worker.sync(), { code });
  assert.equal(rig.calls.sends.length, 0, "A fresh claim survived a lost authorization or lease");
  const p = await rig.head();
  assert.deepEqual([p.receipts[0].status, p.cursor], ["PENDING", null]);
});

test("version and fingerprint are checked before claiming, even after rollback", async (t) => {
  const { queue, start, policy, managed, world } = await setup(t);
  const { commandId } = queue();
  const capabilities = [{ operation: "PUBLISH", contractVersion: 1 }];
  const older = start({ managed: { ...managed, installation: { ...installation, capabilities } } });
  assert.equal((await older.sync()).commands[0].reason, "STALE_PLAN");
  policy.allowed = false;
  assert.equal((await start().sync()).commands[0].reason, "ACCESS_DENIED");
  assert.equal(world.operator.command(commandId).status, "PENDING", "An old plan consumed the command lease");
});

test("an ambiguous apply stops this scan and a replacement, including another installation", async (t) => {
  const { queue, start, open, world, calls, head, managed } = await setup(t);
  const { commandId } = queue();
  const later = queue("later");
  world.failOnce("marketplace.apply:before");
  const worker = start();
  const result = await worker.sync();
  assert.deepEqual(result.needsOperator, [commandId]);
  assert.equal(world.operator.command(later.commandId).status, "PENDING");
  const other = await open();
  const replacement = { ...managed, owner: "worker-b", store: other };
  assert.deepEqual((await start({ managed: replacement }).sync()).needsOperator, [commandId]);
  const next = { ...config, integrationId: "d".repeat(24) };
  await assert.rejects(start({ config: next, managed: {
    ...replacement, installation: { ...installation, ...next },
  } }).sync(), { code: "UNRESOLVED" });
  assert.deepEqual([calls.sends.length, calls.reads.length, (await head()).pending,
    world.operator.command(later.commandId).status], [1, 1, 1, "PENDING"],
    "Loss of the journal or a new installation must not unlock an ambiguous seller");
});

test("reauthorize before recovering a lost response and before reporting it", async (t) => {
  const { queue, start, world, calls, head, policy } = await setup(t);
  queue();
  const apply = world.marketplace.apply;
  world.marketplace.apply = async (...args) => {
    await apply(...args);
    policy.allowed = false;
    throw new Error("response lost");
  };
  const worker = start({ faults(point) { if (point === "connector.reporting") policy.allowed = false; } });
  await assert.rejects(worker.sync(), { code: "ACCESS_DENIED" });
  assert.equal(calls.reads.length, 0, "A denied worker recovered a receipt");
  policy.allowed = true;
  await assert.rejects(worker.sync(), { code: "ACCESS_DENIED" });
  assert.equal(world.cmssy.calls.includes("reportCommand"), false, "Report bypassed revoked access");
  policy.allowed = true;
  await worker.sync();
  assert.deepEqual([calls.sends.length, calls.reads.length, (await head()).receipts[0].status],
    [1, 1, "SUCCEEDED"], "Recovery must settle the original write by key without reapplying");
});

test("a definitive rejection resolves only after its report", async (t) => {
  const { queue, start, world, calls, head } = await setup(t);
  queue();
  world.failOnce("marketplace.apply:before", new MarketplaceError("INVALID_FIELD"));
  await start().sync();
  assert.deepEqual([(await head()).receipts[0].status, calls.sends.length, calls.reads.length], ["FAILED", 1, 0]);
});

test("stock revision, pool epoch and source version survive until final authorization", async (t) => {
  const { start, world, calls, policy } = await setup(t);
  const { listingId, offerId } = await world.published();
  world.operator.setOnHand("MUG-1", 10);
  await world.connector.observeStock({ listingId, externalOfferId: offerId });
  world.operator.queue(listingId, "UPDATE_STOCK", "stock");
  const worker = start({ faults(point) { if (point === "connector.applying") policy.stock = false; } });
  await assert.rejects(worker.sync(), { code: "STOCK_DENIED" });
  const { stock, sellerId, command } = calls.stock.at(-1);
  assert.match(stock.stockRevision, /^[a-f0-9]{64}$/);
  assert.deepEqual([sellerId, command.operation, stock.quantity, stock.expectedQuantity, stock.epoch, stock.sourceVersion],
    ["seller-1", "UPDATE_STOCK", 10, 0, 1, "v1"]);
  assert.equal((await world.marketplace.offer(offerId)).quantity, 0, "A revoked stock writer changed quantity");
});

test("two workers race before claim and only the owner reaches the receiver", async (t) => {
  const { queue, start, open, managed, calls, world } = await setup(t);
  queue();
  const contender = start({ managed: { ...managed, owner: "worker-b", store: await open() } });
  let blocked = 0;
  const worker = start({
    async faults(point) {
      if (point !== "connector.claiming") return;
      await assert.rejects(contender.sync(), { code: "LEASE_HELD" });
      blocked++;
    },
  });
  await worker.sync();
  assert.deepEqual([blocked, calls.sends.length, world.cmssy.calls.filter((c) => c === "claimCommand").length],
    [1, 1, 1], "A second worker raced the current owner into claiming or applying");
});

test("losing ownership while applying leaves an unresolved intent and no report", async (t) => {
  const { queue, start, store, managed, calls, world, head } = await setup(t);
  queue();
  let fence;
  const observed = { ...store, claim: async (input) => (fence = await store.claim(input)) };
  const worker = start({
    managed: { ...managed, store: observed },
    async faults(point) {
      if (point === "connector.applied") await store.release(fence);
    },
  });
  await assert.rejects(worker.sync(), { code: "LEASE_LOST" });
  const p = await head();
  assert.deepEqual([calls.sends.length, calls.offers.length, world.cmssy.calls.includes("reportCommand"), p.pending, p.cursor],
    [1, 0, false, 1, null], "A stale owner read, reported or committed after the reply arrived");
});

test("a delayed renewal cannot extend the decision window past the lease", async (t) => {
  const { queue, start, store, managed, calls, world } = await setup(t);
  queue();
  let paused = false;
  const delayed = { ...store, async renew(...args) {
    const renewed = await store.renew(...args);
    if (paused) for (let n = 0; n < 61; n++) world.clock();
    return renewed;
  } };
  await assert.rejects(start({
    managed: { ...managed, store: delayed },
    faults(point) { if (point === "connector.applying") paused = true; },
  }).sync(), { code: "LEASE_LOST" });
  assert.equal(calls.sends.length, 0, "A late renewal response authorized a stale send");
});

test("restoring even an empty backup blocks a fresh command", async (t) => {
  const { queue, start, store, open, managed, calls, world } = await setup(t);
  const { commandId } = queue();
  const offline = await open("rollback.db", false);
  await offline.restore(await store.snapshot());
  const restored = await open("rollback.db");
  await assert.rejects(start({ managed: { ...managed, store: restored } }).sync(), { code: "DISPATCH_BLOCKED" });
  assert.deepEqual([calls.sends.length, world.operator.command(commandId).status], [0, "PENDING"]);
});

test("a command replay after rollback cannot resubmit a committed operation", async (t) => {
  const { queue, start, world, calls } = await setup(t);
  const original = queue();
  await start().sync();
  world.cmssy.listings.openCommands = async () => ({ items: [original], nextCursor: null });
  await assert.rejects(start().sync(), { code: "DUPLICATE_INTENT" });
  assert.deepEqual([calls.sends.length, world.cmssy.calls.filter((name) => name === "claimCommand").length],
    [1, 1], "A stale server scan reclaimed an operation whose receipt survived rollback");
});

test("failed persistence stops before any marketplace send", async (t) => {
  const { queue, start, store, managed, calls, head } = await setup(t);
  queue();
  const unavailable = { ...store, scope(...args) {
    return { ...store.scope(...args), async begin() { throw new Error("storage unavailable"); } };
  } };
  await assert.rejects(start({ managed: { ...managed, store: unavailable } }).sync(), /storage unavailable/);
  assert.deepEqual([calls.sends.length, (await head())?.pending ?? 0], [0, 0],
    "A failed begin cannot prove a durable intent");
});

test("wrong offer on readback never resolves the durable receipt", async (t) => {
  const { queue, start, world, head, calls } = await setup(t);
  const { commandId } = queue();
  const get = world.marketplace.offer;
  world.marketplace.offer = async (id) => ({ ...await get(id), id: "unrelated" });
  const result = await start().sync();
  assert.deepEqual([result.needsOperator, calls.sends.length, (await head()).receipts[0].status],
    [[commandId], 1, "PENDING"], "An unrelated offer must not confirm publication");
});

test("a report retry requires current approval even with the original lease", async (t) => {
  const { queue, start, world, calls, policy, head } = await setup(t);
  queue();
  const worker = start();
  world.failOnce("cmssy.reportCommand:before");
  await assert.rejects(worker.sync(), /connection reset/);
  policy.allowed = false;
  await assert.rejects(worker.sync(), { code: "ACCESS_DENIED" });
  assert.equal(world.cmssy.calls.filter((name) => name === "reportCommand").length, 1,
    "The earlier approval was reused on retry");
  policy.allowed = true;
  await worker.sync();
  assert.deepEqual([calls.sends.length, (await head()).receipts[0].status], [1, "SUCCEEDED"]);
});

test("a lost report acknowledgement cannot authorize replay or progression", async (t) => {
  const { queue, start, world, calls, head } = await setup(t);
  const { commandId } = queue();
  const worker = start();
  world.failOnce("cmssy.reportCommand:after");
  await assert.rejects(worker.sync(), /connection reset/);
  assert.deepEqual((await worker.sync()).needsOperator, [commandId]);
  const p = await head();
  assert.deepEqual([calls.sends.length, p.receipts[0].status, p.cursor], [1, "PENDING", null],
    "A terminal command is no longer a live claim and cannot settle a lost acknowledgement by inference");
});

test("takeover after a real expiry discovers the old intent before either worker can send", async (t) => {
  const { queue, start, open, store, managed, calls, head, world } = await setup(t);
  const { commandId } = queue();
  const next = queue("next");
  const other = await open();
  const workerB = start({ managed: { ...managed, owner: "worker-b", store: other } });
  let fence;
  const observed = { ...store, claim: async (input) => (fence = await store.claim(input)) };
  let tookOver = false;
  const workerA = start({
    managed: { ...managed, store: observed },
    async faults(point) {
      if (point !== "connector.applying") return;
      await store.renew(fence, 1);
      await sleep(40);
      assert.deepEqual((await workerB.sync()).needsOperator, [commandId]);
      tookOver = true;
    },
  });
  await assert.rejects(workerA.sync(), { code: "LEASE_LOST" });
  assert.deepEqual([tookOver, calls.sends.length, (await head()).pending,
    world.operator.command(next.commandId).status], [true, 0, 1, "PENDING"],
  "The paused worker lost its generation and its successor inherited a pending effect");
});

test("an existing intent returned by begin is never a fresh send", async (t) => {
  const { queue, start, store, managed, calls, head } = await setup(t);
  queue();
  const raced = { ...store, scope(...args) {
    const part = store.scope(...args);
    return { ...part, async begin(intent) {
      await part.begin(intent);
      return part.begin(intent);
    } };
  } };
  await assert.rejects(start({ managed: { ...managed, store: raced } }).sync(), { code: "DUPLICATE_INTENT" });
  assert.deepEqual([calls.sends.length, (await head()).pending], [0, 1],
    "A repeated begin returned the first receipt and must never cause another dispatch");
});

test("operator block between durable begin and dispatch stops the request", async (t) => {
  const { queue, start, store, managed, calls, head } = await setup(t);
  queue();
  let part;
  const observed = { ...store, scope: (...args) => (part = store.scope(...args)) };
  const worker = start({
    managed: { ...managed, store: observed },
    async faults(point) {
      if (point === "connector.applying")
        await part.block({ expectedRevision: (await part.read()).revision, reason: "OPERATOR" });
    },
  });
  await assert.rejects(worker.sync(), { code: "DISPATCH_BLOCKED" });
  const p = await head();
  assert.deepEqual([calls.sends.length, p.pending, p.mode, p.cursor], [0, 1, "BLOCKED", null]);
});

test("a slow final poll cannot outlive a managed renewal", async (t) => {
  const { queue, start, calls, world, head } = await setup(t);
  queue();
  let applying = false;
  const worker = start({
    async faults(point) {
      if (point === "connector.applying") applying = true;
    },
  });
  await worker.sync({ live: async () => {
    if (applying) for (let n = 0; n < 61; n++) world.clock();
    return true;
  } });
  assert.equal(applying, true);
  assert.equal(calls.sends.length, 0, "Expired progress lease still dispatched.");
  assert.equal((await head()).pending, 1, "The durable intent must remain available for recovery.");
});

test("a PAUSE after the durable intent and the last authorization still stops the send", async (t) => {
  const { queue, start, calls, world } = await setup(t);
  queue();
  let applying = false;
  let paused = false;
  const read = world.cmssy.listings.command;
  world.cmssy.listings.command = async (...args) => {
    const seen = await read(...args);
    if (applying) paused = true;
    return seen;
  };
  const worker = start({
    async faults(point) {
      if (point === "connector.applying") applying = true;
    },
  });
  await worker.sync({ live: async () => !paused, stopOnUnknown: true });
  assert.equal(calls.sends.length, 0, "The gate was not asked directly before the send.");
  assert.equal(worker.unresolved().length, 0, "Nothing was sent: the claim is not a known effect yet.");
});

test("per-command stock denial cannot strand the seller in CLAIMING", async (t) => {
  const { queue, start, managed, world, calls } = await setup(t);
  const denied = queue("denied");
  const worker = start({ managed: { ...managed,
    checkStockAuthority: ({ command }) => command.commandId !== denied.commandId,
  } });
  const first = await worker.sync();
  assert.deepEqual([first.commands[0].state, first.commands[0].reason, first.needsOperator],
    ["REFUSED", "STOCK_DENIED", [denied.commandId]]);
  const allowed = queue("allowed");
  const retry = await worker.sync({ maxCommands: 1 });
  assert.deepEqual([retry.commands[0].commandId, world.operator.command(denied.commandId).status,
    world.operator.command(allowed.commandId).status, calls.sends.length],
  [allowed.commandId, "PENDING", "SUCCEEDED", 1], "An unsent denied claim blocked another eligible command");
});

for (const timing of ["before", "after"])
  test("an acknowledged report survives a failure " + timing + " local commit", async (t) => {
    const { queue, start, store, managed, world, calls, head, policy } = await setup(t);
    const { commandId } = queue();
    let fail = true;
    const unreliable = { ...store, scope(...args) {
      const part = store.scope(...args);
      return { ...part, async commit(change) {
        if (!fail) return part.commit(change);
        fail = false;
        if (timing === "after") await part.commit(change);
        throw new Error("local commit interrupted");
      } };
    } };
    const worker = start({ managed: { ...managed, store: unreliable } });
    await assert.rejects(worker.sync(), /local commit interrupted/);
    assert.deepEqual([world.operator.command(commandId).status, (await head()).pending],
      ["SUCCEEDED", timing === "before" ? 1 : 0]);
    policy.stock = false;
    const recovered = await worker.sync();
    assert.deepEqual([recovered.commands[0].state, calls.sends.length,
      world.cmssy.calls.filter((call) => call === "reportCommand").length, (await head()).pending],
    ["DONE", 1, 1, 0], "Retry local evidence only, without resending the effect or report");
  });

test("revoked approval after acknowledgement keeps evidence and alerts an operator", async (t) => {
  const { queue, start, world, calls, head, policy } = await setup(t);
  const { commandId } = queue();
  const worker = start({ faults(point) { if (point === "connector.reported") policy.allowed = false; } });
  assert.deepEqual((await worker.sync()).needsOperator, [commandId]);
  assert.deepEqual((await worker.sync()).needsOperator, [commandId]);
  assert.equal((await head()).pending, 1, "The local outcome must wait for authorization");
  policy.allowed = true;
  const recovered = await worker.sync();
  assert.deepEqual([recovered.needsOperator, calls.sends.length, (await head()).pending,
    world.cmssy.calls.filter((call) => call === "reportCommand").length], [[], 1, 0, 1],
  "Recover only the acknowledged local outcome under fresh authorization");
});

test("lost command lease during readback quarantines the intent instead of retrying", async (t) => {
  const { queue, start, calls, head, world } = await setup(t);
  const { commandId } = queue();
  const worker = start({
    faults(point) {
      if (point === "connector.applied") for (let n = 0; n < 300; n++) world.clock();
    },
  });
  assert.deepEqual((await worker.sync()).needsOperator, [commandId]);
  assert.deepEqual((await worker.sync()).needsOperator, [commandId]);
  assert.deepEqual([calls.sends.length, calls.offers.length, (await head()).pending], [1, 0, 1],
    "An already applied command must remain quarantined after lease loss");
});

test("operator block during renewal stops dispatch before the receiver sees it", async (t) => {
  const { queue, start, store, managed, calls, head } = await setup(t);
  queue();
  let part;
  let block = false;
  const observed = {
    ...store,
    scope: (...args) => (part = store.scope(...args)),
    async renew(...args) {
      const renewed = await store.renew(...args);
      if (block) {
        block = false;
        await part.block({ expectedRevision: (await part.read()).revision, reason: "OPERATOR" });
      }
      return renewed;
    },
  };
  const worker = start({
    managed: { ...managed, store: observed },
    faults(point) { if (point === "connector.applying") block = true; },
  });
  await assert.rejects(worker.sync(), { code: "DISPATCH_BLOCKED" });
  const p = await head();
  assert.deepEqual([calls.sends.length, p.pending, p.mode], [0, 1, "BLOCKED"]);
});

test("an expired pre-dispatch rejection cannot strand the next command", async (t) => {
  const { queue, start, calls, head, world } = await setup(t);
  const first = queue("unusable");
  const next = queue("next");
  const claim = world.cmssy.listings.claimCommand;
  world.cmssy.listings.claimCommand = async (args) => {
    const claimed = await claim(args);
    return args.commandId === first.commandId ? { ...claimed, payload: { usable: false } } : claimed;
  };
  world.failOnce("cmssy.reportCommand:before");
  const worker = start();
  await assert.rejects(worker.sync(), /connection reset/);
  assert.equal((await head())?.pending ?? 0, 0);
  for (let n = 0; n < 310; n++) world.clock();
  const recovered = await worker.sync();
  assert.deepEqual([recovered.needsOperator, recovered.commands[0].reason,
    world.operator.command(next.commandId).status, calls.sends.length, (await head()).pending],
  [[first.commandId], "COMMAND_LEASE_LOST", "SUCCEEDED", 1, 0]);
});

test("a verified delayed receipt is polled on a later runtime turn without dispatching twice", async (t) => {
  const { queue, start, managed, calls, head, world } = await setup(t);
  const { commandId } = queue();
  world.failOnce("marketplace.apply:after");
  const result = world.marketplace.result;
  let retryAt;
  world.marketplace.result = async (...args) => {
    const receipt = await result(...args);
    if (retryAt) return receipt;
    retryAt = world.clock().getTime() + 90_000;
    return null;
  };
  world.marketplace.pendingUntil = async () => retryAt;
  const { life, model } = await resumeManaged({ start, managed });
  await life.turn();
  await life.turn();
  const view = model.operator.runtime();
  assert.deepEqual([view.unknown, view.streams[0]?.backlog, calls.reads.length, (await head()).pending], [false, 1, 1, 1]);
  for (let n = 0; n < 90; n++) world.clock();
  await life.turn();
  assert.deepEqual([calls.sends.length, calls.reads.length, (await head()).pending,
    world.operator.command(commandId).status], [1, 2, 0, "SUCCEEDED"]);
});

test("a deferred receipt can outlive a worker lease but each read has a short deadline", async (t) => {
  const { queue, start, calls, head, world } = await setup(t);
  const { commandId } = queue();
  world.failOnce("marketplace.apply:after");
  const result = world.marketplace.result;
  let delayed = true;
  let retryAt;
  world.marketplace.result = async (...args) => {
    const receipt = await result(...args);
    if (!delayed) return receipt;
    delayed = false;
    retryAt = world.clock().getTime() + 90_000;
    return null;
  };
  world.marketplace.pendingUntil = async () => retryAt;
  const worker = start();
  const first = await worker.sync();
  assert.deepEqual([first.needsOperator, first.commands[0].state, (await head()).pending], [[], "APPLYING", 1]);
  assert.ok(calls.reads[0][1].deadlineMs < retryAt, "The receipt request exceeded its worker lease");
  assert.deepEqual((await worker.sync()).commands, [], "Read again before the marketplace allowed it");
  for (let n = 0; n < 90; n++) world.clock();
  await worker.sync();
  assert.deepEqual([calls.sends.length, calls.reads.length, (await head()).pending,
    world.operator.command(commandId).status], [1, 2, 0, "SUCCEEDED"]);
});

test("losing the command before begin does not create an unresolved effect", async (t) => {
  const { queue, start, calls, head, world } = await setup(t);
  const first = queue("lost");
  const next = queue("next");
  const command = world.cmssy.listings.command;
  world.cmssy.listings.command = async (args) => {
    const current = await command(args);
    return args.commandId === first.commandId ? { ...current, attempt: 9 } : current;
  };
  const result = await start().sync();
  assert.deepEqual([result.needsOperator, result.commands[0].reason,
    world.operator.command(next.commandId).status, calls.sends.length,
    (await head()).receipts.map((row) => row.operationId)],
  [[first.commandId], "COMMAND_LEASE_LOST", "SUCCEEDED", 1, ["command:" + next.commandId]]);
});

test("a lost begin acknowledgement quarantines an in-memory claim immediately", async (t) => {
  const { queue, start, store, managed, calls, head, world } = await setup(t);
  const { commandId } = queue();
  const next = queue("next");
  const interrupted = { ...store, scope(...args) {
    const part = store.scope(...args);
    return { ...part, async begin(input) {
      await part.begin(input);
      throw new Error("begin response lost");
    } };
  } };
  const worker = start({ managed: { ...managed, store: interrupted } });
  await assert.rejects(worker.sync(), /begin response lost/);
  const recovered = await worker.sync();
  assert.deepEqual([recovered.needsOperator, recovered.commands, calls.sends.length, (await head()).pending,
    world.operator.command(next.commandId).status], [[commandId], [], 0, 1, "PENDING"]);
});
