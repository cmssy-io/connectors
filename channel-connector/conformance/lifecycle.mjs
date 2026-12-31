import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { describe, it } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { createFakeCmssy as createRuntimeModel } from "../../runtime/fake-cmssy.mjs";
import { createConnector, createFakeCmssy, scopeOf, tickingClock } from "../src/index.mjs";
import { openMemoryMarketplace } from "../src/marketplace.mjs";

const WORKSPACE = "a".repeat(24);
const ACCOUNT = "b".repeat(24);
const MUG = {
  categoryId: "mugs",
  title: "Blue mug",
  price: { amountMinor: 4900, currency: "PLN" },
  values: [{ fieldId: "material", source: "SET", unit: null, type: "ENUM", values: ["ceramic"] }],
};

// One approved binding, fully in memory: the listing model, the runtime model,
// a marketplace simulator and a journal. Nothing here opens a socket or a file.
export function lifecycleWorld({ createLifecycle, hostingMode = "SELF_HOSTED" }) {
  const scope = scopeOf("offline", WORKSPACE, ACCOUNT);
  const config = { integrationId: "c".repeat(24), workspaceId: WORKSPACE, accountId: ACCOUNT, scope, token: "offline" };
  const clock = tickingClock();
  const time = { ms: 0 };
  const hooks = [];
  const points = [];
  const faults = async (point) => {
    points.push(point);
    for (const hook of [...hooks]) await hook(point);
  };
  const cmssy = createFakeCmssy({ workspaceId: WORKSPACE, accountId: ACCOUNT, clock, faults });
  const runtime = createRuntimeModel({ hostingMode, authorized: ["LISTINGS", "ORDERS"], now: () => time.ms });
  const marketplace = openMemoryMarketplace({ scope, clock, faults });
  const entries = new Map();
  const journal = { get: (key) => entries.get(key), put: (key, entry) => entries.set(key, entry), entries: () => [...entries] };
  const connector = createConnector({ cmssy, marketplace, journal, config, clock, faults });
  const world = { cmssy, runtime, connector, marketplace, time, clock, writes: 0, execute: runtime.execute };
  const { apply } = marketplace;
  marketplace.apply = (...call) => {
    world.writes += 1;
    return apply(...call);
  };

  world.boot = (options = {}) => createLifecycle({
    connector, execute: (...call) => world.execute(...call), fingerprint: runtime.fingerprint, now: () => time.ms, ...options,
  });
  // A restarted process has no stop hooks left.
  world.heal = () => { hooks.length = 0; };
  world.points = points;
  world.local = () => [...entries.values()].filter((entry) => entry.command).map((entry) => entry.state);
  world.request = (action, streams) => runtime.operator.request({
    fingerprint: runtime.fingerprint, expectedVersion: runtime.operator.runtime().version,
    requestId: randomUUID(), action, ...(streams && { streams }),
  });
  world.queue = (sku) => {
    const listingId = cmssy.operator.createListing({ ...MUG, sku });
    return cmssy.operator.queue(listingId, "PUBLISH", "publish-" + sku).commandId;
  };
  // The operator's setup: the declaration, the categories and one requested schema.
  world.prepare = async () => {
    await connector.sync();
    cmssy.operator.requestSchema("mugs");
    await connector.sync();
    return world.queue("MUG-1");
  };
  world.failOnce = (point, error = new Error("connection reset")) => {
    const hook = (at) => {
      if (at !== point) return;
      hooks.splice(hooks.indexOf(hook), 1);
      throw error;
    };
    hooks.push(hook);
  };
  // Run something the first time the connector reaches a point, e.g. the operator acting mid-sync.
  world.at = (point, act) => {
    const hook = (at) => {
      if (at !== point) return;
      hooks.splice(hooks.indexOf(hook), 1);
      act();
    };
    hooks.push(hook);
  };
  world.stopFrom = (point) => {
    let stopped = false;
    hooks.push((at) => {
      if (at === point) stopped = true;
      if (stopped) throw new Error("process stopped at " + point);
    });
  };
  world.command = (commandId) => cmssy.operator.command(commandId).status;
  world.effects = () => ({ calls: [...cmssy.calls], writes: world.writes });
  world.operator = () => runtime.operator.runtime();
  world.sample = () => runtime.calls.at(-1).variables.input.streams;
  return world;
}

const QUIET = { claimed: true, stopped: null, desired: "PAUSED", command: null, unknown: false, intake: [], unresolved: 0 };
const QUARANTINED = { ...QUIET, unknown: true, unresolved: 1 };

export function defineLifecycleConformance({ createLifecycle }) {
  if (typeof createLifecycle !== "function") throw new TypeError("The lifecycle adapter lacks createLifecycle");

  for (const hostingMode of ["MANAGED", "SELF_HOSTED"]) describe(`lifecycle conformance, ${hostingMode}`, () => {
    const open = () => lifecycleWorld({ createLifecycle, hostingMode });

    async function running() {
      const world = open();
      const commandId = await world.prepare();
      const life = world.boot();
      await life.claim();
      world.request("RESUME", ["LISTINGS"]);
      return { world, life, commandId };
    }

    async function quarantined() {
      const started = await running();
      started.world.failOnce("marketplace.apply:before");
      await started.life.turn();
      return started;
    }

    it("a claim alone runs nothing", async () => {
      const world = open();
      const commandId = await world.prepare();
      const before = world.effects();
      const life = world.boot();
      await life.claim();
      await life.turn();
      assert.deepEqual(life.status(), QUIET, "A new session is paused. A claim or a heartbeat must never look like permission to run.");
      assert.deepEqual(world.effects(), before, "A paused session called Cmssy listings or the marketplace.");
      assert.equal(world.command(commandId), "PENDING", "The queued command was touched before any RESUME.");
    });

    it("RESUME carries out the queued command and acknowledges with what it ran", async () => {
      const { world, life, commandId } = await running();
      await life.turn();
      assert.equal(world.command(commandId), "SUCCEEDED");
      assert.equal(world.writes, 1, "One command is one marketplace write.");
      assert.deepEqual(life.status(), { ...QUIET, desired: "RUNNING", intake: ["LISTINGS"] });
      assert.deepEqual(world.sample(), [{ stream: "LISTINGS", result: "SUCCESS", changed: true, backlog: null }],
        "backlog stays null: one bounded scan cannot count what is left.");
      const { status, command, unknown } = world.operator();
      assert.deepEqual({ status, command, unknown }, { status: "RUNNING", command: null, unknown: false },
        "The acknowledgement never reached Cmssy, so the manager would wait forever.");
      assert.deepEqual([...new Set(world.runtime.calls.map((call) => call.field))].sort(),
        ["claimRuntime", "pollRuntime", "reportRuntime", "runtimeGeneration"],
        "The worker must use its four operations only, never the operator session's.");
    });

    it("SYNC_NOW with nothing to do is a run that changed nothing", async () => {
      const { world, life } = await running();
      await life.turn();
      world.request("SYNC_NOW");
      await life.turn();
      assert.deepEqual(world.sample(), [{ stream: "LISTINGS", result: "SUCCESS", changed: false, backlog: null }]);
      assert.equal(world.operator().command, null, "A real run with zero changes must be acknowledgeable.");
      assert.equal(world.writes, 1, "A sync with nothing queued wrote to the marketplace again.");
    });

    it("PAUSE stops intake before the next command", async () => {
      const { world, life } = await running();
      await life.turn();
      const later = world.queue("MUG-2");
      world.request("PAUSE");
      await life.turn();
      assert.deepEqual(life.status(), QUIET);
      assert.equal(world.operator().status, "PAUSED");
      assert.equal(world.command(later), "PENDING", "A command queued before the pause was carried out after it.");
      assert.equal(world.writes, 1);
    });

    it("a write with no answer quarantines the session and a retry never upgrades it", async () => {
      const { world, life, commandId } = await quarantined();
      assert.deepEqual(life.status(), QUARANTINED, "No answer and no trace is UNKNOWN. It is not a failure and never a success.");
      assert.equal(world.operator().status, "UNKNOWN");
      assert.equal(world.command(commandId), "UNKNOWN");
      const before = world.effects();
      await life.turn();
      await life.turn();
      assert.deepEqual(world.effects(), before, "A later turn retried or re-read its way out of UNKNOWN.");
      assert.deepEqual(life.status(), QUARANTINED);
      assert.throws(() => world.request("RESUME", ["LISTINGS"]), "The manager resumed a quarantined runtime.");
    });

    it("a new boot inherits the quarantine", async () => {
      const { world, life } = await quarantined();
      const before = world.effects();
      world.time.ms += 90_000;
      assert.equal(life.status().stopped, "LEASE_EXPIRED");
      const next = world.boot();
      await next.claim();
      await next.turn();
      assert.deepEqual(next.status(), QUARANTINED, "A restart must not turn an unresolved effect into a clean session.");
      assert.deepEqual(world.effects(), before);
    });

    it("RECOVER reads back, dispatches nothing and does not clear UNKNOWN", async () => {
      const { world, life, commandId } = await quarantined();
      const { writes } = world;
      world.request("RECOVER");
      await life.turn();
      assert.equal(world.operator().command.action, "RECOVER",
        "RECOVER was acknowledged while the operator had not settled the command.");
      const remote = world.cmssy.operator.command(commandId);
      world.cmssy.listings.command = async () => { throw new Error("connection reset"); };
      await life.turn();
      assert.equal(world.operator().command.action, "RECOVER", "A readback that failed was taken as a settled command.");
      world.cmssy.listings.command = async () => ({ ...remote, status: "REJECTED" });
      await life.turn();
      assert.equal(world.operator().command, null, "The readback found the operator's decision but was not acknowledged.");
      assert.deepEqual(life.status(), { ...QUARANTINED, unresolved: 0 },
        "Readback settles the local warning only. Clearing UNKNOWN is not the worker's call.");
      assert.equal(world.operator().unknown, true);
      assert.equal(world.writes, writes, "RECOVER wrote to the marketplace.");
      assert.deepEqual(world.cmssy.calls.filter((call) => ["claimCommand", "reportCommand"].includes(call)).length, 2,
        "RECOVER claimed or reported a command: only the first attempt's claim and UNKNOWN report are allowed.");
    });

    it("a clear refusal is a failed sample, not UNKNOWN and not a success", async () => {
      const { world, life } = await running();
      await life.turn();
      world.failOnce("cmssy.openCommands:before", Object.assign(new Error("denied"), { code: "FORBIDDEN" }));
      world.request("SYNC_NOW");
      await life.turn();
      assert.deepEqual(world.sample(), [{ stream: "LISTINGS", result: "AUTH_FAILED", changed: false, backlog: null }]);
      assert.equal(world.operator().unknown, false, "A refusal has a known outcome: nothing happened.");
    });

    it("UNAUTHORIZED is a refusal too: a failed sample, not UNKNOWN", async () => {
      const { world, life } = await running();
      await life.turn();
      world.failOnce("cmssy.openCommands:before", Object.assign(new Error("no"), { code: "UNAUTHORIZED" }));
      world.request("SYNC_NOW");
      await life.turn();
      assert.deepEqual(world.sample(), [{ stream: "LISTINGS", result: "AUTH_FAILED", changed: false, backlog: null }]);
      assert.equal(world.operator().unknown, false, "A backend refusal was read as an unknown outcome and quarantined the session.");
    });

    it("an outage with no command past its claim is UNAVAILABLE", async () => {
      const { world, life } = await running();
      await life.turn();
      world.failOnce("cmssy.openCommands:before");
      world.request("SYNC_NOW");
      await life.turn();
      assert.deepEqual(world.sample(), [{ stream: "LISTINGS", result: "UNAVAILABLE", changed: false, backlog: null }],
        "A failed read is not a success and, with nothing in flight, not an unknown effect either.");
      assert.equal(world.operator().unknown, false);
    });

    it("a stop after the marketplace write is UNKNOWN", async () => {
      const { world, life } = await running();
      world.stopFrom("marketplace.apply:after");
      await life.turn();
      assert.equal(world.writes, 1);
      assert.equal(world.operator().status, "UNKNOWN", "A write was sent and its outcome never recorded, yet the session looks clean.");
      assert.equal(life.status().unknown, true);
    });

    for (const fault of ["denied", "mismatched"]) it(`a ${fault} claim lookup remains recoverable`, async () => {
      const { world, life, commandId } = await running();
      world.failOnce("cmssy.claimCommand:before");
      const read = world.cmssy.listings.command;
      if (fault === "denied") world.failOnce("cmssy.command:before", Object.assign(new Error("denied"), { code: "FORBIDDEN" }));
      else world.cmssy.listings.command = async (args) => ({ ...await read(args), accountId: "other" });
      await life.turn();
      assert.equal(world.operator().unknown, true);
      assert.equal(world.command(commandId), "PENDING");
      world.cmssy.listings.command = read;
      world.request("RECOVER");
      await life.turn();
      assert.equal(world.operator().command, null);
      assert.deepEqual(world.local(), ["REFUSED"]);
      assert.equal(world.writes, 0);
    });

    it("a lost lease ends the batch before the next write", async () => {
      const { world, life, commandId } = await running();
      const later = world.queue("MUG-2");
      world.at("cmssy.openCommands:after", () => { world.time.ms += 90_001; });
      await assert.rejects(life.turn(), { code: "LEASE_EXPIRED" });
      assert.equal(world.writes, 0, "A session past its lease still dispatched a command.");
      assert.deepEqual(world.local(), [], "A lost session must not even start a local claim.");
      assert.deepEqual([world.command(commandId), world.command(later)], ["PENDING", "PENDING"]);
    });

    for (const [when, point, writes] of [
      ["before the first write", "cmssy.claimCommand:after", 0],
      ["between two writes", "marketplace.apply:after", 1],
    ]) it(`a PAUSE ${when} stops the rest of the batch`, async () => {
      const { world, life, commandId } = await running();
      const later = world.queue("MUG-2");
      world.at(point, () => world.request("PAUSE"));
      await life.turn();
      assert.equal(world.writes, writes, "The scan kept dispatching after the operator paused the session.");
      assert.equal(world.command(later), "PENDING");
      if (!writes) {
        assert.equal(world.command(commandId), "CLAIMED", "The claimed command was written or released after the pause.");
        assert.ok(!world.points.includes("connector.applying"), "A paused session still persisted its intent to write.");
      }
    });

    for (const [point, blocked] of [
      ["cmssy.effectiveCapabilities:after", "announceCapabilities"],
      ["marketplace.categories:before", "reportCategories"],
      ["marketplace.schema:before", "reportSchema"],
    ]) it(`a PAUSE during ${point} fences ${blocked}`, async () => {
      const world = open();
      if (blocked === "reportSchema") {
        await world.connector.sync();
        world.cmssy.operator.requestSchema("mugs");
      }
      const life = world.boot();
      await life.claim();
      world.request("RESUME", ["LISTINGS"]);
      world.at(point, () => world.request("PAUSE"));
      await life.turn();
      assert.ok(world.points.includes(point));
      assert.ok(!world.points.includes(`cmssy.${blocked}:before`), "Metadata was sent after PAUSE.");
      assert.ok(!world.points.includes("cmssy.openCommands:before", world.points.lastIndexOf(point)));
    });

    for (const [point, remote, sends] of [
      ["connector.claiming", "PENDING", 0],
      ["connector.reporting", "CLAIMED", 1],
    ]) it(`a lost session at ${point} prevents the next command mutation`, async () => {
      const { world, life, commandId } = await running();
      world.at(point, () => { world.time.ms += 90_001; });
      await assert.rejects(life.turn(), { code: "LEASE_EXPIRED" });
      assert.equal(world.command(commandId), remote);
      assert.equal(world.writes, sends);
    });

    it("the command deadline can expire during the final runtime poll", async () => {
      const { world, life } = await running();
      world.at("cmssy.command:after", () => {
        world.execute = async (...args) => {
          const result = await world.runtime.execute(...args);
          if (result.integration.pollRuntime) for (let n = 0; n < 301; n++) world.clock();
          return result;
        };
      });
      await life.turn();
      assert.equal(world.writes, 0, "A fresh runtime heartbeat cannot renew the command lease.");
      assert.deepEqual(world.local(), ["CLAIMED"]);
    });

    // The gate is asked again after the claim is fsynced and the command re-read, directly before the write.
    it("a PAUSE after the fsync and the command re-read still prevents the write", async () => {
      const { world, life, commandId } = await running();
      world.at("cmssy.command:after", () => world.request("PAUSE"));
      await life.turn();
      assert.equal(world.writes, 0, "The write went out although the operator paused before it was sent.");
      assert.equal(world.command(commandId), "CLAIMED");
      assert.equal(world.connector.inFlight(), 1);
      assert.equal(world.connector.unresolved().length, 0, "Nothing was sent, so the claim must not be an unknown effect.");
      assert.deepEqual(world.local(), ["CLAIMED"], "A claim that never reached the marketplace was left looking like a write in progress.");
      assert.equal(life.status().desired, "PAUSED");
    });

    it("a lease lost after the fsync and the command re-read prevents the write", async () => {
      const { world, life, commandId } = await running();
      world.at("cmssy.command:after", () => { world.time.ms += 90_001; });
      await assert.rejects(life.turn(), { code: "LEASE_EXPIRED" });
      assert.equal(world.writes, 0, "A session past its lease wrote to the marketplace.");
      assert.equal(world.command(commandId), "CLAIMED");
      assert.equal(world.connector.unresolved().length, 0);
      assert.deepEqual(world.local(), ["CLAIMED"], "A lapsed session left a write-in-progress record that was never sent.");
    });

    it("the first unknown outcome stops the batch", async () => {
      const { world, life, commandId } = await running();
      const later = world.queue("MUG-2");
      world.failOnce("marketplace.apply:before");
      await life.turn();
      assert.equal(world.command(commandId), "UNKNOWN");
      assert.equal(world.command(later), "PENDING", "A second command ran behind an unknown first write.");
      assert.equal(world.writes, 1);
    });

    it("a refused claim is a failed sample, not a change", async () => {
      const { world, life, commandId } = await running();
      world.failOnce("cmssy.claimCommand:before", Object.assign(new Error("denied"), { code: "FORBIDDEN" }));
      await life.turn();
      assert.deepEqual(world.sample(), [{ stream: "LISTINGS", result: "AUTH_FAILED", changed: false, backlog: null }],
        "A command that was never claimed was reported as a successful change.");
      assert.equal(world.command(commandId), "PENDING");
      assert.equal(world.operator().unknown, false);
    });

    it("RECOVER keeps the acknowledgement back while a write is still in flight", async () => {
      const { world, life } = await running();
      world.stopFrom("marketplace.apply:after");
      await life.turn();
      assert.equal(world.connector.inFlight(), 1);
      world.request("RECOVER");
      await life.turn();
      assert.equal(world.operator().command.action, "RECOVER",
        "RECOVER was acknowledged although a marketplace write was never reconciled.");
    });

    it("turns never overlap: a second turn waits out the RECOVER readback", async () => {
      const { world, life, commandId } = await quarantined();
      world.request("RECOVER");
      const remote = world.cmssy.operator.command(commandId);
      let reading = 0;
      let most = 0;
      let started;
      const readingStarted = new Promise((resolve) => { started = resolve; });
      let release;
      const gate = new Promise((resolve) => { release = resolve; });
      world.cmssy.listings.command = async () => {
        started();
        most = Math.max(most, ++reading);
        await gate;
        reading -= 1;
        return remote;
      };
      const first = life.turn();
      await Promise.race([
        readingStarted,
        first.then(() => assert.fail("RECOVER completed without starting the readback.")),
        sleep(1500, undefined, { ref: false }).then(() => assert.fail("RECOVER did not start the readback.")),
      ]);
      const polls = () => world.runtime.calls.filter(({ field }) => field === "pollRuntime").length;
      const calls = polls();
      const second = life.turn();
      await sleep(20);
      const duringRead = polls();
      release();
      await Promise.all([first, second]);
      assert.equal(duringRead, calls, "The second turn polled while RECOVER was reading.");
      assert.ok(polls() > calls, "The queued turn never ran.");
      assert.equal(most, 1, "A second turn read back beside the first.");
    });

    it("RECOVER reads stop at the lease and leave the acknowledgement back", async () => {
      const { world } = await quarantined();
      world.cmssy.listings.command = () => new Promise(() => {});
      world.time.ms += 90_001;
      const short = world.boot({ leaseMs: 40 });
      await short.claim();
      world.request("RECOVER");
      let timeout;
      try {
        await Promise.race([
          short.turn(),
          new Promise((_, reject) => {
            timeout = setTimeout(() => reject(new Error("A readback held the turn past the lease.")), 1500);
          }),
        ]);
      } finally {
        clearTimeout(timeout);
      }
      assert.equal(world.operator().command.action, "RECOVER", "An unread command was acknowledged.");
    });

    it("a boot with a write still in flight checks the command without acknowledging it", async () => {
      const { world, life, commandId } = await running();
      world.stopFrom("marketplace.apply:after");
      await life.turn();
      const { writes } = world;
      world.heal();
      world.time.ms += 90_001;
      const reads = [];
      const read = world.cmssy.listings.command;
      world.cmssy.listings.command = (...args) => (reads.push(args), read(...args));
      const next = world.boot();
      await next.claim();
      world.request("RECOVER");
      await next.turn();
      assert.equal(world.operator().command.action, "RECOVER", "RECOVER was acknowledged over an unreconciled write.");
      assert.equal(world.writes, writes, "A restarted RECOVER wrote.");
      assert.deepEqual(reads, [[{ accountId: ACCOUNT, commandId }]]);
    });

    it("a stream the connector does not carry is never a success", async () => {
      const world = open();
      await world.prepare();
      const life = world.boot();
      await life.claim();
      world.request("RESUME", ["LISTINGS", "ORDERS"]);
      await life.turn();
      assert.deepEqual(world.sample().map(({ stream, result }) => [stream, result]),
        [["LISTINGS", "SUCCESS"], ["ORDERS", "FAILED"]]);
    });

    it("unresolved local work blocks a session that looks clean", async () => {
      const world = open();
      await world.prepare();
      world.failOnce("marketplace.apply:before");
      await world.connector.sync();
      const before = world.effects();
      const life = world.boot();
      await life.claim();
      world.request("RESUME", ["LISTINGS"]);
      await life.turn();
      assert.equal(world.operator().status, "UNKNOWN", "The journal holds an unsettled command but the runtime reported a clean run.");
      assert.deepEqual(world.effects(), before, "The connector synced past its own unresolved command.");
    });

    it("a state this client does not know stops it", async () => {
      const { world, life, commandId } = await running();
      const before = world.effects();
      world.execute = async (query, variables) => {
        const data = await world.runtime.execute(query, variables);
        if (data.integration.pollRuntime) data.integration.pollRuntime.desired = "DEGRADED";
        return data;
      };
      await assert.rejects(life.turn(), { code: "RESPONSE_MISMATCH" }, "A state from a newer contract was read as permission to run.");
      await assert.rejects(life.turn(), { code: "STOPPED" });
      assert.deepEqual(world.effects(), before);
      assert.equal(world.command(commandId), "PENDING");
    });

    it("a key-only client keeps working without the runtime", async () => {
      const world = open();
      const commandId = await world.prepare();
      world.runtime.revoke();
      const life = world.boot();
      await assert.rejects(life.claim(), { code: "TRANSPORT_FAILED" });
      await assert.rejects(life.turn(), { code: "STOPPED" }, "A refused runtime must not be retried or worked around.");
      assert.equal(world.command(commandId), "PENDING", "The lifecycle ran a command without a session.");
      await world.connector.sync();
      assert.equal(world.command(commandId), "SUCCEEDED", "Runtime control is opt-in: the old sync path must keep working.");
    });
  });
}
