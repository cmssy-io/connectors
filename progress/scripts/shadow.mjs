// QA only. No account inputs, credentials, provider calls or enforcement.
// Observe real dispatches; record decisions for *offline* server comparison.
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";
import { MongoClient } from "mongodb";
import { createFakeCmssy } from "../../runtime/fake-cmssy.mjs";
import { createRuntimeWorker } from "../../runtime/index.mjs";
import { openPriorityQueue } from "../src/priority.mjs";

export async function rehearse() {
  const client = new MongoClient("mongodb://127.0.0.1:27318/?directConnection=true", { serverSelectionTimeoutMS: 5000 });
  const dbName = "progress_test_" + randomBytes(16).toString("hex");
  const db = client.db(dbName);
  try {
    assert.deepEqual(await db.listCollections({}, { nameOnly: true }).toArray(), [], "Refusing to reuse a database.");
    try {
      return await exercise(client, dbName);
    } finally {
      await db.dropDatabase();
    }
  } finally {
    await client.close();
  }
}

async function exercise(client, dbName) {
  let ms = Date.UTC(2026, 0, 1);
  const now = () => ms;
  const stamp = () => new Date(ms).toISOString();
  const ids = { organizationId: "1".repeat(24), workspaceId: "2".repeat(24), integrationId: "3".repeat(24) };
  const cmssy = createFakeCmssy({ ...ids, hostingMode: "MANAGED", now });
  const { fingerprint, operator } = cmssy;
  const checkpoints = [], events = [], decisions = [], timeline = [];
  function emit(type, payload) {
    events.push({ v: 1, type, ...ids, fingerprint, sequence: events.length + 1, observedAt: stamp(), ...payload });
    timeline.push({ at: stamp(), event: events.length - 1 });
  }
  const listing = "case";
  // Stable fixture ids let the consumer compare a captured trace byte-for-byte.
  const stock = { stream: "INVENTORY", id: "00000000-0000-4000-8000-000000000001", listing, revision: 1, zero: true };
  const withdraw = { ...stock, revision: 2, id: "00000000-0000-4000-8000-000000000002" };
  const commandId = withdraw.id;
  const seller = { visible: true, available: 1 };
  const inspectSeller = () => seller.visible ? (seller.available ? "ACTIVE" : "ZERO") : "WITHDRAWN";
  const report = () => emit("REPORT", {
    snapshot: { readId: `scan-${events.length}`, complete: true, consistent: true, pages: 1,
      listings: [{ id: listing, visibility: inspectSeller() }] },
    legacyActive: Number(seller.available > 0),
  });
  const readback = () => emit("READBACK", {
    commandId, complete: true, consistent: true, visibleActive: Number(seller.visible),
  });
  let proof = null;
  const open = () => openPriorityQueue({ client, dbName, now, random: () => 0.5,
    verifyResolution: async input => input.fingerprint === fingerprint && input.item.id === commandId ? proof : null,
  });
  let queue = await open();
  await queue.register(fingerprint);
  const boot = async () => {
    const runner = createRuntimeWorker({ execute: cmssy.execute, fingerprint, now });
    await runner.claim();
    return runner;
  };
  let worker = await boot();
  const checkpoint = async (label, item) => {
    const { state } = await queue.inspect(fingerprint, item.stream, item.id);
    checkpoints.push([label, state, decisions.length]);
  };
  let attempts = 0;
  let sentAt;
  const batch = started => emit("BATCH", { items: 1, unitsUsed: 1, ackMs: ms - started, durationMs: ms - started });
  const step = () => queue.step({
    workerFor: key => key === fingerprint ? worker : null,
    check: () => ({ result: "SUCCESS", changed: false, backlog: 0 }),
    async deliver({ item }) {
      const isStock = item.id === stock.id;
      const operation = isStock ? { kind: "STOCK_CHANGE", before: seller.available, after: 0 } : { kind: "WITHDRAWAL" };
      decisions.push({ organizationId: ids.organizationId, integrationId: ids.integrationId,
        operationId: item.id, ...operation, actual: "SENT" });
      timeline.push({ at: stamp(), decision: decisions.length - 1 });
      sentAt = ms;
      if (!isStock) throw new Error("synthetic transport loss after dispatch");
      if (++attempts === 1) return { result: "UNAVAILABLE", changed: false, retryAfterMs: 120000 };
      seller.available = 0;
      ms += 250;
      batch(sentAt);
      return { result: "SUCCESS", changed: true };
    },
  });
  await queue.enqueue(fingerprint, stock);
  await step();
  assert.equal(operator.runtime().status, "PAUSED");
  await checkpoint("paused", stock);
  operator.request({ fingerprint, expectedVersion: operator.runtime().version, requestId: randomUUID(),
    action: "RESUME", streams: ["INVENTORY"] });
  ms = (await queue.status(fingerprint)).dueAt;
  // A full synthetic read after consent. No shadow data passes back to the dispatcher.
  await worker.poll();
  assert.equal(worker.state().view.desired, "RUNNING");
  report();
  await step();
  await checkpoint("backoff", stock);
  const retryAt = ms + 120000;
  assert.equal((await queue.status(fingerprint)).retryAt, retryAt);

  // The fake worker lease expires during the outage. Reopen the real Mongo queue.
  ms = retryAt - 1;
  queue = await open();
  worker = await boot();
  assert.equal(await queue.enqueue(fingerprint, stock), false);
  await step();
  await checkpoint("restarted", stock);
  ms = retryAt;
  await step();
  await checkpoint("accepted", stock);
  report();
  await queue.enqueue(fingerprint, withdraw);
  await step();
  await checkpoint("lost", withdraw);
  ms += 6000;
  emit("COMMAND_ACK", { commandId, count: 1 });
  batch(sentAt);
  ms++;
  readback();
  const settle = () => queue.resolve(fingerprint, withdraw.stream, commandId);
  await assert.rejects(settle, { code: "PROOF_REQUIRED" });
  await checkpoint("late", withdraw);
  // Only the fake provider changes visibility. A late ACK or stock=0 cannot release the queue.
  seller.visible = false;
  ms++;
  readback();
  if (inspectSeller() === "WITHDRAWN") proof = "APPLIED";
  await settle();
  await checkpoint("verified", withdraw);
  report();
  return { ids, fingerprint, events, decisions, timeline, checkpoints };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  console.log(JSON.stringify(await rehearse()));
