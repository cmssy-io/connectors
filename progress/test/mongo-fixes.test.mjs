import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { after, test } from "node:test";
import { Collection, MongoClient } from "mongodb";
import { openMongoProgressStore } from "../src/index.mjs";

const client = new MongoClient("mongodb://127.0.0.1:27318/?directConnection=true", { serverSelectionTimeoutMS: 5000 });
const scope = { workspaceId: "ws-1", integrationId: "int-1", environment: "SANDBOX", accountId: "acct-1", stream: "orders" };
const intent = { operationId: "op-1", fingerprint: "a".repeat(64), kind: "offer.publish" };
after(() => client.close());

async function fresh(t) {
  const dbName = `progress_test_${randomBytes(8).toString("hex")}`;
  const db = client.db(dbName);
  assert.deepEqual(await db.listCollections({}, { nameOnly: true }).toArray(), [], "Refusing to reuse an existing test database.");
  t.after(() => db.dropDatabase());
  const store = await openMongoProgressStore({ client, dbName });
  return { db, store, part: store.scope(scope) };
}

test("a rejected first write leaves the store eligible for restore", async (t) => {
  const { store, part } = await fresh(t);
  const empty = await store.snapshot();
  await assert.rejects(part.commit({ expectedRevision: 1, cursor: "evt-1" }), { code: "REVISION_CONFLICT" });
  await assert.rejects(part.unblock({ expectedRevision: 0, evidence: "a".repeat(64) }), { code: "MODE_CONFLICT" });
  assert.deepEqual(await store.snapshot(), empty, "A failed precondition must roll back head creation.");
  await store.restore(empty);
  assert.equal((await part.read()).mode, "BLOCKED", "An empty restore must still block unseen scopes.");
  await assert.rejects(part.begin(intent), { code: "BLOCKED" });
  assert.deepEqual((await store.snapshot()).partitions, [], "A refused begin must leave no head in the restored store.");
});

// Commit a real restore at a deterministic point in the caller's transaction.
function restoreAfterMiss(t, db, collection, store, backup) {
  let armed = true;
  const findOne = Collection.prototype.findOne;
  t.mock.method(Collection.prototype, "findOne", async function (...args) {
    const row = await findOne.apply(this, args);
    if (armed && this.dbName === db.databaseName && this.collectionName === collection && !row) {
      armed = false;
      await store.restore(backup);
    }
    return row;
  });
}

test("a concurrent restore wins over an uncommitted first write", async (t) => {
  const { db, store, part } = await fresh(t);
  const empty = await store.snapshot();
  restoreAfterMiss(t, db, "progress_meta", store, empty);
  await assert.rejects(part.begin(intent), { code: "BLOCKED" }, "A losing writer must retry against the restored origin.");
  assert.equal((await part.read()).mode, "BLOCKED", "The losing transaction must not publish a fresh head.");
  assert.deepEqual(await part.pending(), [], "A losing intent must never become dispatchable.");
});

test("read sees one snapshot even when restore commits between head and origin lookups", async (t) => {
  const source = await fresh(t);
  await source.part.commit({ expectedRevision: 0, cursor: "evt-1" });
  const backup = await source.store.snapshot();
  const { store, part, db } = await fresh(t);
  const before = await part.read();
  restoreAfterMiss(t, db, "progress_heads", store, backup);
  assert.deepEqual(await part.read(), before, "A missing head and a restored origin would fabricate a blocked revision zero.");
  const after = await part.read();
  assert.deepEqual([after.mode, after.revision, after.cursor], ["BLOCKED", 1, "evt-1"], "The next read must see the complete restored state.");
});

test("restore pins the validated digest and generation across all scopes", async (t) => {
  const source = await fresh(t);
  await source.part.commit({ expectedRevision: 0, cursor: "evt-1" });
  const backup = await source.store.snapshot();
  const { db, store, part } = await fresh(t);
  const digest = backup.digest;
  const restoring = store.restore(backup);
  backup.digest = "b".repeat(64);
  await restoring;
  const meta = await db.collection("progress_meta").findOne({ _id: "store" });
  assert.equal(meta.snapshotDigest, digest, "The restore record must identify the verified backup even if the caller mutates it.");
  assert.match(meta.restoreId, /^[0-9a-f]{32}$/, "Each restore needs its own generation.");
  const unseen = store.scope({ ...scope, stream: "stock" });
  assert.deepEqual([(await part.read()).restoreId, (await unseen.read()).restoreId], [meta.restoreId, meta.restoreId], "An unseen scope must inherit the same generation.");
  await unseen.unblock({ expectedRevision: 0, restoreId: meta.restoreId, evidence: "c".repeat(64) });
  assert.equal((await unseen.read()).restoreId, meta.restoreId, "Unblocking must preserve the generation on the new head.");
});

test("a head cannot be used or exported under a different scope", async (t) => {
  const { db, store, part } = await fresh(t);
  await part.begin(intent);
  await db.collection("progress_heads").updateOne({}, { $set: { "scope.workspaceId": "ws-2" } });
  await assert.rejects(store.snapshot(), { code: "SNAPSHOT_INVALID" }, "Resealing under the altered workspace would transfer ownership of the receipts.");
  await assert.rejects(part.read(), { code: "STORE_INVALID" });
  await assert.rejects(part.receipt(intent.operationId), { code: "STORE_INVALID" });
  await assert.rejects(part.pending(), { code: "STORE_INVALID" });
  await assert.rejects(part.mapping("sku"), { code: "STORE_INVALID" });
  await assert.rejects(part.begin(intent), { code: "STORE_INVALID" });
});

for (const collection of ["progress_receipts", "progress_mappings"])
  test(`snapshot refuses orphan rows in ${collection}`, async (t) => {
    const { db, store, part } = await fresh(t);
    if (collection === "progress_receipts") await part.begin(intent);
    else await part.commit({ expectedRevision: 0, mappings: [{ localId: "sku", remoteId: "offer" }] });
    await db.collection("progress_heads").deleteOne({});
    await assert.rejects(store.snapshot(), { code: "SNAPSHOT_INVALID" }, "An orphan omitted from a backup would disappear after restore.");
  });

test("a malformed pending count cannot be sealed as a valid backup", async (t) => {
  const { db, store, part } = await fresh(t);
  await part.begin(intent);
  await db.collection("progress_heads").updateOne({}, { $set: { pending: 0 } });
  await assert.rejects(part.commit({ expectedRevision: 1, cursor: "next" }), { code: "STORE_INVALID" });
  await assert.rejects(store.snapshot(), { code: "SNAPSHOT_INVALID" }, "The backup must pass restore validation before it can leave the store.");
});

test("a unique remote key collision rolls back an entire mapping swap", async (t) => {
  const { part, store } = await fresh(t);
  await part.commit({ expectedRevision: 0, mappings: [{ localId: "a", remoteId: "1" }, { localId: "b", remoteId: "2" }] });
  const before = await store.snapshot();
  await assert.rejects(part.commit({ expectedRevision: 1, cursor: "evt-2", mappings: [{ localId: "a", remoteId: "2" }, { localId: "b", remoteId: "1" }] }), { code: "MAPPING_CONFLICT" });
  assert.deepEqual(await store.snapshot(), before, "A refused swap must preserve both bindings, the cursor and the revision.");
});

test("pending lookup has an ordered status index", async (t) => {
  const { db } = await fresh(t);
  const indexes = await db.collection("progress_receipts").indexes();
  assert.ok(indexes.some(({ key }) => JSON.stringify(key) === '{"k":1,"status":1,"operationId":1}'), "Scanning completed receipts to find pending work grows with the entire history.");
});

test("metadata cannot lose its restore generation or invent one on a fresh store", async (t) => {
  const { db, store } = await fresh(t);
  await store.restore(await store.snapshot());
  const meta = db.collection("progress_meta");
  await assert.rejects(meta.updateOne({}, { $set: { restoreId: null } }), { code: 121 }, "A missing generation would let stale writers reopen unseen scopes.");
  await assert.rejects(meta.updateOne({}, { $set: { origin: "FRESH", snapshotDigest: null } }), { code: 121 }, "Fresh metadata must never carry an earlier restore generation.");
});

test("restore rejects stale authority even if one head is corrupted", async (t) => {
  const { store, part, db } = await fresh(t);
  await store.restore(await store.snapshot());
  const { restoreId } = await part.read();
  await part.unblock({ restoreId, expectedRevision: 0, evidence: "a".repeat(64) });
  await part.block({ restoreId, expectedRevision: 1, reason: "TRANSFER" });
  await db.collection("progress_heads").updateOne({}, { $set: { restoreId: null } });
  await assert.rejects(part.unblock({ expectedRevision: 2, evidence: "a".repeat(64) }), { code: "STORE_INVALID" });
  await assert.rejects(store.snapshot(), { code: "SNAPSHOT_INVALID" });
});

test("rejects a dynamic proof before writing", async (t) => {
  const { part } = await fresh(t);
  await part.block({ expectedRevision: 0, reason: "OPERATOR" });
  let first = true;
  await assert.rejects(part.unblock({ expectedRevision: 1, get evidence() {
    if (!first) return null;
    first = false;
    return "a".repeat(64);
  } }), { code: "INVALID" });
  assert.equal((await part.read()).mode, "BLOCKED");
});

test("restore refuses a store with rows even if its metadata was lost", async (t) => {
  const { store, part, db } = await fresh(t);
  const blank = await store.snapshot();
  await part.begin(intent);
  await db.collection("progress_meta").deleteOne({ _id: "store" });
  await assert.rejects(store.restore(blank), { code: "NOT_EMPTY" });
});

test("restore reserves enough revisions to settle pending work and reopen", async (t) => {
  const { sealSnapshot, MAX_INT } = await import("../src/contract.mjs");
  const { store, part } = await fresh(t);
  await part.begin(intent);
  const { partitions } = await store.snapshot();
  partitions[0].revision = MAX_INT - 2;
  const target = await fresh(t);
  await assert.rejects(target.store.restore(sealSnapshot(partitions)), { code: "SNAPSHOT_INVALID" });
  assert.equal((await target.part.read()).mode, "ACTIVE");
});
