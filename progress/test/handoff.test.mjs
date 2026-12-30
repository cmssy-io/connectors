import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { MongoClient } from "mongodb";
import { openMongoProgressStore } from "../src/mongo.mjs";
import { openSqliteProgressStore } from "../src/sqlite.mjs";

const scope = {
  workspaceId: "workspace", integrationId: "installation", environment: "SANDBOX",
  accountId: "account", stream: "listings",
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
