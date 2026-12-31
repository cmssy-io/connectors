import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { after, test } from "node:test";
import { MongoClient } from "mongodb";
import { createFakeCmssy } from "../../runtime/fake-cmssy.mjs";
import { createRuntimeWorker } from "../../runtime/index.mjs";
import { openSchedule } from "../src/schedule.mjs";

// Pinned on purpose: these tests may only ever touch new random databases on the local replica.
const client = new MongoClient("mongodb://127.0.0.1:27318/?directConnection=true", { serverSelectionTimeoutMS: 5000 });
const used = [];
after(async () => {
  for (const dbName of used) await client.db(dbName).dropDatabase();
  await client.close();
});

const QUIET = { result: "SUCCESS", changed: false, backlog: 0 };

async function rig(streams = ["ORDERS"]) {
  const dbName = `progress_test_${randomBytes(8).toString("hex")}`;
  const db = client.db(dbName);
  assert.deepEqual(await db.listCollections({}, { nameOnly: true }).toArray(), [], "Refusing to reuse an existing test database.");
  used.push(dbName);
  const clock = { ms: 7_000_000 };
  const now = () => clock.ms;
  const cmssy = createFakeCmssy({ now });
  const fingerprint = cmssy.fingerprint;
  const calls = [];
  const open = () => openSchedule({ db, now, random: () => 0.5 });
  const boot = async () => {
    const worker = createRuntimeWorker({ execute: cmssy.execute, fingerprint, now });
    await worker.claim();
    return worker;
  };
  const manager = (action, enabled) => cmssy.operator.request({
    fingerprint, expectedVersion: cmssy.operator.runtime().version, requestId: randomUUID(), action, ...(enabled && { streams: enabled }),
  });
  const step = (s, worker, reply = QUIET) => s.step({
    workerFor: (claimed) => claimed === fingerprint ? worker : null,
    check: async (input) => { calls.push(input); return { ...reply }; },
  });
  const ran = async (s, worker, reply) => assert.equal((await step(s, worker, reply))?.fingerprint, fingerprint, "A ready binding was not claimed and reported under its own fingerprint.");
  const ready = async (s) => {
    const { dueAt, retryAt } = await s.status(fingerprint);
    clock.ms = Math.max(clock.ms, dueAt, retryAt ?? 0);
  };
  const want = (stream, full) => ({ fingerprint, stream, full, limit: 50 });
  const s = await open();
  await s.register(fingerprint);
  const registeredAt = clock.ms;
  const worker = await boot();
  if (streams) {
    manager("RESUME", streams);
    await ran(s, worker);
  }
  return { db, clock, cmssy, fingerprint, calls, open, boot, manager, step, ran, ready, want, s, worker, registeredAt };
}

test("a paused binding reaches the runtime without a marketplace read, then RESUME runs one full bounded pass per 15 s", async () => {
  const { clock, cmssy, fingerprint, calls, manager, step, ran, ready, want, s, worker, registeredAt } = await rig(null);
  assert.equal((await s.status(fingerprint)).dueAt, registeredAt, "register must create the binding due at once, or a new seller waits a whole cadence for its first pass.");
  assert.equal(cmssy.operator.runtime().status, "UNCONFIRMED", "The control: nothing has reported to the runtime yet.");
  await step(s, worker);
  assert.deepEqual(calls, [], "A paused binding must not read the marketplace.");
  assert.equal(cmssy.operator.runtime().status, "PAUSED", "The paused pass never went through the real runtime worker, so the operator cannot see the worker is alive.");

  manager("RESUME", ["ORDERS", "PAYMENTS"]);
  await ready(s);
  await ran(s, worker);
  const at = clock.ms;
  assert.deepEqual(calls, [want("ORDERS", true), want("PAYMENTS", true)], "The first pass covers exactly the enabled streams, as a full reconciliation, 50 items at most.");
  assert.deepEqual([cmssy.operator.runtime().status, cmssy.operator.runtime().command], ["RUNNING", null], "RESUME was not acknowledged through the runtime contract.");
  const { dueAt } = await s.status(fingerprint);
  assert.equal(dueAt, at + 15000, "An idle binding (backlog 0) is due exactly one order cadence after its pass.");
  await s.register(fingerprint);
  assert.equal((await s.status(fingerprint)).dueAt, dueAt, "A repeated register reset the schedule; it must be idempotent.");
  clock.ms = dueAt - 1;
  assert.equal(await step(s, worker), null, "No work before the cadence elapses.");
  assert.equal(calls.length, 2, "A binding with backlog 0 was read again before its cadence elapsed.");
  clock.ms = dueAt;
  await ran(s, worker);
  assert.deepEqual(calls.slice(2), [want("ORDERS", false), want("PAYMENTS", false)], "Only the first pass is full; the next one is incremental.");
});

test("SYNC_NOW wakes a binding ahead of its cadence exactly once, and PAUSE stops reads even under a wake", async () => {
  const { cmssy, fingerprint, calls, manager, step, ran, ready, s, worker } = await rig();
  assert.equal(await s.manual(worker), false, "The control: no command is outstanding, so there is nothing to wake for.");
  assert.equal(await step(s, worker), null, "The control: the binding is not due yet.");
  manager("SYNC_NOW");
  assert.equal(await s.manual(worker), true, "A fresh SYNC_NOW was not turned into a wake.");
  assert.equal(await s.manual(worker), false, "The same SYNC_NOW command woke the binding twice.");
  await ran(s, worker);
  assert.equal(calls.length, 2, "SYNC_NOW must run a check without waiting for the cadence.");
  assert.equal(cmssy.operator.runtime().command, null, "SYNC_NOW ran but was never acknowledged, so the operator stays PENDING forever.");
  assert.equal(await step(s, worker), null, "The wake must be spent by the pass it caused.");

  manager("PAUSE");
  await ready(s);
  await step(s, worker);
  assert.equal(await s.webhook(fingerprint, "evt", () => ({ fingerprint, id: "evt-paused" })), true, "A verified event for a paused binding is still a new wake.");
  await step(s, worker);
  assert.equal(calls.length, 2, "A paused binding read the marketplace, on cadence or on a webhook wake.");
  assert.equal(cmssy.operator.runtime().status, "PAUSED", "PAUSE was not acknowledged through the runtime.");
});

test("an unverified, foreign or malformed webhook wakes nothing and its body is never stored", async () => {
  const { db, fingerprint, calls, step, ran, s, worker } = await rig();
  const raw = '{"event":"order","token":"secret-token-xyz"}';
  const seen = [];
  const hook = (target, verdict) => s.webhook(target, raw, (body) => { seen.push(body); return verdict; });
  const other = "f".repeat(64);
  const refused = [
    [fingerprint, null], [fingerprint, { fingerprint: other, id: "evt-1" }], [other, { fingerprint: other, id: "evt-1" }],
    ...["", "evt 1", "evt\n1", { $ne: "" }, null].map((id) => [fingerprint, { fingerprint, id }]),
  ];
  for (const [target, verdict] of refused)
    assert.equal(await hook(target, verdict), false, `A webhook was accepted with verdict ${JSON.stringify(verdict)} for ${target === other ? "an unregistered" : "the registered"} binding.`);
  assert.deepEqual(seen.slice(0, 2), [raw, raw], "verify must receive the raw body untouched, or the signature is checked over something else.");
  assert.equal(await step(s, worker), null, "A refused webhook still woke the binding.");
  assert.equal(await hook(fingerprint, { fingerprint, id: "evt-1" }), true, "The refusals above prove nothing if a valid event is refused too.");
  await ran(s, worker);
  assert.equal(calls.length, 2, "A verified webhook must run a check ahead of the cadence.");
  const names = (await db.listCollections({}, { nameOnly: true }).toArray()).map((entry) => entry.name);
  assert.notEqual(names.length, 0, "Nothing was stored, so the scan below would pass vacuously.");
  const stored = JSON.stringify(await Promise.all(names.map((name) => db.collection(name).find().toArray())));
  assert.equal(stored.includes("secret-token-xyz"), false, "The raw webhook body, which can carry credentials, was persisted.");
});

test("a 429 backs the binding off past a wake and a restart, and the restart does not repeat the full pass", async () => {
  const { clock, cmssy, fingerprint, calls, open, boot, step, ran, ready, want, s, worker } = await rig();
  await ready(s);
  await ran(s, worker, { result: "RATE_LIMITED", changed: false, backlog: null, retryAfterMs: 120_000 });
  const retryAt = clock.ms + 120_000;
  assert.equal(cmssy.operator.runtime().streams[0].failure, "RATE_LIMITED", "The 429 never reached the runtime as RATE_LIMITED.");
  assert.equal((await s.status(fingerprint)).retryAt, retryAt, "retryAfterMs from the marketplace must set the retry time.");
  await s.webhook(fingerprint, "evt", () => ({ fingerprint, id: "evt-429" }));
  assert.equal(await step(s, worker), null, "A webhook wake overrode the 429 backoff.");

  clock.ms += 100_000;
  const reopened = await open();
  const next = await boot();
  assert.equal((await reopened.status(fingerprint)).retryAt, retryAt, "The backoff was lost on restart.");
  assert.equal(await step(reopened, next), null, "A restarted scheduler hit a rate-limited seller before retryAt.");
  assert.equal(calls.length, 2, "A check ran during the backoff.");
  clock.ms = retryAt;
  await ran(reopened, next);
  assert.deepEqual(calls[2], want("ORDERS", false), "After a restart the pass must stay incremental; only the first pass or an expired cursor forces a full one.");
});

test("an expired cursor is reported as INVALID_DATA and forces one full reconciliation, even across a restart", async () => {
  const { cmssy, calls, open, ran, ready, want, s, worker } = await rig();
  await ready(s);
  await ran(s, worker, { result: "INVALID_DATA", changed: false, backlog: null, cursorExpired: true });
  assert.deepEqual(calls[1], want("ORDERS", false), "The control: the pass that hit the expired cursor was incremental.");
  assert.equal(cmssy.operator.runtime().streams[0].failure, "INVALID_DATA", "Cursor expiry must surface to the operator as INVALID_DATA.");
  const reopened = await open();
  await ready(reopened);
  await ran(reopened, worker);
  assert.deepEqual(calls[2], want("ORDERS", true), "After cursor expiry the next pass must be a full reconciliation, or events behind the lost cursor are never seen.");
  await ready(reopened);
  await ran(reopened, worker);
  assert.deepEqual(calls[3], want("ORDERS", false), "The forced full pass must be spent once it succeeds.");
});

test("a missed webhook is covered by the next timer and the hourly full scan survives reboot", async () => {
  const { calls, clock, open, boot, ran, want } = await rig();
  clock.ms += 3_600_000;
  await ran(await open(), await boot());
  assert.deepEqual(calls, [want("ORDERS", true), want("ORDERS", true)]);
});

test("one rate-limited stream stops this seller's remaining requests in the same pass", async () => {
  const { calls, ready, ran, s, worker, fingerprint, clock } = await rig(["ORDERS", "PAYMENTS"]);
  await ready(s);
  await ran(s, worker, { result: "RATE_LIMITED", changed: false, backlog: null, retryAfterMs: 180000 });
  assert.equal(calls.length, 3, "the second stream must not make another call under the first stream's cooldown");
  assert.equal((await s.status(fingerprint)).retryAt, clock.ms + 180000);
});

test("the control poll acknowledges PAUSE during cooldown and preserves Retry-After", async () => {
  const { cmssy, calls, manager, ran, ready, s, worker, fingerprint } = await rig();
  await ready(s);
  await ran(s, worker, { result: "RATE_LIMITED", changed: false, backlog: null, retryAfterMs: 180000 });
  const { retryAt } = await s.status(fingerprint);
  manager("PAUSE");
  assert.equal(await s.manual(worker), false);
  assert.equal(cmssy.operator.runtime().command, null);
  assert.equal(cmssy.operator.runtime().status, "PAUSED");
  assert.equal((await s.status(fingerprint)).retryAt, retryAt);
  assert.equal(calls.length, 2);
});

test("a newly enabled stream starts full and unknown backlog does not mark its full scan complete", async () => {
  const { calls, manager, ran, ready, s, worker, want } = await rig();
  manager("PAUSE");
  await ready(s);
  await ran(s, worker);
  manager("RESUME", ["PAYMENTS"]);
  await ready(s);
  await ran(s, worker, { ...QUIET, backlog: null });
  await ready(s);
  await ran(s, worker);
  assert.deepEqual(calls.slice(1), [want("PAYMENTS", true), want("PAYMENTS", true)]);
});

test("a full pass does not repeat after half an hour", async () => {
  const { calls, clock, open, boot, ran, want } = await rig();
  clock.ms += 1_800_000;
  await ran(await open(), await boot());
  assert.deepEqual(calls[1], want("ORDERS", false));
});
