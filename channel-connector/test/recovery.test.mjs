import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { createFakeCmssy as createRuntimeModel } from "../../runtime/fake-cmssy.mjs";
import { lifecycleWorld } from "../conformance/lifecycle.mjs";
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
  const fallback = setTimeout(() => release(decision), 1500);
  try {
    await next.turn();
    await next.turn();
  } finally {
    clearTimeout(fallback);
    release(decision);
  }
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

for (const [status, state, result] of [
  ["PENDING", "REFUSED", "NOT_CLAIMED"],
  ["REJECTED", "DONE", "REJECTED"],
]) test("RECOVER closes an interrupted claim with unchanged attempt and " + status, async (t) => {
  const { world, commandId, next, model } = await interrupted(t, "connector.claiming");
  const remote = world.operator.command(commandId);
  assert.deepEqual([remote.status, remote.attempt, remote.leaseUntil], ["PENDING", 0, null]);
  const before = [...world.cmssy.calls];
  let writes = 0;
  world.marketplace.apply = () => { writes++; };
  for (const patch of [{ accountId: "other" }, { listingRevision: 42 }, { attempt: 9 },
    { leaseUntil: "2026-01-01T00:00:00Z" }, { status: "SUCCEEDED" },
    { attempt: 1, status: "REJECTED", leaseUntil: null }]) {
    world.cmssy.listings.command = async () => ({ ...remote, status, ...patch });
    await next.turn();
    assert.deepEqual([model.operator.runtime().command?.action, world.entry(commandId).state],
      ["RECOVER", "CLAIMING"], "An inconsistent decision cleared an interrupted claim");
  }
  world.cmssy.listings.command = async () => ({ ...remote, status });
  await next.turn();
  world.restart();
  const entry = world.entry(commandId);
  const view = model.operator.runtime();
  assert.deepEqual([view.command, view.inFlight, view.unknown, entry.state, entry.outcome ?? entry.reason],
    [null, 0, true, state, result], "The server confirmed that this claim never acquired a lease");
  assert.deepEqual([world.cmssy.calls, writes], [before, 0], "RECOVER must never claim or dispatch the waiting command");
});

async function running() {
  const world = lifecycleWorld({ createLifecycle });
  await world.prepare();
  const life = world.boot();
  await life.claim();
  world.request("RESUME", ["LISTINGS"]);
  return { world, life };
}

test("a forbidden read after applying a write cannot be reported as a clean refusal", async () => {
  const { world, life } = await running();
  world.failOnce("marketplace.offer:before", Object.assign(new Error("denied"), { code: "FORBIDDEN" }));
  await life.turn();
  assert.deepEqual([world.writes, world.local()], [1, ["APPLIED"]]);
  assert.deepEqual([world.operator().unknown, world.operator().inFlight, world.sample()], [true, 1, []],
    "A denied read left the applied command unsettled and still needs reconciliation");
});

test("a command deadline lost during the final poll leaves an outstanding claim without a success sample", async () => {
  const { world, life } = await running();
  world.at("cmssy.command:after", () => {
    world.execute = async (...args) => {
      const result = await world.runtime.execute(...args);
      if (result.integration.pollRuntime) for (let n = 0; n < 301; n++) world.clock();
      return result;
    };
  });
  await life.turn();
  assert.deepEqual([world.writes, world.local()], [0, ["CLAIMED"]]);
  assert.deepEqual([world.operator().unknown, world.operator().inFlight, world.sample()], [true, 1, []],
    "A claim with no confirmed outcome was reported as a successful change");
});

test("a second pause while resuming an unsent claim keeps it parked", async () => {
  const { world, life } = await running();
  world.at("cmssy.command:after", () => world.request("PAUSE"));
  await life.turn();
  await life.turn();
  world.request("RESUME", ["LISTINGS"]);
  const transport = world.execute;
  world.execute = async (...args) => {
    const response = await transport(...args);
    if (response.integration.reportRuntime) {
      world.execute = transport;
      world.request("PAUSE");
    }
    return response;
  };
  await life.turn();
  await life.turn();
  assert.deepEqual([world.writes, world.local(), world.operator().unknown, world.operator().status],
    [0, ["CLAIMED"], false, "PAUSED"]);
});

test("an explicit pause before dispatch leaves a resumable claim", async () => {
  const { world, life } = await running();
  world.at("cmssy.command:after", () => world.request("PAUSE"));
  await life.turn();
  await life.turn();
  assert.deepEqual([world.writes, world.local(), world.operator().unknown, world.operator().status],
    [0, ["CLAIMED"], false, "PAUSED"], "A deliberate pause became a quarantine despite no dispatch");
  world.request("RESUME", ["LISTINGS"]);
  await life.turn();
  assert.deepEqual([world.writes, world.local()], [1, ["DONE"]]);
});
