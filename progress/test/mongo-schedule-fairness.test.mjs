import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { after, test } from "node:test";
import { MongoClient } from "mongodb";
import { openSchedule } from "../src/schedule.mjs";

const client = new MongoClient("mongodb://127.0.0.1:27318/?directConnection=true", { serverSelectionTimeoutMS: 5000 });
after(() => client.close());
const a = "a".repeat(64);
const b = "b".repeat(64);
const ok = { result: "SUCCESS", changed: false, backlog: 0 };
async function setup(t) {
  const db = client.db("progress_test_" + randomBytes(16).toString("hex"));
  assert.deepEqual(await db.listCollections().toArray(), []);
  t.after(() => db.dropDatabase());
  let ms = 100000;
  const queue = await openSchedule({ db, now: () => ms });
  const workerFor = fingerprint => {
    const view = { fingerprint, desired: "RUNNING", enabled: ["ORDERS"], unknown: false, command: null, version: 1 };
    return {
      state: () => ({ view, stopped: null, uncertain: false }),
      async runOnce(check) { await check("ORDERS"); return view; },
    };
  };
  return { queue, workerFor, advance: delta => { ms += delta; } };
}

test("a busy seller cannot reclaim ahead of an unserved seller", async t => {
  const { queue, workerFor, advance } = await setup(t);
  await queue.register(a);
  await queue.register(b);
  const served = [];
  const step = () => queue.step({ workerFor, check({ fingerprint, limit }) {
    assert.equal(limit, 50);
    served.push(fingerprint);
    return { ...ok, backlog: fingerprint === a ? 100000 : 0 };
  } });
  await step();
  advance(1000);
  await step();
  advance(1000);
  await step();
  assert.deepEqual(served, [a, b, a]);
});

test("one owner per binding, a new wake during execution survives completion and deduplicates", async t => {
  const { queue, workerFor, advance } = await setup(t);
  await queue.register(a);
  const entered = Promise.withResolvers();
  const exit = Promise.withResolvers();
  const running = queue.step({ workerFor, check() { entered.resolve(); return exit.promise; } });
  await entered.promise;
  try {
    assert.equal(await queue.step({ workerFor, check: () => assert.fail("overlapping claim") }), null);
    const verify = () => ({ fingerprint: a, id: "evt-1" });
    assert.equal(await queue.webhook(a, "", verify), true);
    assert.equal(await queue.webhook(a, "", verify), false);
  } finally { exit.resolve(ok); }
  await running;
  advance(1);
  assert.equal((await queue.step({ workerFor, check: () => ok })).fingerprint, a);
  assert.equal(await queue.step({ workerFor, check: () => ok }), null);
});

test("the approved binding must match before reaching a stream", async t => {
  const { queue, workerFor } = await setup(t);
  await queue.register(a);
  let calls = 0;
  await assert.rejects(queue.step({ workerFor: () => workerFor(b), check() { calls++; return ok; } }), /BINDING/);
  assert.equal(calls, 0);
});

test("expired work cannot acknowledge over a new lease", async t => {
  const { queue, workerFor, advance } = await setup(t);
  await queue.register(a);
  const entered = Promise.withResolvers();
  const exit = Promise.withResolvers();
  const first = queue.step({ workerFor, check() { entered.resolve(); return exit.promise; } });
  await entered.promise;
  advance(180000);
  await queue.step({ workerFor, check: () => ({ ...ok, result: "RATE_LIMITED", retryAfterMs: 120000 }) });
  exit.resolve(ok);
  await assert.rejects(first, /LEASE/);
  assert.ok((await queue.status(a)).retryAt >= 400000, "a stale completion must not erase the next owner's cooldown");
});

test("persist cooldown before the runtime acknowledges a report", async t => {
  const { queue, workerFor } = await setup(t);
  await queue.register(a);
  const worker = workerFor(a);
  let beforeAck;
  await queue.step({
    workerFor: () => ({ ...worker, async runOnce(check) {
      await check("ORDERS");
      beforeAck = await queue.status(a);
      return worker.state().view;
    } }),
    check: () => ({ ...ok, result: "RATE_LIMITED", retryAfterMs: 300000 }),
  });
  assert.equal(beforeAck.retryAt, 400000);
});

test("expiry survives a lost runtime reply", async t => {
  const { queue, workerFor, advance } = await setup(t);
  await queue.register(a);
  await queue.step({ workerFor, check: () => ok });
  advance(15000);
  await assert.rejects(queue.step({
    workerFor: () => ({ ...workerFor(a), async runOnce(check) {
      await check("ORDERS");
      throw new Error("lost reply");
    } }),
    check: () => ({ ...ok, result: "INVALID_DATA", cursorExpired: true }),
  }), /lost reply/);
  assert.equal((await queue.status(a)).fullAt, 0);
});

test("revoked approvals cannot be woken or selected on a later pass", async t => {
  const { queue, workerFor } = await setup(t);
  await queue.register(a);
  await queue.retire(a);
  await queue.register(a);
  await queue.register(b);
  assert.equal(await queue.webhook(a, "", () => ({ fingerprint: a, id: "late" })), false);
  assert.equal((await queue.step({ workerFor, check: () => ok })).fingerprint, b);
  assert.equal(await queue.step({ workerFor, check: () => ok }), null);
});

test("even with identical timestamps backlogged bindings alternate", async t => {
  const { queue, workerFor } = await setup(t);
  await queue.register(a);
  await queue.register(b);
  const served = [];
  for (let i = 0; i < 6; i++)
    served.push((await queue.step({ workerFor, check: () => ({ ...ok, backlog: 1 }) })).fingerprint);
  assert.deepEqual(served, [a, b, a, b, a, b]);
});
