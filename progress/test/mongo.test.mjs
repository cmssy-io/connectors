import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { after, describe, test } from "node:test";
import { MongoClient, ObjectId } from "mongodb";
import { progressStoreConformance } from "../conformance/suite.mjs";
import { openMongoProgressStore } from "../src/index.mjs";

// Pinned on purpose: these tests may only ever touch new random databases on the local replica.
const URL = "mongodb://127.0.0.1:27318/?directConnection=true";
const client = new MongoClient(URL, { serverSelectionTimeoutMS: 5000 });
const created = [];

async function freshDb() {
  const dbName = `progress_test_${randomBytes(8).toString("hex")}`;
  const existing = await client.db(dbName).listCollections({}, { nameOnly: true }).toArray();
  assert.deepEqual(existing, [], "The random test database already exists; refusing to reuse it.");
  created.push(dbName);
  return dbName;
}

after(async () => {
  for (const dbName of created) await client.db(dbName).dropDatabase();
  await client.close();
});

progressStoreConformance({ name: "mongodb", create: async () => openMongoProgressStore({ client, dbName: await freshDb() }) });

describe("mongodb storage", () => {
  const scope = { workspaceId: "ws_1", integrationId: "int_1", environment: "SANDBOX", accountId: "acct_1", stream: "orders" };
  const fingerprint = createHash("sha256").update("op-1").digest("hex");
  const k = JSON.stringify(Object.values(scope));
  const head = { _id: k, scope, restoreId: null, revision: 0, mode: "ACTIVE", blockReason: null, evidence: null, pending: 0, cursor: null, cycle: null };
  const receipt = { _id: new ObjectId(), k, operationId: "op-9", fingerprint, kind: "offer.publish", status: "PENDING", result: null, intentRevision: 1, outcomeRevision: null };

  test("the database refuses documents outside the whitelist, whoever writes them", async () => {
    const dbName = await freshDb();
    await openMongoProgressStore({ client, dbName });
    const db = client.db(dbName);
    const names = (await db.listCollections({}, { nameOnly: true }).toArray()).map((entry) => entry.name).sort();
    assert.deepEqual(names, ["progress_heads", "progress_lease_intents", "progress_leases", "progress_mappings", "progress_meta", "progress_receipts", "progress_transfers"], "The store must own exactly these collections; a new one needs its own validator and a snapshot decision (leases are left out of the snapshot on purpose).");
    const valid = {
      progress_meta: { _id: "store", version: 1, origin: "FRESH", restoreId: null, snapshotDigest: null },
      progress_heads: head,
      progress_transfers: { _id: "seller", nonce: "b".repeat(32), binding: fingerprint, peer: "account" },
      progress_receipts: receipt,
      progress_mappings: { _id: new ObjectId(), k, localId: "sku-1", remoteId: "offer-1" },
    };
    const refused = [
      ["progress_meta", { ...valid.progress_meta, connectionString: "x" }],
      ["progress_transfers", { ...valid.progress_transfers, binding: "raw destination" }],
      ["progress_transfers", { ...valid.progress_transfers, credentials: "unused" }],
      ["progress_heads", { ...head, accessToken: "x" }],
      ["progress_heads", { ...head, cursor: "evt 1" }],
      ["progress_heads", { ...head, scope: { ...scope, environment: "STAGING" } }],
      ["progress_receipts", { ...receipt, payload: { buyer: "Jan" } }],
      ["progress_receipts", { ...receipt, fingerprint: "raw request body" }],
      ["progress_receipts", { ...receipt, result: { remoteId: null, code: null, message: "remote text" } }],
      ["progress_mappings", { ...valid.progress_mappings, refreshToken: "x" }],
    ];
    for (const [name, doc] of refused)
      await assert.rejects(db.collection(name).insertOne(doc), (error) => {
        assert.equal(error.code, 121, `${name} accepted a document outside its whitelist; the collection validator is the last line keeping secrets out of backups.`);
        return true;
      });
    for (const [name, doc] of Object.entries(valid))
      assert.equal((await db.collection(name).insertOne(doc)).acknowledged, true, `${name} refused a document inside its whitelist, so the refusals above prove nothing.`);
    await assert.rejects(db.collection("progress_receipts").insertOne({ ...receipt, _id: new ObjectId() }), (error) => {
      assert.equal(error.code, 11000, "Two receipts for one operation in one partition must be impossible at storage level.");
      return true;
    });
  });

  test("reopening a database keeps its progress", async () => {
    const dbName = await freshDb();
    const first = await openMongoProgressStore({ client, dbName });
    await first.scope(scope).begin({ operationId: "op-1", fingerprint, kind: "offer.publish" });
    const again = await openMongoProgressStore({ client, dbName });
    assert.deepEqual(await again.scope(scope).pending(), [{ operationId: "op-1", fingerprint, kind: "offer.publish", status: "PENDING", result: null, intentRevision: 1, outcomeRevision: null }], "A reopened store must see the intents written before, or a restart would lose in-flight work.");
  });
});
