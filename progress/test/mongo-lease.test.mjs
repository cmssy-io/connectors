import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { after, test } from "node:test";
import { Collection, Long, MongoClient, ObjectId } from "mongodb";
import { leaseConformance } from "../conformance/lease.mjs";
import { openMongoProgressStore } from "../src/index.mjs";
import { resolutionDigest, resolveEffect, runEffect } from "../src/recovery.mjs";

// Pinned on purpose: these tests may only ever touch new random databases on the local replica.
const client = new MongoClient("mongodb://127.0.0.1:27318/?directConnection=true", { serverSelectionTimeoutMS: 5000 });
const names = new Map();
after(async () => {
  for (const dbName of new Set(names.values())) await client.db(dbName).dropDatabase();
  await client.close();
});

async function open(dbName, options) {
  const store = await openMongoProgressStore({ client, dbName, ...options });
  names.set(store, dbName);
  return store;
}
async function fresh(options) {
  const dbName = `progress_test_${randomBytes(8).toString("hex")}`;
  assert.deepEqual(await client.db(dbName).listCollections({}, { nameOnly: true }).toArray(), [], "Refusing to reuse an existing test database.");
  return open(dbName, options);
}
const dbOf = (store) => client.db(names.get(store));

leaseConformance({ name: "mongodb", create: fresh, reopen: (store, options) => open(names.get(store), options) });

const RESOURCE = { marketplace: "allegro", environment: "SANDBOX", sellerId: "seller-1", kind: "seller", resourceId: "seller-1" };
const KEY = JSON.stringify(Object.values(RESOURCE));
const SCOPE = { workspaceId: "ws-1", integrationId: "int-1", environment: "SANDBOX", accountId: "acct-1", stream: "orders" };
const intent = (operationId) => ({ operationId, fingerprint: "a".repeat(64), kind: "offer.publish" });
const claim = (store, owner) => store.claim({ resource: RESOURCE, owner, ttlMs: 60000 });

test("a guarded write holds the lease document until it commits, so a takeover cannot interleave", async (t) => {
  const store = await fresh();
  const leases = dbOf(store).collection("progress_leases");
  const fence = await claim(store, "w-1");
  const updateOne = Collection.prototype.updateOne;
  let probe;
  // Fires inside the writer's transaction, after the lease check and before its commit.
  t.mock.method(Collection.prototype, "updateOne", async function (...args) {
    if (!probe && this.dbName === leases.dbName && this.collectionName === "progress_heads")
      probe = client.withSession(async (session) => {
        session.startTransaction();
        const taken = await updateOne.call(leases, { _id: KEY }, { $set: { owner: null, expiresAt: null } }, { session }).then(() => null, (error) => error);
        await session.abortTransaction();
        return taken;
      });
    await probe;
    return updateOne.apply(this, args);
  });
  assert.equal((await store.scope(SCOPE, fence).begin(intent("op-1"))).created, true);
  assert.equal((await probe)?.code, 112, "Another transaction changed the lease while a guarded write was open on it; the lease check and the write are not one atomic step.");
});

test("the database refuses lease documents outside the whitelist, whoever writes them", async () => {
  const store = await fresh();
  const db = dbOf(store);
  const list = (await db.listCollections({}, { nameOnly: true }).toArray()).map((entry) => entry.name).sort();
  assert.deepEqual(list, ["progress_heads", "progress_lease_intents", "progress_leases", "progress_mappings", "progress_meta", "progress_receipts", "progress_transfers"]);
  const lease = { _id: KEY, resource: RESOURCE, epoch: "c".repeat(32), generation: 1, owner: "w-1", expiresAt: new Date(), writes: Long.fromNumber(0) };
  const entry = { _id: new ObjectId(), k: JSON.stringify(Object.values(SCOPE)), operationId: "op-1", r: KEY, generation: 1 };
  const refused = [
    ["progress_leases", { ...lease, token: "x" }],
    ["progress_leases", { ...lease, resource: { ...RESOURCE, environment: "STAGING" } }],
    ["progress_leases", { ...lease, resource: { ...RESOURCE, note: "x" } }],
    ["progress_leases", { ...lease, epoch: "not an epoch" }],
    ["progress_leases", { ...lease, generation: 0 }],
    ["progress_leases", { ...lease, owner: "has space" }],
    ["progress_leases", { ...lease, expiresAt: "tomorrow" }],
    ["progress_lease_intents", { ...entry, payload: { buyer: "Jan" } }],
    ["progress_lease_intents", { ...entry, operationId: "op 1" }],
    ["progress_lease_intents", { ...entry, generation: -1 }],
  ];
  for (const [name, doc] of refused)
    await assert.rejects(db.collection(name).insertOne(doc), (error) => {
      assert.equal(error.code, 121, `${name} accepted ${JSON.stringify(doc)}`);
      return true;
    });
  for (const [name, doc] of [["progress_leases", lease], ["progress_lease_intents", entry]])
    assert.equal((await db.collection(name).insertOne(doc)).acknowledged, true, `${name} refused a document inside its whitelist, so the refusals above prove nothing.`);
  await assert.rejects(db.collection("progress_lease_intents").insertOne({ ...entry, _id: new ObjectId(), r: "other" }), { code: 11000 }, "One operation must be attributed to one lease only.");
});

test("an intent settled by a writer that predates leases does not block the next holder", async () => {
  const store = await fresh();
  const db = dbOf(store);
  const old = await claim(store, "w-1");
  await store.scope(SCOPE, old).begin(intent("op-1"));
  await store.release(old);
  const fence = await claim(store, "w-2");
  const next = store.scope({ ...SCOPE, stream: "stock" }, fence);
  await assert.rejects(next.begin(intent("op-2")), { code: "INTENT_CONFLICT" }, "The control: the pending intent must block before the old writer settles it.");
  // The released package resolves the receipt and knows nothing of progress_lease_intents.
  await db.collection("progress_receipts").updateOne({ operationId: "op-1" }, { $set: { status: "FAILED", result: { remoteId: null, code: null }, outcomeRevision: 2 } });
  await db.collection("progress_heads").updateOne({}, { $set: { revision: 2, pending: 0 } });
  assert.deepEqual(await store.unresolved(fence), [], "A settled receipt is not unresolved, whatever the ledger still says.");
  assert.equal((await next.begin(intent("op-2"))).created, true, "A ledger entry whose receipt is settled must not block forever.");
  assert.equal(await db.collection("progress_lease_intents").countDocuments({ operationId: "op-1" }), 0, "The stale entry must be dropped once seen, or every later write rescans it.");
});

test("inherited intents are joined to pending receipts without one round trip per operation", async (t) => {
  const store = await fresh();
  const first = await claim(store, "w-1");
  const part = store.scope(SCOPE, first);
  for (const id of ["op-1", "op-2", "op-3"]) await part.begin(intent(id));
  await store.release(first);
  const next = await claim(store, "w-2");
  const findOne = t.mock.method(Collection.prototype, "findOne");
  assert.deepEqual((await store.unresolved(next)).map(row => row.operationId), ["op-1", "op-2", "op-3"]);
  assert.equal(findOne.mock.calls.filter(call => call.this.collectionName === "progress_leases").length, 1,
    "The probe must observe the initial lease check before counting receipt reads.");
  const reads = findOne.mock.calls.filter(call => call.this.collectionName === "progress_receipts");
  assert.equal(reads.length, 0, "One read per receipt can exhaust the transaction timeout during recovery.");
});

test("an exhausted generation refuses new claims instead of wrapping", async () => {
  const store = await fresh();
  await store.release(await claim(store, "w-1"));
  await dbOf(store).collection("progress_leases").updateOne({ _id: KEY }, { $set: { generation: 2147483647 } });
  await assert.rejects(claim(store, "w-2"), { code: "LEASE_LIMIT" }, "A wrapped generation would let an ancient fence match again.");
});

test("reopening Mongo after an accepted write cannot release a stock resource on a bare zero", async () => {
  const store = await fresh({ requireLease: true });
  const scope = { ...SCOPE, stream: "inventory" };
  const resource = { ...RESOURCE, kind: "offer", resourceId: "offer-1" };
  const approvalFingerprint = "b".repeat(64);
  const effect = { ...intent("write-1"), kind: "stock.set", scope, resource, cursor: "after-1" };
  const options = {
    store, effect, owner: "worker-a", ttlMs: 30000, approvalFingerprint,
    authorize: () => ({ allowed: true, approvalFingerprint, scope, resource }),
  };
  const remote = [];
  const dispatch = (request) => {
    remote.push({ ...request, status: "SUCCEEDED", receiptId: "receipt-1" });
    throw new Error("reply lost");
  };
  assert.equal((await runEffect({ ...options, dispatch })).status, "UNKNOWN");
  const next = await open(names.get(store), { requireLease: true });
  const retry = { ...options, store: next, owner: "worker-b", dispatch };
  const reads = [];
  assert.equal((await runEffect({ ...retry, readback(request) { reads.push(request); return { quantity: 0 }; } })).status, "UNKNOWN");
  const { cursor, ...expected } = effect;
  assert.deepEqual(reads, [expected]);
  assert.equal((await next.scope(scope).read()).pending, 1);
  assert.equal((await next.scope(scope).read()).cursor, null, "an ambiguous reading cannot move the cursor");
  await assert.rejects(runEffect({
    ...retry, effect: { ...effect, operationId: "write-2", cursor: "after-2" },
  }), { code: "INTENT_CONFLICT" });
  const recovered = await runEffect({ ...retry, readback: () => remote[0] });
  assert.equal(recovered.status, "SUCCEEDED");
  assert.equal(recovered.result.remoteId, "receipt-1");
  assert.equal((await store.scope(scope).read()).cursor, "after-1");
  assert.deepEqual(await runEffect(retry), recovered, "redelivery reads the durable receipt");
  assert.equal(remote.length, 1, "neither restart nor the competing write may dispatch again");
});

test("Mongo persists one operator resolution across restarts and revocation", async () => {
  const store = await fresh({ requireLease: true });
  const request = { ...intent("order-1"), kind: "order.import", scope: SCOPE, resource: RESOURCE };
  const effect = { ...request, cursor: "after-1" };
  const approvalFingerprint = "b".repeat(64);
  const grant = { allowed: true, operation: "effect.resolve", actor: "op-2", evidenceDigest: "c".repeat(64), ...request };
  const entry = { ...request, actor: grant.actor, evidenceDigest: grant.evidenceDigest, receiptId: "order-42", status: "SUCCEEDED" };
  const worker = {
    store, effect, approvalFingerprint, owner: "worker", ttlMs: 30000,
    authorize: () => ({ allowed: true, approvalFingerprint, scope: SCOPE, resource: RESOURCE }),
  };
  let sends = 0;
  let reads = 0;
  const dispatch = () => { sends++; return null; };
  assert.equal((await runEffect({ ...worker, dispatch })).status, "UNKNOWN");
  const operator = {
    ...worker, owner: "console", actor: grant.actor, evidenceDigest: grant.evidenceDigest,
    authorizeOperator: () => grant, evidence() { reads++; return entry; },
  };
  await assert.rejects(resolveEffect({
    ...operator, authorizeOperator: phase => phase === "SETTLE" ? { ...grant, allowed: false } : grant,
  }), { code: "UNAUTHORIZED" });
  const part = store.scope(SCOPE);
  assert.equal((await part.read()).cursor, null);
  assert.equal((await part.receipt(request.operationId)).status, "PENDING");
  const settled = await resolveEffect(operator);
  assert.deepEqual(settled.result, { code: "OPERATOR", remoteId: resolutionDigest({ ...entry, effect }) });
  const reopened = await open(names.get(store), { requireLease: true });
  await assert.rejects(resolveEffect({
    ...operator, store: reopened, authorizeOperator: () => ({ ...grant, allowed: false }),
  }), { code: "UNAUTHORIZED" });
  assert.deepEqual(await runEffect({ ...worker, store: reopened, dispatch }), settled);
  assert.equal((await reopened.scope(SCOPE).read()).cursor, "after-1");
  assert.deepEqual([sends, reads], [1, 2]);
});
