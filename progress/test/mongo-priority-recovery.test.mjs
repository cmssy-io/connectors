import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { after, test } from "node:test";
import { MongoClient } from "mongodb";
import { createFakeCmssy } from "../../runtime/fake-cmssy.mjs";
import { createRuntimeWorker } from "../../runtime/index.mjs";
import { openPriorityQueue } from "../src/priority.mjs";

const client = new MongoClient("mongodb://127.0.0.1:27318/?directConnection=true", { serverSelectionTimeoutMS: 5000 });
after(() => client.close());
const success = { result: "SUCCESS", changed: true };
const quiet = { ...success, changed: false, backlog: 0 };
async function setup(t, verifyResolution) {
  const dbName = "progress_test_" + randomBytes(16).toString("hex");
  const db = client.db(dbName);
  assert.deepEqual(await db.listCollections().toArray(), []);
  t.after(() => db.dropDatabase());
  const clock = { ms: 100000 };
  const now = () => clock.ms;
  const cmssy = createFakeCmssy({ now });
  const fingerprint = cmssy.fingerprint;
  const q = await openPriorityQueue({ client, dbName, verifyResolution, now, random: () => 0.5 });
  await q.register(fingerprint);
  const worker = createRuntimeWorker({ execute: cmssy.execute, fingerprint, now });
  await worker.claim();
  cmssy.operator.request({ fingerprint, expectedVersion: 0, requestId: randomUUID(),
    action: "RESUME", streams: ["LISTINGS", "INVENTORY", "ORDERS"] });
  const calls = [];
  const step = deliver => q.step({ workerFor: () => worker, check({ stream }) {
    calls.push("read-" + stream);
    return quiet;
  }, deliver({ item }) { calls.push(item.id); return deliver(item); } });
  await step(() => assert.fail());
  calls.length = 0;
  return { q, calls, clock, step, fingerprint, worker, push: item => q.enqueue(fingerprint, item) };
}

test("a sale and zero precede a listing even when LISTINGS was enabled first", async t => {
  const { step, calls, push } = await setup(t);
  await push({ stream: "LISTINGS", id: "title", listing: "a", revision: 1, zero: false });
  await push({ stream: "INVENTORY", id: "empty", listing: "a", revision: 1, zero: true });
  await push({ stream: "ORDERS", id: "sale" });
  await step(() => success);
  assert.deepEqual(calls, ["sale", "empty", "title"]);
});

test("after three outages only one probe runs before normal work resumes", async t => {
  const { step, calls, clock, q, push, fingerprint, worker } = await setup(t);
  await push({ stream: "ORDERS", id: "sale" });
  for (let i = 0; i < 3; i++) {
    await step(() => ({ result: "UNAVAILABLE", changed: false }));
    const due = (await q.status(fingerprint)).retryAt;
    assert.ok(due - clock.ms >= (i === 2 ? 60000 : 1000));
    while (due - clock.ms > 30000) { clock.ms += 30000; await q.manual(worker); }
    clock.ms = due;
  }
  await step(() => success);
  assert.deepEqual(calls, ["sale", "sale", "sale", "sale"]);
  await step(() => success);
  assert.ok(calls.includes("read-LISTINGS"));
});

test("an ambiguous delivery cannot replay or turn into an automatic increase", async t => {
  const { q, step, push, fingerprint } = await setup(t);
  const item = { stream: "INVENTORY", listing: "a", id: "zero", revision: 1, zero: true };
  await push(item);
  await step(() => { throw new Error("lost reply"); });
  assert.equal((await q.inspect(fingerprint, item.stream, item.id)).state, "REVIEW");
  assert.equal(await push(item), false);
  await assert.rejects(push({ ...item, zero: false }), /CONFLICT/);
  await assert.rejects(push({ ...item, id: "new", payload: "untrusted" }), /INVALID/);
});

test("an outage cannot requeue an older increase after a newer withdrawal", async t => {
  const { step, push, calls, q, clock, fingerprint } = await setup(t);
  const old = { stream: "INVENTORY", id: "plus", listing: "a", revision: 1, zero: false };
  await push(old);
  await step(async item => {
    item.listing = "mutated";
    await push({ ...old, id: "zero", revision: 2, zero: true });
    return { result: "UNAVAILABLE", changed: false };
  });
  assert.equal((await q.inspect(fingerprint, "INVENTORY", "plus")).state, "SUPERSEDED");
  clock.ms = (await q.status(fingerprint)).retryAt;
  await step(() => success);
  await step(() => success);
  assert.deepEqual(calls.filter(id => !id.startsWith("read-")), ["plus", "zero"]);
});

test("one rejected withdrawal holds increases of that listing only", async t => {
  let proof;
  const { step, push, calls, q, clock, fingerprint } = await setup(t, ({ item }) => {
    assert.equal(item.id, "stop-a");
    return proof;
  });
  const a = { stream: "INVENTORY", id: "stop-a", listing: "a", revision: 1, zero: true };
  await push(a);
  await push({ ...a, id: "stop-b", listing: "b" });
  await push({ ...a, id: "more-a", revision: 2, zero: false });
  await step(() => ({ result: "INVALID_DATA", changed: false }));
  clock.ms = (await q.status(fingerprint)).retryAt;
  await step(() => success);
  await step(() => success);
  assert.deepEqual(calls.filter(id => !id.startsWith("read-")), ["stop-a", "stop-b"]);
  assert.equal((await q.inspect(fingerprint, "INVENTORY", "more-a")).state, "WAITING");
  await assert.rejects(q.resolve(fingerprint, "INVENTORY", "stop-a"), /PROOF_REQUIRED/);
  assert.equal((await q.inspect(fingerprint, "INVENTORY", "more-a")).state, "WAITING");
  proof = "APPLIED";
  await q.resolve(fingerprint, "INVENTORY", "stop-a");
  clock.ms = Math.max(clock.ms, (await q.status(fingerprint)).retryAt);
  await step(() => success);
  assert.deepEqual(calls.filter(id => !id.startsWith("read-")), ["stop-a", "stop-b", "more-a"]);
});

test("persistent orders leave room for a reconciliation read", async t => {
  const { step, calls, push } = await setup(t);
  for (let i = 0; i < 10; i++) await push({ stream: "ORDERS", id: "order." + i });
  for (let i = 0; i < 9; i++) await step(() => success);
  assert.ok(calls.includes("read-ORDERS"));
  assert.ok(calls.includes("order.7"));
});

test("a successful delivery with Retry-After also stops the turn", async t => {
  const { step, calls, push, clock, q, fingerprint } = await setup(t);
  await push({ stream: "ORDERS", id: "order" });
  await step(() => ({ ...success, retryAfterMs: 120000 }));
  assert.deepEqual(calls, ["order"]);
  assert.equal((await q.status(fingerprint)).retryAt, clock.ms + 120000);
});

test("a stopped runtime cannot start a provider call after the database claim", async t => {
  const { q, push, fingerprint } = await setup(t);
  await push({ stream: "ORDERS", id: "late" });
  const view = { fingerprint, enabled: ["ORDERS"], desired: "RUNNING", unknown: false };
  let reads = 0;
  let sent = 0;
  const workerFor = () => ({
    state() { return { view, stopped: ++reads >= 3 ? "LEASE_EXPIRED" : null }; },
    async runOnce(check) { await check("ORDERS"); return view; },
  });
  await assert.rejects(q.step({ workerFor, check: () => quiet, deliver() { sent++; return success; } }), /LEASE_LOST/);
  assert.equal(sent, 0);
  assert.equal((await q.inspect(fingerprint, "ORDERS", "late")).state, "READY");
});

test("a chain of successful reads with retry instructions cannot starve a withdrawal", async t => {
  const { step, calls, push, clock } = await setup(t);
  await push({ stream: "ORDERS", id: "first" });
  await push({ stream: "ORDERS", id: "second" });
  await push({ stream: "INVENTORY", id: "withdraw", listing: "b", revision: 1, zero: true });
  const slow = () => ({ ...success, retryAfterMs: 2000 });
  await step(slow);
  clock.ms += 2000;
  await step(slow);
  assert.deepEqual(calls, ["first", "withdraw"]);
});
