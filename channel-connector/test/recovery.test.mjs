import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { createFakeCmssy as createRuntimeModel } from "../../runtime/fake-cmssy.mjs";
import { createLifecycle } from "../src/lifecycle.mjs";
import { createWorld, MUG, PLN } from "./world.mjs";

async function interrupted(t, point, leaseMs = 60_000) {
  const world = createWorld(t);
  await world.ready();
  const { commandId } = world.operator.queue(world.operator.createListing({ ...MUG, price: PLN(4900) }), "PUBLISH", "first");
  const time = { ms: 0 };
  const now = () => time.ms;
  const model = createRuntimeModel({ authorized: ["LISTINGS"], now });
  const session = { execute: model.execute, fingerprint: model.fingerprint, now };
  const request = (action, streams) => model.operator.request({
    fingerprint: model.fingerprint, expectedVersion: model.operator.runtime().version,
    requestId: randomUUID(), action, streams,
  });
  const first = createLifecycle({ connector: world.connector, ...session });
  await first.claim();
  request("RESUME", ["LISTINGS"]);
  if (point === "connector.unknown") world.failOnce("marketplace.apply:before");
  world.stopAt(point);
  await first.turn();
  time.ms += 90_001;
  world.restart();
  const next = createLifecycle({ connector: world.connector, ...session, leaseMs });
  await next.claim();
  request("RECOVER");
  return { world, commandId, next, model, time };
}

for (const [point, state] of [
  ["marketplace.apply:after", "APPLYING"],
  ["connector.applied", "APPLIED"],
  ["cmssy.reportCommand:after", "REPORTING"],
]) test("RECOVER settles only a matching terminal decision after " + state, async (t) => {
  const { world, commandId, next, model } = await interrupted(t, point);
  assert.equal(world.entry(commandId).state, state);
  const current = world.operator.command(commandId);
  const decision = { ...current, status: "SUCCEEDED" };
  const before = [...world.cmssy.calls];
  let writes = 0;
  world.marketplace.apply = () => { writes++; };
  for (const patch of [{ accountId: "foreign" }, { attempt: current.attempt + 1 },
    { assignmentRevision: 2 }, { leaseUntil: "foreign" }, { status: "CLAIMED" }]) {
    world.cmssy.listings.command = async () => ({ ...decision, ...patch });
    await next.turn();
    assert.deepEqual([model.operator.runtime().command?.action, world.entry(commandId).state],
      ["RECOVER", state], "A mismatched or unfinished command cleared local evidence");
  }
  world.cmssy.listings.command = async () => decision;
  await next.turn();
  world.restart();
  assert.deepEqual([model.operator.runtime().command, model.operator.runtime().unknown,
    world.entry(commandId).state, world.entry(commandId).outcome], [null, true, "DONE", "SUCCEEDED"],
  "A final matching decision did not settle the journal on disk");
  assert.deepEqual([world.cmssy.calls, writes], [before, 0], "Readback claimed, reported or dispatched a command");
});

test("a timed-out RECOVER cannot write a late decision or overlap another read", async (t) => {
  const { world, commandId, next, model } = await interrupted(t, "connector.unknown", 40);
  const decision = { ...world.operator.command(commandId), status: "REJECTED" };
  let release;
  let reads = 0;
  const wait = new Promise((resolve) => { release = resolve; });
  world.cmssy.listings.command = async () => { reads++; return wait; };
  await next.turn();
  await next.turn();
  release(decision);
  await setImmediate();
  assert.deepEqual([reads, world.entry(commandId).state, model.operator.runtime().command?.action],
    [1, "UNKNOWN", "RECOVER"], "A late response escaped its turn or a second read overlapped it");
});

test("RECOVER checks the remaining lease at the journal write even before timers run", async (t) => {
  const { world, commandId, next, model, time } = await interrupted(t, "marketplace.apply:after");
  world.cmssy.listings.command = async () => {
    time.ms += 45_000;
    return { ...world.operator.command(commandId), status: "REJECTED" };
  };
  await next.turn();
  assert.deepEqual([world.entry(commandId).state, model.operator.runtime().command?.action],
    ["APPLYING", "RECOVER"], "A delayed event loop let a stale decision cross the deadline");
});
