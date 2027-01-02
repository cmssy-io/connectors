import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ClientSession, Collection, MongoClient } from "mongodb";
import { openMongoProgressStore } from "../src/mongo.mjs";
import { openSqliteProgressStore } from "../src/sqlite.mjs";

const scope = {
  workspaceId: "workspace", integrationId: "installation", environment: "SANDBOX",
  accountId: "acc.1", stream: "listings",
};
const digest = value => createHash("sha256").update(value).digest("hex");
const intent = { operationId: "cmd-1", kind: "offer.publish", fingerprint: digest("request") };

test("SQLite to Mongo to SQLite keeps both confirmed and uncertain effects on the same account", async t => {
  const root = mkdtempSync(join(tmpdir(), "transfer-"));
  const client = new MongoClient("mongodb://127.0.0.1:27318/?directConnection=true&serverSelectionTimeoutMS=5000");
  const dbName = "progress_test_" + randomUUID();
  const handles = new Set();
  t.after(async () => {
    await client.close();
    for (const handle of handles) await handle.close();
    rmSync(root, { recursive: true, force: true });
  });
  assert.deepEqual(await client.db(dbName).listCollections().toArray(), []);
  const local = async name => {
    const store = await openSqliteProgressStore({ path: join(root, name) });
    handles.add(store);
    return store;
  };
  try {
    const source = await local("source.db");
    const writer = source.scope(scope);
    await writer.begin(intent);
    const cycle = { offset: 1, total: 3, digest: digest("catalog") };
    await writer.commit({
      expectedRevision: 1, cursor: "c1", cycle,
      mappings: [{ localId: "sku", remoteId: "offer" }],
      outcomes: [{ operationId: intent.operationId, status: "SUCCEEDED" }],
    });
    const pending = { ...intent, operationId: "cmd-2", fingerprint: digest("second") };
    await writer.begin(pending);
    await writer.block({ expectedRevision: 3, reason: "TRANSFER" });
    const backup = await source.snapshot();
    await source.close();
    handles.delete(source);
    const hosted = await openMongoProgressStore({ client, dbName });
    await hosted.restore(backup);
    const part = hosted.scope(scope);
    const { restoreId } = await part.read();
    assert.equal((await part.read()).mode, "BLOCKED");
    assert.equal((await part.receipt(intent.operationId)).status, "SUCCEEDED");
    assert.deepEqual((await part.pending()).map(item => item.operationId), ["cmd-2"]);
    const peer = hosted.scope({ ...scope, accountId: "other" });
    assert.equal(await peer.mapping("sku"), null);
    assert.equal((await peer.read()).mode, "BLOCKED");
    await part.commit({ restoreId, expectedRevision: 4, outcomes: [{ operationId: "cmd-2", status: "SUCCEEDED" }] });
    await part.unblock({ restoreId, expectedRevision: 5, evidence: digest("receiver-check") });
    assert.equal((await part.begin({ ...pending, restoreId })).created, false);
    await part.block({ restoreId, expectedRevision: 6, reason: "TRANSFER" });

    const rollback = await local("rollback.db");
    await rollback.restore(await hosted.snapshot());
    const back = rollback.scope(scope);
    const state = await back.read();
    assert.deepEqual([state.mode, state.pending, state.cursor, state.cycle], ["BLOCKED", 0, "c1", cycle]);
    assert.equal(await back.mapping("sku"), "offer");
    await assert.rejects(back.unblock({ restoreId, expectedRevision: 7, evidence: digest("stale") }), { code: "RESTORE_CONFLICT" });
    await back.unblock({ restoreId: state.restoreId, expectedRevision: 7, evidence: digest("return-check") });
    for (const request of [intent, pending]) {
      const result = await back.begin({ ...request, restoreId: state.restoreId });
      assert.deepEqual([result.created, result.receipt.status], [false, "SUCCEEDED"]);
    }
  } finally {
    await client.db(dbName).dropDatabase();
  }
});

const account = {
  workspaceId: scope.workspaceId, integrationId: scope.integrationId, environment: scope.environment,
  accountId: scope.accountId, restoreId: null, destination: digest("first"),
};
const seller = { marketplace: "example", sellerId: "seller.1" };
const resource = { ...seller, environment: scope.environment, kind: "offer", resourceId: "one" };
const claim = { resource, owner: "worker", ttlMs: 60000 };
const request = { ...account, ...seller, streams: [{ stream: scope.stream, expectedRevision: 2 }] };

async function hostedStore(t) {
  const client = new MongoClient("mongodb://127.0.0.1:27318/?directConnection=true&serverSelectionTimeoutMS=5000", { monitorCommands: true });
  const dbName = "progress_test_" + randomUUID();
  const db = client.db(dbName);
  let owned = false;
  t.after(async () => {
    try { if (owned) await db.dropDatabase(); } finally { await client.close(); }
  });
  assert.deepEqual(await db.listCollections().toArray(), []);
  owned = true;
  const managed = () => openMongoProgressStore({ client, dbName, requireLease: true });
  return { client, db, managed, hosted: await openMongoProgressStore({ client, dbName }) };
}

async function seed(hosted, owner, name = "mine") {
  const part = hosted.scope(owner);
  await part.commit({
    expectedRevision: 0, cursor: "cursor-" + name,
    mappings: [{ localId: "sku", remoteId: "offer-" + name }],
    cycle: { offset: 1, total: 3, digest: digest(name) },
  });
  return part;
}

test("account export reads only the approved streams and restores pending work into blocked SQLite", async t => {
  const { hosted, client, managed } = await hostedStore(t);
  const root = mkdtempSync(join(tmpdir(), "export-"));
  const local = await openSqliteProgressStore({ path: join(root, "new.db") });
  t.after(async () => { await local.close(); rmSync(root, { recursive: true, force: true }); });
  const stock = { ...scope, stream: "stock" };
  const writer = await seed(hosted, scope);
  const other = await seed(hosted, stock, "stock");
  await writer.begin(intent);
  await writer.commit({ expectedRevision: 2, outcomes: [{ operationId: intent.operationId, status: "SUCCEEDED" }] });
  await writer.block({ expectedRevision: 3, reason: "TRANSFER" });
  const fence = await hosted.claim(claim);
  await hosted.scope(stock, fence).begin(intent);
  await hosted.release(fence);
  await other.block({ expectedRevision: 2, reason: "TRANSFER" });
  const peers = [
    { ...scope, workspaceId: "other" }, { ...scope, integrationId: "other" },
    { ...scope, environment: "PRODUCTION" }, { ...scope, accountId: "acc.10" },
    { ...scope, accountId: "accX1" },
  ];
  for (const [i, owner] of peers.entries()) {
    await seed(hosted, owner, "peer-" + i);
    const foreign = await hosted.claim({ ...claim, resource: { ...resource, environment: owner.environment, sellerId: i ? "sellerX1" + i : "sellerX1" } });
    await hosted.scope(owner, foreign).begin(intent);
    await hosted.release(foreign);
  }
  const guarded = await managed();
  const input = { ...account, ...seller, streams: [{ stream: "stock", expectedRevision: 3 }, { stream: "listings", expectedRevision: 4 }] };
  for (const arg of [input, undefined, null]) {
    await assert.rejects(hosted.snapshot(arg), { code: "INVALID" });
    await assert.rejects(local.snapshot(arg), { code: "INVALID" });
  }
  await assert.rejects(hosted.exportAccount(input, () => true), { code: "LEASE_REQUIRED" });
  await assert.rejects(guarded.exportAccount({ ...input, sellerId: "unknown" }, () => true), { code: "INTENT_CONFLICT" });
  const before = await hosted.snapshot();
  const calls = [], queries = [], readsBeforeApproval = [];
  let approvedForRead = false;
  const capture = ({ command }) => {
    if (!approvedForRead && (command.find || command.aggregate)) readsBeforeApproval.push(command.find || command.aggregate);
    if (["progress_heads", "progress_receipts", "progress_mappings"].includes(command.find)) queries.push(command);
  };
  client.on("commandStarted", capture);
  await assert.rejects(guarded.exportAccount(input, async phase => phase === "RELEASE"), { code: "UNAUTHORIZED" });
  assert.deepEqual(readsBeforeApproval, []);
  const observed = [];
  const snapshot = await guarded.exportAccount(input, (phase, approved) => {
    approvedForRead = true;
    observed.push(queries.map(q => q.find));
    calls.push([phase, structuredClone(approved)]);
    approved.streams[0].stream = "changed";
    return true;
  });
  client.off("commandStarted", capture);
  assert.deepEqual(calls, [["INSPECT", input], ["RELEASE", input]]);
  assert.deepEqual(readsBeforeApproval, []);
  assert.deepEqual(observed[0], []);
  assert.deepEqual([...new Set(observed[1])].sort(), ["progress_heads", "progress_mappings", "progress_receipts"]);
  for (const collection of ["progress_heads", "progress_receipts", "progress_mappings"]) {
    const reads = queries.filter(q => q.find === collection);
    assert.ok(reads.length, "Missing scoped read from " + collection);
    for (const { filter } of reads) {
      const match = filter[collection === "progress_heads" ? "_id" : "k"];
      assert.ok(match instanceof RegExp);
      for (const owner of [scope, stock, ...peers])
        assert.equal(match.test(JSON.stringify(Object.values(owner))), owner === scope || owner === stock);
    }
  }
  assert.deepEqual(await hosted.snapshot(), before);
  assert.deepEqual(snapshot.partitions, before.partitions.filter(row => [scope, stock].some(s =>
    Object.keys(s).every(key => s[key] === row.scope[key]))));
  assert.equal(snapshot.partitions.length, 2);
  assert.equal(JSON.stringify(snapshot).includes("peer-"), false);
  await local.restore(JSON.parse(JSON.stringify(snapshot)));
  const back = local.scope(scope), pending = local.scope(stock);
  const state = await back.read();
  assert.deepEqual([state.mode, state.cursor, state.cycle, await back.mapping("sku")],
    ["BLOCKED", "cursor-mine", { offset: 1, total: 3, digest: digest("mine") }, "offer-mine"]);
  assert.equal((await pending.read()).cursor, "cursor-stock");
  assert.equal((await pending.receipt(intent.operationId)).status, "PENDING");
  await assert.rejects(pending.unblock({ restoreId: state.restoreId, expectedRevision: 3, evidence: digest("bad") }), { code: "UNRESOLVED" });
  await back.unblock({ restoreId: state.restoreId, expectedRevision: 4, evidence: digest("checked") });
  assert.equal((await back.begin({ ...intent, restoreId: state.restoreId })).created, false);
  assert.equal((await back.receipt(intent.operationId)).status, "SUCCEEDED");
  for (const owner of peers) assert.equal(await local.scope(owner).mapping("sku"), null);
});

test("account export denies missing, ambiguous or revoked consent and pins the selection before awaiting it", async t => {
  const { hosted: source, managed } = await hostedStore(t);
  const part = await seed(source, scope);
  await part.block({ expectedRevision: 1, reason: "TRANSFER" });
  const hosted = await managed();
  await assert.rejects(hosted.exportAccount(request), { code: "UNAUTHORIZED" });
  await assert.rejects(hosted.exportAccount(request, () => "yes"), { code: "UNAUTHORIZED" });
  await assert.rejects(hosted.exportAccount(request, phase => phase === "INSPECT"), { code: "UNAUTHORIZED" });
  await assert.rejects(hosted.exportAccount(request, async () => "yes"), { code: "UNAUTHORIZED" });
  const denied = { name: "ProgressError", code: "UNAUTHORIZED", message: "account export not authorized" };
  await assert.rejects(hosted.exportAccount(request, () => { throw new Error("private"); }), denied);
  await assert.rejects(hosted.exportAccount(request, async phase => {
    if (phase === "RELEASE") throw new Error("private");
    return true;
  }), denied);
  const mutable = structuredClone(request);
  let reads = 0;
  Object.defineProperty(mutable.streams, 0, { get() {
    if (++reads === 2) mutable.environment = "PRODUCTION";
    return request.streams[0];
  } });
  const active = await hosted.claim(claim);
  mutable.environment = scope.environment;
  reads = 0;
  await assert.rejects(hosted.exportAccount(mutable, () => true), { code: "LEASE_HELD" });
  await hosted.release(active);
  mutable.environment = scope.environment;
  reads = 0;
  const consistent = await hosted.exportAccount(mutable, (_, approved) => approved.environment === scope.environment);
  assert.deepEqual(consistent.partitions.map(row => row.scope), [scope]);

  const changing = structuredClone(request);
  const result = await hosted.exportAccount(changing, async (phase, approved) => {
    changing.workspaceId = "other";
    changing.streams[0].expectedRevision = 0;
    assert.deepEqual(approved, request);
    return true;
  });
  assert.deepEqual(result.partitions.map(row => row.scope), [scope]);
});

test("account export requires the exact stopped roster, revision and generation", async t => {
  const { hosted: source, managed } = await hostedStore(t);
  const part = await seed(source, scope);
  const hosted = await managed();
  const refuses = (input, code) => assert.rejects(hosted.exportAccount(input, () => true), { code });
  for (const patch of [{ destination: undefined }, { destination: "unbound" }, { sellerId: undefined }, { marketplace: "" }, { accountId: "" }, { accountId: "cs_example" }, { integrationId: undefined }, { restoreId: undefined }, { stream: "extra" },
    { streams: [] }, { streams: [...request.streams, ...request.streams] }, { streams: [{ stream: "stock" }] }])
    await refuses({ ...request, ...patch }, "INVALID");
  await refuses({ ...request, streams: [{ stream: "listings", expectedRevision: 1 }] }, "MODE_CONFLICT");
  await part.block({ expectedRevision: 1, reason: "TRANSFER" });
  await refuses({ ...request, streams: [{ stream: "listings", expectedRevision: 1 }] }, "REVISION_CONFLICT");
  await refuses({ ...request, restoreId: "a".repeat(32) }, "RESTORE_CONFLICT");
  await refuses({ ...request, accountId: "other" }, "SCOPE_CONFLICT");
  await refuses({ ...request, streams: [{ stream: "missing", expectedRevision: 2 }] }, "SCOPE_CONFLICT");
  const extra = await seed(source, { ...scope, stream: "stock" });
  await refuses(request, "SCOPE_CONFLICT");
  await extra.block({ expectedRevision: 1, reason: "OPERATOR" });
  await refuses({ ...request, streams: [...request.streams, { stream: "stock", expectedRevision: 2 }] }, "MODE_CONFLICT");
});

test("account export discards a snapshot if a checkpoint changes during the release decision", async t => {
  const { hosted: source, managed } = await hostedStore(t);
  const part = await seed(source, scope);
  await part.block({ expectedRevision: 1, reason: "TRANSFER" });
  const hosted = await managed();
  await assert.rejects(hosted.exportAccount(request, async phase => {
    if (phase === "RELEASE") await part.commit({ expectedRevision: 2, mappings: [{ localId: "sku", remoteId: "changed" }] });
    return true;
  }), { code: "REVISION_CONFLICT" });
  assert.equal(await part.mapping("sku"), "changed");
  await assert.rejects(hosted.exportAccount({ ...request, streams: [{ stream: scope.stream, expectedRevision: 3 }] }, async phase => {
    if (phase === "RELEASE") await seed(source, { ...scope, stream: "stock" });
    return true;
  }), { code: "SCOPE_CONFLICT" });
});

test("account export from a leased host checks restored generation and refuses orphaned mappings", async t => {
  const { hosted, db, client } = await hostedStore(t);
  const source = await hostedStore(t);
  const original = await seed(source.hosted, scope);
  await original.block({ expectedRevision: 1, reason: "TRANSFER" });
  await hosted.restore(await source.hosted.snapshot());
  const managed = await openMongoProgressStore({ client, dbName: db.databaseName, requireLease: true });
  const fence = await managed.claim(claim);
  const part = managed.scope(scope, fence);
  const { restoreId } = await part.read();
  await part.unblock({ restoreId, expectedRevision: 2, evidence: digest("checked") });
  await part.block({ restoreId, expectedRevision: 3, reason: "TRANSFER" });
  await managed.release(fence);
  const approved = { ...account, ...seller, restoreId, streams: [{ stream: scope.stream, expectedRevision: 4 }] };
  await assert.rejects(managed.exportAccount({ ...approved, restoreId: null }, () => true), { code: "RESTORE_CONFLICT" });
  const exported = await managed.exportAccount(approved, () => true);
  assert.deepEqual(exported, await managed.snapshot());
  assert.equal(exported.partitions[0].cursor, "cursor-mine");
  const k = JSON.stringify(Object.values({ ...scope, stream: "orphan" }));
  await db.collection("progress_mappings").insertOne({ k, localId: "sku", remoteId: "missing" });
  await assert.rejects(managed.exportAccount(approved, () => true), { code: "SNAPSHOT_INVALID" });
});

test("account export waits for every seller lease and inherited effects across installations", async t => {
  const { hosted: source, managed } = await hostedStore(t);
  const part = await seed(source, scope);
  await part.block({ expectedRevision: 1, reason: "TRANSFER" });
  const store = await managed();
  const other = { ...scope, workspaceId: "other", integrationId: "peer" };
  const fence = await store.claim(claim);
  await assert.rejects(store.exportAccount(request, () => true), { code: "LEASE_HELD" });
  await store.release(fence);
  let late;
  await assert.rejects(store.exportAccount(request, async phase => {
    if (phase === "RELEASE") late = await store.claim({ ...claim, resource: { ...resource, resourceId: "two" } });
    return true;
  }), { code: "LEASE_HELD" });
  await store.release(late);
  await assert.rejects(store.exportAccount(request, async phase => {
    if (phase === "RELEASE") {
      const current = await store.claim(claim);
      await store.scope(other, current).begin(intent);
      await store.release(current);
    }
    return true;
  }), { code: "INTENT_CONFLICT" });
  await assert.rejects(store.exportAccount(request, () => true), { code: "INTENT_CONFLICT" });

  const destination = await hostedStore(t);
  await destination.hosted.restore(await store.snapshot());
  const restored = await destination.managed();
  const next = await restored.claim(claim);
  const own = restored.scope(scope, next);
  const { restoreId } = await own.read();
  await own.unblock({ restoreId, expectedRevision: 2, evidence: digest("checked") });
  await own.block({ restoreId, expectedRevision: 3, reason: "TRANSFER" });
  await restored.release(next);
  const transfer = { ...request, restoreId, streams: [{ stream: scope.stream, expectedRevision: 4 }] };
  await assert.rejects(restored.exportAccount(transfer, () => true), { code: "INTENT_CONFLICT" });
  const recovery = await restored.claim(claim);
  await restored.scope(other, recovery).commit({
    restoreId, expectedRevision: 1, outcomes: [{ operationId: intent.operationId, status: "SUCCEEDED" }],
  });
  await restored.release(recovery);
  const result = await restored.exportAccount(transfer, () => true);
  assert.deepEqual(result.partitions.map(p => p.scope), [scope]);
});

test("a lost response pins one destination across process restarts and refuses source writes", async t => {
  const { hosted, managed, db } = await hostedStore(t);
  const old = await seed(hosted, scope);
  await old.block({ expectedRevision: 1, reason: "TRANSFER" });
  const first = await managed();
  const allow = () => true;
  const snapshot = await first.exportAccount(request, allow);
  const restarted = await managed();
  await assert.rejects(restarted.exportAccount(request, phase => phase === "INSPECT"), { code: "UNAUTHORIZED" });
  assert.deepEqual(await restarted.exportAccount(request, allow), snapshot);
  const moved = { code: "TRANSFER_CONFLICT" };
  await assert.rejects(first.exportAccount({ ...request, destination: digest("second") }, allow), moved);
  await assert.rejects(first.exportAccount({ ...request, sellerId: "other" }, allow), moved);
  await assert.rejects(restarted.claim(claim), moved);
  await assert.rejects(hosted.claim({ ...claim, resource: { ...resource, kind: "refresh", resourceId: "other" } }), moved);
  await assert.rejects(old.unblock({ expectedRevision: 2, evidence: digest("late") }), moved);
  await assert.rejects(old.commit({ expectedRevision: 2, cursor: "late" }), moved);
  await assert.rejects(seed(hosted, { ...scope, stream: "new" }), moved);
  const peer = { ...scope, workspaceId: "another" };
  const sibling = await seed(hosted, peer);
  await sibling.block({ expectedRevision: 1, reason: "TRANSFER" });
  await assert.rejects(first.exportAccount({ ...request, workspaceId: peer.workspaceId }, allow), moved);
  for (const patch of [{ environment: "PRODUCTION" }, { marketplace: "other" }, { sellerId: "seller.10" }]) {
    const fence = await restarted.claim({ ...claim, resource: { ...resource, ...patch } });
    await restarted.release(fence);
  }
  const neighbor = await restarted.claim({ ...claim, resource: { ...resource, sellerId: "other" } });
  await assert.rejects(restarted.scope(scope, neighbor).unblock({ expectedRevision: 2, evidence: digest("other") }), moved);
  await restarted.release(neighbor);
  assert.equal((await old.read()).cursor, "cursor-mine");
  assert.equal((await db.collection("progress_heads").countDocuments()), 2);
  assert.equal(JSON.stringify(snapshot).includes(request.destination), false);
});

test("racing destinations both reach release but only one can recover the snapshot", { timeout: 10000 }, async t => {
  const { hosted, managed } = await hostedStore(t);
  const old = await seed(hosted, scope);
  await old.block({ expectedRevision: 1, reason: "TRANSFER" });
  const a = await managed(), b = await managed();
  const other = { ...request, destination: digest("second") };
  const ready = Promise.withResolvers();
  let arrived = 0;
  async function allow(phase) {
    if (phase === "RELEASE") {
      if (++arrived === 2) ready.resolve();
      await ready.promise;
    }
    return true;
  }
  const attempts = await Promise.allSettled([a.exportAccount(request, allow), b.exportAccount(other, allow)]);
  assert.equal(arrived, 2);
  assert.equal(attempts.filter(x => x.status === "fulfilled").length, 1);
  const winner = attempts.findIndex(x => x.status === "fulfilled");
  assert.equal(attempts[1 - winner].reason.code, "TRANSFER_CONFLICT");
  const targets = [request, other];
  assert.deepEqual(await b.exportAccount(targets[winner], () => true), attempts[winner].value);
  await assert.rejects(a.exportAccount(targets[1 - winner], () => true), { code: "TRANSFER_CONFLICT" });
});

test("a transfer and a new seller lease or stream cannot both commit", { timeout: 20000 }, async t => {
  const { hosted, managed } = await hostedStore(t);
  const a = await managed();
  const b = await managed();
  for (const race of ["lease", "stream"]) {
    const owner = { ...scope, accountId: race };
    const old = await seed(hosted, owner);
    await old.block({ expectedRevision: 1, reason: "TRANSFER" });
    const target = { ...request, accountId: race, sellerId: race };
    const work = () => race === "lease"
      ? b.claim({ ...claim, resource: { ...resource, sellerId: race } })
      : seed(hosted, { ...owner, stream: "late" });
    let writer;
    const transfer = a.exportAccount(target, phase => {
      if (phase === "RELEASE") writer = Promise.allSettled([work()]);
      return true;
    });
    const [exported] = await Promise.allSettled([transfer]);
    const [started] = await writer;
    if (exported.status === "fulfilled") {
      assert.equal(started.status, "rejected");
      assert.equal(started.reason.code, "TRANSFER_CONFLICT");
      assert.deepEqual(await a.exportAccount(target, () => true), exported.value);
    } else {
      assert.equal(started.status, "fulfilled");
      assert.equal(exported.reason.code, race === "lease" ? "LEASE_HELD" : "SCOPE_CONFLICT");
      if (race === "lease") await b.release(started.value);
      await old.unblock({ expectedRevision: 2, evidence: digest(race) });
    }
  }
});

test("export rejects a changed snapshot or a missing half of the source record after release", async t => {
  const { hosted, managed, db } = await hostedStore(t);
  const old = await seed(hosted, scope);
  await old.block({ expectedRevision: 1, reason: "TRANSFER" });
  const a = await managed();
  const first = await a.exportAccount(request, () => true);
  const mappings = db.collection("progress_mappings");
  const original = first.partitions[0].mappings[0].remoteId;
  await mappings.updateOne({ remoteId: original }, { $set: { remoteId: "changed" } });
  await assert.rejects(a.exportAccount(request, () => true), { code: "TRANSFER_CONFLICT" });
  await mappings.updateOne({ remoteId: "changed" }, { $set: { remoteId: original } });
  assert.deepEqual(await a.exportAccount(request, () => true), first);
  const records = db.collection("progress_transfers");
  const rows = await records.find({}).toArray();
  assert.equal(rows.length, 2);
  assert.match(rows[0].binding, /^[0-9a-f]{64}$/);
  assert.equal(rows[1].binding, rows[0].binding);
  for (const row of rows) {
    await records.deleteOne({ _id: row._id });
    await assert.rejects(a.exportAccount(request, () => true), { code: "TRANSFER_CONFLICT" });
    await assert.rejects(a.claim(claim), { code: "TRANSFER_CONFLICT" });
    await assert.rejects(seed(hosted, { ...scope, stream: "extra" }), { code: "TRANSFER_CONFLICT" });
    await assert.rejects(old.unblock({ expectedRevision: 2, evidence: digest("old") }), { code: "TRANSFER_CONFLICT" });
    assert.equal(await records.countDocuments(), 1);
    await records.insertOne(row);
  }
});

test("an unfenced pending receipt started after a managed open stops the transfer until it is repaired offline", async t => {
  const { hosted, managed } = await hostedStore(t);
  const old = await seed(hosted, scope);
  const guarded = await managed();
  await old.begin(intent);
  await old.block({ expectedRevision: 2, reason: "TRANSFER" });
  const at = revision => ({ ...request, streams: [{ stream: scope.stream, expectedRevision: revision }] });
  await assert.rejects(guarded.exportAccount(at(3), () => true), { code: "INTENT_CONFLICT" },
    "A pending receipt without a lease intent was exported: the destination would inherit an effect nobody can attribute.");
  await old.commit({ expectedRevision: 3, outcomes: [{ operationId: intent.operationId, status: "SUCCEEDED" }] });
  const state = await old.read();
  assert.deepEqual([state.revision, state.mode, state.pending, state.cursor], [4, "BLOCKED", 0, "cursor-mine"],
    "The refused export must not reserve the account, and the repair settles the outcome without moving the cursor.");
  const reopened = await managed();
  await assert.rejects(reopened.exportAccount(at(3), () => true), { code: "REVISION_CONFLICT" });
  const [exported] = (await reopened.exportAccount(at(4), () => true)).partitions;
  assert.deepEqual([exported.revision, exported.cursor, exported.receipts.map(row => [row.operationId, row.status])],
    [4, "cursor-mine", [[intent.operationId, "SUCCEEDED"]]]);
});

test("an export refused at the final recheck reserves nothing and a later destination pins the seller", async t => {
  const { hosted, managed, db } = await hostedStore(t);
  const old = await seed(hosted, scope);
  await old.block({ expectedRevision: 1, reason: "TRANSFER" });
  const store = await managed();
  const allow = () => true;
  let late;
  await assert.rejects(store.exportAccount(request, async phase => {
    if (phase === "RELEASE") late = await store.claim(claim);
    return true;
  }), { code: "LEASE_HELD" });
  assert.deepEqual(await db.collection("progress_transfers").distinct("binding"), [null],
    "A refused export left a bound admission record: half a reservation locks the seller or account out with no snapshot released.");
  assert.equal((await store.renew(late, claim.ttlMs)).generation, late.generation,
    "The seller lease must stay renewable after a refused export.");
  await store.release(late);
  const other = { ...request, destination: digest("second") };
  const snapshot = await store.exportAccount(other, allow);
  assert.deepEqual(snapshot.partitions.map(row => [row.scope, row.revision]), [[scope, 2]]);
  const restarted = await managed();
  assert.deepEqual(await restarted.exportAccount(other, allow), snapshot);
  const moved = { code: "TRANSFER_CONFLICT" };
  await assert.rejects(restarted.exportAccount(request, allow), moved);
  await assert.rejects(restarted.renew(late, claim.ttlMs), moved);
});

test("release holds account, seller, heads and expired leases up to the same commit", async t => {
  const { hosted, managed, db, client } = await hostedStore(t);
  const old = await seed(hosted, scope);
  await old.block({ expectedRevision: 1, reason: "TRANSFER" });
  const a = await managed();
  const prior = await a.claim(claim);
  const leases = db.collection("progress_leases");
  await leases.updateOne({}, { $set: { expiresAt: new Date(0) } });
  const guards = db.collection("progress_transfers");
  const keys = await guards.distinct("_id");
  assert.equal(keys.length, 2);
  const conflicts = [];
  const commit = ClientSession.prototype.commitTransaction;
  let probe = false;
  t.mock.method(ClientSession.prototype, "commitTransaction", async function (...args) {
    if (probe) {
      probe = false;
      for (const [collection, filter, change] of [
        ...keys.map(_id => [guards, { _id }, { $set: { nonce: "f".repeat(32) } }]),
        [db.collection("progress_heads"), {}, { $inc: { revision: 1 } }],
        [leases, {}, { $inc: { writes: 1 } }],
      ]) {
        await client.withSession(async session => {
          session.startTransaction();
          try {
            await collection.updateOne(filter, change, { session });
            conflicts.push(null);
          } catch (error) {
            conflicts.push(error.code);
          } finally {
            await session.abortTransaction();
          }
        });
      }
    }
    return commit.apply(this, args);
  });
  const snapshot = await a.exportAccount(request, phase => {
    if (phase === "RELEASE") probe = true;
    return true;
  });
  assert.deepEqual(conflicts, [112, 112, 112, 112]);
  const retired = await leases.findOne({});
  assert.deepEqual([retired.owner, retired.expiresAt], [null, null]);
  await assert.rejects(a.scope({ ...scope, workspaceId: "another" }, prior).begin(intent), { code: "TRANSFER_CONFLICT" });
  assert.equal(snapshot.partitions[0].revision, 2);
});

for (const status of ["FAILED", "SUCCEEDED"]) test(`a stale attribution cannot block a different installation after ${status}`, async t => {
  const { hosted, managed, db } = await hostedStore(t);
  const old = await seed(hosted, scope);
  await old.block({ expectedRevision: 1, reason: "TRANSFER" });
  const b = await managed();
  const holder = await b.claim(claim);
  const peer = { ...scope, workspaceId: "neighbor" };
  await b.scope(peer, holder).begin(intent);
  await b.release(holder);
  await assert.rejects(b.exportAccount(request, () => true), { code: "INTENT_CONFLICT" });
  const k = JSON.stringify(Object.values(peer));
  await db.collection("progress_receipts").updateOne({ k }, { $set: {
    status, outcomeRevision: 2, result: { remoteId: null, code: null },
  } });
  await db.collection("progress_heads").updateOne({ _id: k }, { $set: { revision: 2, pending: 0 } });
  const out = await b.exportAccount(request, () => true);
  assert.deepEqual(out.partitions.map(row => row.scope), [scope]);
  assert.equal((await b.scope(peer).receipt(intent.operationId)).status, status);
});

test("first admission retries an insertion race without repeating policy callbacks", async t => {
  const { hosted, managed, db } = await hostedStore(t);
  const old = await seed(hosted, scope);
  await old.block({ expectedRevision: 1, reason: "TRANSFER" });
  const a = await managed();
  const original = Collection.prototype.findOneAndUpdate;
  let collision = false;
  t.mock.method(Collection.prototype, "findOneAndUpdate", async function (...args) {
    if (!collision && this.dbName === db.databaseName && this.collectionName === "progress_transfers") {
      collision = true;
      throw Object.assign(new Error("first use"), { code: 11000, keyPattern: { _id: 1 } });
    }
    return original.apply(this, args);
  });
  const phases = [];
  const snapshot = await a.exportAccount(request, phase => {
    phases.push(phase);
    return true;
  });
  assert.equal(collision, true);
  assert.deepEqual(phases, ["INSPECT", "RELEASE"]);
  assert.deepEqual(snapshot.partitions.map(p => p.scope), [scope]);
  await assert.rejects(a.claim(claim), { code: "TRANSFER_CONFLICT" });
});

test("a stale unbound row or head cannot override a surviving transfer decision", async t => {
  const { hosted, managed, db } = await hostedStore(t);
  const old = await seed(hosted, scope);
  await old.block({ expectedRevision: 1, reason: "TRANSFER" });
  const a = await managed();
  await a.release(await a.claim(claim));
  const records = db.collection("progress_transfers");
  const stale = await records.find({}).toArray();
  const heads = db.collection("progress_heads");
  const previous = await heads.findOne({});
  await a.exportAccount(request, () => true);
  assert.equal(stale.length, 2);
  for (const row of stale) {
    const current = await records.findOneAndReplace({ _id: row._id }, row);
    await assert.rejects(a.claim(claim), { code: "TRANSFER_CONFLICT" });
    await assert.rejects(seed(hosted, { ...scope, stream: "extra" }), { code: "TRANSFER_CONFLICT" });
    await records.replaceOne({ _id: row._id }, current);
  }
  const sealed = await records.find({}).toArray();
  for (const row of stale) await records.replaceOne({ _id: row._id }, row);
  await assert.rejects(old.unblock({ expectedRevision: 2, evidence: digest("old") }), { code: "TRANSFER_CONFLICT" });
  for (const row of sealed) await records.replaceOne({ _id: row._id }, row);
  await heads.replaceOne({ _id: previous._id }, previous);
  await assert.rejects(old.unblock({ expectedRevision: 2, evidence: digest("old") }), { code: "TRANSFER_CONFLICT" });
  await assert.rejects(a.exportAccount(request, () => true), { code: "TRANSFER_CONFLICT" });
});
