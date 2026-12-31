import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { after, test } from "node:test";
import { MongoClient } from "mongodb";
import { openPriorityQueue } from "../src/priority.mjs";

// Pinned on purpose: these tests may only ever touch new random databases on the local replica.
const client = new MongoClient("mongodb://127.0.0.1:27318/?directConnection=true", { serverSelectionTimeoutMS: 5000 });
after(() => client.close());
const a = "a".repeat(64);
const b = "b".repeat(64);
const QUIET = { result: "SUCCESS", changed: false, backlog: 0 };
const DELIVERED = { result: "SUCCESS", changed: true };
const order = id => ({ stream: "ORDERS", id });
const stock = (id, revision, zero = false, listing = "listing-1") => ({ stream: "INVENTORY", id, listing, revision, zero });

async function setup(t, enabled = ["ORDERS"]) {
  const dbName = "progress_test_" + randomBytes(16).toString("hex");
  const db = client.db(dbName);
  assert.deepEqual(await db.listCollections({}, { nameOnly: true }).toArray(), [], "Refusing to reuse an existing test database.");
  t.after(() => db.dropDatabase());
  const clock = { ms: 100000 };
  const q = await openPriorityQueue({ client, dbName, now: () => clock.ms, random: () => 0.5 });
  const workerFor = fingerprint => {
    const view = { fingerprint, desired: "RUNNING", enabled, unknown: false, command: null, version: 1 };
    return {
      state: () => ({ view, stopped: null, uncertain: false }),
      async runOnce(check, opts) {
        for (const stream of enabled) {
          const sample = await check(stream);
          if (opts?.stopOnRateLimit && sample.result === "RATE_LIMITED") break;
        }
        return view;
      },
    };
  };
  const sent = [];
  const replies = new Map();
  const step = () => q.step({ workerFor, check: () => ({ ...QUIET }), async deliver(input) {
    sent.push(input);
    const reply = replies.get(input.fingerprint + input.item.id) ?? DELIVERED;
    if (reply instanceof Error) throw reply;
    return { ...reply };
  } });
  const burst = async () => {
    for (let turn = 0; turn < 20; turn++) if (!await step()) return;
    assert.fail("The queue never went idle on a frozen clock, so some row is delivered or claimed in a loop.");
  };
  const ids = fingerprint => sent.filter(entry => entry.fingerprint === fingerprint).map(entry => entry.item.id);
  const state = async (fingerprint, stream, id) => (await q.inspect(fingerprint, stream, id))?.state ?? null;
  const answer = (fingerprint, id, reply) => replies.set(fingerprint + id, reply);
  return { q, db, clock, sent, step, burst, ids, state, answer };
}

test("500 sequential changes to one listing collapse to the newest snapshot, per seller", async t => {
  const { q, sent, step, burst, ids, state } = await setup(t, ["INVENTORY"]);
  await q.register(a);
  await q.register(b);
  await burst();
  for (let revision = 1; revision <= 500; revision++)
    assert.equal(await q.enqueue(a, stock("stock." + revision, revision)), true, `Revision ${revision} is newer than everything pending, so it must be accepted.`);
  assert.equal(await q.enqueue(a, stock("stock.500", 500)), false, "The same snapshot id was accepted twice.");
  assert.equal(await q.enqueue(a, stock("stock.late", 499)), false, "A revision older than the pending one was accepted, so stock could move backwards.");
  assert.equal(await q.enqueue(b, stock("stock.1", 1)), true, "Another seller's listing with the same id was treated as stale against seller a's revisions.");
  await burst();
  assert.deepEqual(ids(a), ["stock.500"], "Only the newest pending snapshot of a listing may reach the marketplace, once.");
  assert.deepEqual(sent.find(entry => entry.fingerprint === a), { fingerprint: a, item: stock("stock.500", 500) }, "deliver must receive the binding and the item exactly as enqueued.");
  assert.deepEqual(ids(b), ["stock.1"], "Seller a's newer revisions superseded seller b's snapshot; coalescing must be keyed by fingerprint.");
  let superseded = 0;
  for (let revision = 1; revision < 500; revision++)
    if (await state(a, "INVENTORY", "stock." + revision) === "SUPERSEDED") superseded++;
  assert.equal(superseded, 499, "Every replaced snapshot must stay inspectable as SUPERSEDED, not vanish or linger as READY.");
  assert.equal(await state(a, "INVENTORY", "stock.500"), "DONE");
  assert.equal(await state(a, "INVENTORY", "stock.late"), null, "A refused stale snapshot was stored.");

  assert.equal(await q.enqueue(a, stock("stock.501", 501)), true, "A newer revision after a delivered one is a new change.");
  assert.equal((await step())?.fingerprint, a, "An insert must wake the binding at once; the clock has not moved since the queue went idle.");
  assert.deepEqual(ids(a), ["stock.500", "stock.501"]);
});

test("immutable events of two sellers are all delivered once, in order, one per stream per turn", async t => {
  const { q, sent, step, burst, ids, state } = await setup(t, ["ORDERS", "PAYMENTS"]);
  await q.register(a);
  await q.register(b);
  for (const id of ["order.1", "order.2", "order.3"]) assert.equal(await q.enqueue(a, order(id)), true);
  assert.equal(await q.enqueue(a, { stream: "PAYMENTS", id: "pay.1" }), true);
  assert.equal(await q.enqueue(a, order("order.1")), false, "A duplicate pending event was accepted.");
  assert.equal(await q.enqueue(b, order("order.1")), true, "Event identity must be scoped to the seller, not global.");
  await step();
  await step();
  assert.deepEqual([ids(a), ids(b)], [["order.1", "pay.1"], ["order.1"]], "Two turns must serve both sellers, and one turn delivers exactly one item per enabled stream.");
  await burst();
  assert.deepEqual(ids(a).filter(id => id.startsWith("order")), ["order.1", "order.2", "order.3"], "Events are immutable: none may be coalesced, dropped or reordered.");
  assert.equal(sent.length, 5, "An event was delivered more than once.");
  assert.equal(await state(a, "ORDERS", "order.2"), "DONE");
  assert.equal(await q.enqueue(a, order("order.2")), false, "A delivered event was accepted again.");
  await burst();
  assert.equal(sent.length, 5, "A duplicate of a delivered event reached the marketplace.");
});

test("one seller's outage honours Retry-After, keeps its events and leaves the other seller running", async t => {
  const { q, clock, burst, ids, state, answer } = await setup(t);
  await q.register(a);
  await q.register(b);
  await q.enqueue(a, order("order.1"));
  await q.enqueue(b, order("order.1"));
  answer(a, "order.1", { result: "UNAVAILABLE", changed: false, retryAfterMs: 120000 });
  await burst();
  const retryAt = clock.ms + 120000;
  assert.equal((await q.status(a)).retryAt, retryAt, "retryAfterMs from the marketplace must set the seller's retry time.");
  assert.equal(await state(a, "ORDERS", "order.1"), "READY", "A temporary failure must leave the event queued, not lost or parked.");
  assert.equal(await state(b, "ORDERS", "order.1"), "DONE", "Seller a's outage blocked seller b.");
  assert.ok((await q.status(b)).retryAt <= clock.ms, "Seller a's cooldown leaked onto seller b.");

  assert.equal(await q.enqueue(a, order("order.2")), true);
  assert.equal(await q.enqueue(b, order("order.2")), true);
  clock.ms = retryAt - 1;
  await burst();
  assert.deepEqual(ids(a), ["order.1"], "An insert or the cadence bypassed Retry-After.");
  assert.deepEqual(ids(b), ["order.1", "order.2"]);

  answer(a, "order.1", DELIVERED);
  clock.ms = retryAt;
  await burst();
  assert.deepEqual(ids(a), ["order.1", "order.1", "order.2"], "After the cooldown the failed event goes first, then the ones queued behind it.");
  assert.equal(await state(a, "ORDERS", "order.2"), "DONE");
});

test("a pending zero jumps the inventory queue and is never merged with the positive that follows", async t => {
  const { q, burst, ids, state } = await setup(t, ["INVENTORY"]);
  await q.register(a);
  assert.equal(await q.enqueue(a, stock("other.1", 1, false, "listing-2")), true);
  assert.equal(await q.enqueue(a, stock("zero.1", 1, true)), true);
  assert.equal(await q.enqueue(a, stock("plus.2", 2)), true, "A positive after a zero is a separate change.");
  assert.equal(await q.enqueue(a, stock("plus.3", 3)), true);
  assert.deepEqual(
    [await state(a, "INVENTORY", "zero.1"), await state(a, "INVENTORY", "plus.2"), await state(a, "INVENTORY", "plus.3")],
    ["READY", "SUPERSEDED", "READY"],
    "Only pending positives coalesce; a positive must not swallow the pending zero, or an oversold listing stays on sale.",
  );
  await burst();
  assert.equal(ids(a)[0], "zero.1", "A pending zero must be delivered before normal inventory enqueued earlier.");
  assert.deepEqual(ids(a).toSorted(), ["other.1", "plus.3", "zero.1"]);
  assert.ok(ids(a).indexOf("zero.1") < ids(a).indexOf("plus.3"), "The restock overtook the zero for the same listing.");
});

test("INVALID_DATA parks the event in REVIEW for good and the stream moves on", async t => {
  const { q, clock, burst, ids, state, answer } = await setup(t);
  await q.register(a);
  await q.enqueue(a, order("order.bad"));
  await q.enqueue(a, order("order.good"));
  answer(a, "order.bad", { result: "INVALID_DATA", changed: false });
  await burst();
  assert.equal(await state(a, "ORDERS", "order.bad"), "REVIEW", "A permanent failure must be parked for review.");
  clock.ms += 3_600_000;
  await burst();
  assert.deepEqual(ids(a), ["order.bad", "order.good"], "A REVIEW row must never be retried, and must not block the events behind it.");
  assert.equal(await state(a, "ORDERS", "order.good"), "DONE");
  assert.equal(await q.enqueue(a, order("order.bad")), false, "Re-enqueueing a REVIEW event must not requeue it.");
});

test("a thrown delivery is uncertain and is never repeated automatically", async t => {
  const { q, clock, step, burst, ids, state, answer } = await setup(t);
  await q.register(a);
  await q.enqueue(a, order("order.1"));
  answer(a, "order.1", new Error("socket closed"));
  await step().catch(() => null);
  clock.ms += 3_600_000;
  await burst();
  assert.deepEqual(ids(a), ["order.1"], "The marketplace may have applied the thrown delivery; repeating it risks a double effect.");
  assert.equal(await state(a, "ORDERS", "order.1"), "REVIEW", "An uncertain delivery must surface for review, not sit READY or DONE.");
});

test("malformed items and raw payloads are refused and never stored", async t => {
  const { q, db, burst, sent, state } = await setup(t, ["INVENTORY", "LISTINGS", "ORDERS"]);
  await q.register(a);
  const refused = [
    { stream: "LISTINGS", id: "bad.1", listing: "listing-1", revision: 1, zero: true },
    { stream: "ORDERS", id: "bad.2", payload: { token: "secret-token-xyz" } },
    { stream: "INVENTORY", id: "bad.3", listing: "listing-1", revision: 0, zero: false },
    { stream: "INVENTORY", id: "bad.4", listing: { $ne: "" }, revision: 1, zero: false },
    { stream: "SHIPMENTS", id: "bad.5" },
    { stream: "ORDERS", id: "bad 6" },
  ];
  for (const item of refused) {
    const outcome = await q.enqueue(a, item).catch(() => "threw");
    assert.notEqual(outcome, true, `An invalid item was accepted: ${JSON.stringify(item)}`);
    assert.equal(await state(a, item.stream, item.id).catch(() => null), null, `An invalid item was stored: ${JSON.stringify(item)}`);
  }
  assert.equal(await q.enqueue(a, order("order.1")), true, "The refusals above prove nothing if a valid item is refused too.");
  await burst();
  assert.deepEqual(sent.map(entry => entry.item.id), ["order.1"]);
  const names = (await db.listCollections({}, { nameOnly: true }).toArray()).map(entry => entry.name);
  assert.notEqual(names.length, 0, "Nothing was stored, so the scan below would pass vacuously.");
  const stored = JSON.stringify(await Promise.all(names.map(name => db.collection(name).find().toArray())));
  assert.equal(stored.includes("secret-token-xyz"), false, "A raw payload, which can carry credentials, was persisted.");
});
