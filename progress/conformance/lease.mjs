import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { describe, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

const sha = (text) => createHash("sha256").update(text).digest("hex");
const RESOURCE = { marketplace: "allegro", environment: "SANDBOX", sellerId: "seller-1", kind: "seller", resourceId: "seller-1" };
// Two installations of one external seller: nothing in the scopes is shared except the environment.
const HERE = { workspaceId: "ws_1", integrationId: "int_1", environment: "SANDBOX", accountId: "acct_1", stream: "orders" };
const THERE = { workspaceId: "ws_2", integrationId: "int_2", environment: "SANDBOX", accountId: "acct_9", stream: "stock" };
const FRESH = { restoreId: null, revision: 0, mode: "ACTIVE", blockReason: null, evidence: null, pending: 0, cursor: null, cycle: null };
const TTL = 60000;
const intent = (operationId) => ({ operationId, fingerprint: sha(operationId), kind: "offer.publish" });
const done = (operationId) => ({ operationId, status: "SUCCEEDED" });
const claim = (store, owner, resource = RESOURCE) => store.claim({ resource, owner, ttlMs: TTL });

const rejects = (promise, code, why) =>
  assert.rejects(promise, (error) => {
    assert.equal(error.code, code, why);
    return true;
  }, why);

// Expiry is judged by the store clock, so the tests shorten the lease and wait instead of faking time.
async function expire(store, fence) {
  await store.renew(fence, 1);
  await sleep(40);
}

// Adapter contract: create(options) returns a new, empty, isolated store; reopen(store, options) opens the same storage again.
export function leaseConformance({ name, create, reopen }) {
  describe(`lease conformance: ${name}`, () => {
    test("only one of several racing workers gets the lease", async () => {
      const store = await create();
      const settled = await Promise.allSettled(["w-0", "w-1", "w-2", "w-3", "w-4", "w-5"].map((owner) => claim(store, owner)));
      const winners = settled.filter((result) => result.status === "fulfilled");
      assert.equal(winners.length, 1, "Exactly one racing claim may win; two fences for one resource is two writers.");
      assert.deepEqual(settled.filter((result) => result.status === "rejected").map((result) => result.reason.code), Array(5).fill("LEASE_HELD"), "Every losing claim must fail as LEASE_HELD, not as a storage error.");
      const fence = winners[0].value;
      assert.deepEqual({ ...fence, epoch: null, expiresAt: null }, { resource: RESOURCE, owner: fence.owner, generation: 1, epoch: null, expiresAt: null }, "The fence must be exactly this literal; it is passed back verbatim on every write.");
      assert.match(fence.epoch, /^[a-f0-9]{32}$/, "The fence must name the epoch that minted its generation.");
      assert.ok(Number.isSafeInteger(fence.expiresAt), "The fence must report the expiry on the store clock.");
      await rejects(claim(store, fence.owner), "LEASE_HELD", "A claim is never idempotent: a second claim by the same owner string would hand one fence to two processes.");
      assert.equal((await claim(store, "w-9", { ...RESOURCE, resourceId: "seller-2" })).generation, 1, "Another resource must be leased independently.");
    });

    test("the lease key ignores installation and stream, and every resource field is part of it", async () => {
      const store = await create();
      await claim(store, "w-1");
      for (const field of Object.keys(RESOURCE)) {
        const other = { ...RESOURCE, [field]: field === "environment" ? "PRODUCTION" : "other-1" };
        assert.equal((await claim(store, "w-2", other)).generation, 1, `A different ${field} must be a different lease.`);
      }
      await rejects(claim(store, "w-2", { ...RESOURCE }), "LEASE_HELD", "The same external resource must contend for one lease whoever asks.");
    });

    test("claims, fences and ttl are validated before anything is stored", async () => {
      const store = await create();
      const fence = await claim(store, "w-1");
      const { sellerId, ...partial } = RESOURCE;
      const cases = {
        "resource without sellerId": () => claim(store, "w-2", partial),
        "empty resource id": () => claim(store, "w-2", { ...RESOURCE, resourceId: "" }),
        "unknown environment": () => claim(store, "w-2", { ...RESOURCE, environment: "STAGING" }),
        "extra resource field": () => claim(store, "w-2", { ...RESOURCE, token: "abc" }),
        "resource id with a space": () => claim(store, "w-2", { ...RESOURCE, marketplace: "al legro" }),
        "missing owner": () => store.claim({ resource: RESOURCE, ttlMs: TTL }),
        "owner that is not a string": () => store.claim({ resource: RESOURCE, owner: { $ne: null }, ttlMs: TTL }),
        "zero ttl": () => store.claim({ resource: RESOURCE, owner: "w-2", ttlMs: 0 }),
        "fractional ttl": () => store.claim({ resource: RESOURCE, owner: "w-2", ttlMs: 1.5 }),
        "unbounded ttl": () => store.claim({ resource: RESOURCE, owner: "w-2", ttlMs: 3600001 }),
        "extra claim field": () => store.claim({ resource: RESOURCE, owner: "w-2", ttlMs: TTL, force: true }),
        "renew without ttl": () => store.renew(fence),
        "renew with an unbounded ttl": () => store.renew(fence, 3600001),
        "fence without epoch": () => store.renew({ ...fence, epoch: undefined }, TTL),
        "fence with generation zero": () => store.renew({ ...fence, generation: 0 }, TTL),
        "fence with an extra field": () => store.release({ ...fence, admin: true }),
        "null fence on a scope": () => store.scope(HERE, null),
        "fence for another environment": () => store.scope({ ...HERE, environment: "PRODUCTION" }, fence),
        "non boolean requireLease": () => create({ requireLease: "yes" }),
      };
      for (const [label, attempt] of Object.entries(cases))
        await rejects((async () => attempt())(), "INVALID", `Input must be refused as INVALID: ${label}.`);
      assert.deepEqual((await store.renew(fence, TTL)).generation, 1, "Refused input must not disturb the live lease.");
    });

    test("generations stay monotone through release, expiry and reopen", async () => {
      const store = await create();
      const first = await claim(store, "w-1");
      const renewed = await store.renew(first, TTL);
      assert.deepEqual({ ...renewed, expiresAt: null }, { ...first, expiresAt: null }, "Renewing must keep the generation: only a new claim changes hands.");
      assert.ok(renewed.expiresAt >= first.expiresAt, "Renewing must extend the lease on the store clock.");
      await store.release(first);
      await rejects(store.release(first), "LEASE_LOST", "A released fence is spent.");
      await rejects(store.renew(first, TTL), "LEASE_LOST", "A released lease must not be revived by its old fence.");
      const second = await claim(store, "w-2");
      assert.equal(second.generation, 2, "Release must not reset the generation, or a stale fence would match the next holder.");
      await expire(store, second);
      await rejects(store.renew(second, TTL), "LEASE_EXPIRED", "An expired lease must be claimed again, not renewed: nobody can prove it was not taken in between.");
      const third = await claim(await reopen(store), "w-3");
      assert.deepEqual([third.generation, third.epoch], [3, first.epoch], "Expiry and a reopen must continue the same generation sequence in the same epoch.");
      await rejects(store.renew(second, TTL), "LEASE_LOST", "A fence from an older generation must be refused once the lease moved on.");
      await rejects(store.renew({ ...third, owner: "w-2" }, TTL), "LEASE_LOST", "The current generation under another owner name is not the holder.");
      await rejects(store.renew({ ...third, epoch: "0".repeat(32) }, TTL), "LEASE_LOST", "The current generation under another epoch is not the holder.");
    });

    test("a guarded partition keeps the begin and commit contract while the lease is live", async () => {
      const store = await create();
      const fence = await claim(store, "w-1");
      const part = store.scope(HERE, fence);
      const receipt = { ...intent("op-1"), status: "PENDING", result: null, intentRevision: 1, outcomeRevision: null };
      assert.deepEqual(await part.begin(intent("op-1")), { created: true, revision: 1, receipt }, "A guarded begin must return what an unguarded one returns.");
      assert.deepEqual(await part.begin(intent("op-1")), { created: false, revision: 1, receipt }, "A retry under the same generation must return the stored receipt.");
      assert.deepEqual(await part.commit({ expectedRevision: 1, outcomes: [done("op-1")], mappings: [{ localId: "sku-1", remoteId: "offer-1" }], cursor: "evt-1" }), { ...FRESH, revision: 2, cursor: "evt-1" }, "A guarded commit must return the new state.");
      await rejects(part.commit({ expectedRevision: 1, cursor: "evt-2" }), "REVISION_CONFLICT", "The revision precondition must still hold under a lease.");
      assert.deepEqual([await part.read(), await part.mapping("sku-1"), await part.pending()], [{ ...FRESH, revision: 2, cursor: "evt-1" }, "offer-1", []], "Reads of a guarded partition must work as before.");
      assert.deepEqual(await store.scope(HERE).read(), await part.read(), "A guarded partition is the same partition, not a copy.");
    });

    test("a paused worker cannot write after its lease expired, even before anyone takes over", async () => {
      const store = await create();
      const fence = await claim(store, "w-1");
      const part = store.scope(HERE, fence);
      await part.begin(intent("op-1"));
      await expire(store, fence);
      const before = await store.snapshot();
      const writes = {
        begin: () => part.begin(intent("op-2")),
        "begin retry": () => part.begin(intent("op-1")),
        "outcome commit": () => part.commit({ expectedRevision: 1, outcomes: [done("op-1")] }),
        "cursor commit": () => part.commit({ expectedRevision: 1, cursor: "evt-1" }),
        block: () => part.block({ expectedRevision: 1, reason: "OPERATOR" }),
        unblock: () => part.unblock({ expectedRevision: 1, evidence: sha("e") }),
      };
      for (const [label, attempt] of Object.entries(writes))
        await rejects(attempt(), "LEASE_EXPIRED", `An expired lease must refuse ${label}: the store clock decides, not the worker that slept.`);
      assert.deepEqual(await store.snapshot(), before, "Refused writes must store nothing.");
      assert.equal((await part.read()).pending, 1, "Reads need no lease.");
    });

    test("a stale generation is refused after takeover and the new holder's state stands", async () => {
      const store = await create();
      const old = await claim(store, "w-1");
      const stale = store.scope(HERE, old);
      await stale.begin(intent("op-1"));
      await expire(store, old);
      const fence = await claim(store, "w-2");
      const part = store.scope(HERE, fence);
      await part.commit({ expectedRevision: 1, outcomes: [{ operationId: "op-1", status: "FAILED", result: { code: "NOT_FOUND_REMOTE" } }] });
      await rejects(stale.commit({ expectedRevision: 2, outcomes: [done("op-1")] }), "LEASE_LOST", "A commit from the previous generation must be refused, whatever revision it carries.");
      await rejects(stale.commit({ expectedRevision: 2, cursor: "evt-old" }), "LEASE_LOST", "A stale cursor write must be refused.");
      await rejects(stale.begin(intent("op-2")), "LEASE_LOST", "A stale intent must be refused.");
      await rejects(store.scope(HERE, { ...fence, generation: 3 }).begin(intent("op-2")), "LEASE_LOST", "A generation that was never issued must be refused.");
      assert.deepEqual([await part.read(), (await part.receipt("op-1")).status], [{ ...FRESH, revision: 2 }, "FAILED"], "The refused stale writes must leave the new holder's outcome and revision untouched.");
      assert.deepEqual(await part.commit({ expectedRevision: 2, cursor: "evt-1" }), { ...FRESH, revision: 3, cursor: "evt-1" }, "The current holder must keep writing.");
    });

    for (const handover of ["release", "expiry"])
      test(`an unresolved intent blocks dispatch and cursors in every installation and stream after ${handover}`, async () => {
        const store = await create();
        const old = await claim(store, "w-1");
        await store.scope(HERE, old).begin(intent("op-1"));
        await (handover === "release" ? store.release(old) : expire(store, old));
        const fence = await claim(store, "w-2");
        const there = store.scope(THERE, fence);
        const here = store.scope(HERE, fence);
        await rejects(there.begin(intent("op-2")), "INTENT_CONFLICT", `A new dispatch in another installation must wait: the effect of the intent left behind may or may not have happened, and ${handover} cannot erase it.`);
        await rejects(here.begin(intent("op-2")), "INTENT_CONFLICT", "A new dispatch in the same partition must wait too.");
        await rejects(here.begin(intent("op-1")), "INTENT_CONFLICT", "A retry of the inherited intent hands back a PENDING receipt, which invites a second dispatch.");
        await rejects(there.commit({ expectedRevision: 0, cursor: "evt-1" }), "INTENT_CONFLICT", "A cursor in another stream must not move past an effect nobody has reconciled.");
        await rejects(there.commit({ expectedRevision: 0, cycle: { digest: sha("stock"), offset: 1, total: 2 } }), "INTENT_CONFLICT", "A stock cycle must not move either.");
        assert.deepEqual(await there.read(), FRESH, "Refused writes must not create the other partition.");
        assert.deepEqual(await store.unresolved(fence), [{ scope: HERE, operationId: "op-1", generation: 1 }], "The new holder must be able to find what it has to reconcile.");
        assert.equal((await there.commit({ expectedRevision: 0, mappings: [{ localId: "sku-1", remoteId: "offer-1" }] })).revision, 1, "Mappings stay writable, as in blocked mode, so reconciliation can record what it finds.");

        const other = await claim(store, "w-3", { ...RESOURCE, sellerId: "seller-2", resourceId: "seller-2" });
        assert.equal((await store.scope({ ...THERE, accountId: "acct_2" }, other).begin(intent("op-1"))).created, true, "Another seller's resource must not be held up.");

        await here.commit({ expectedRevision: 1, outcomes: [done("op-1")] });
        assert.deepEqual(await store.unresolved(fence), [], "A committed outcome settles the intent.");
        assert.equal((await there.begin(intent("op-2"))).created, true, "Dispatch must resume once the inherited intent has an outcome.");
        assert.equal((await here.commit({ expectedRevision: 2, cursor: "evt-1" })).cursor, "evt-1", "Cursors must resume too.");
      });

    test("one holder may work several streams at once under a single generation", async () => {
      const store = await create();
      const fence = await claim(store, "w-1");
      await store.scope(HERE, fence).begin(intent("op-1"));
      assert.equal((await store.scope(THERE, fence).begin(intent("op-2"))).created, true, "The holder's own in-flight work in one stream must not block its dispatch in another.");
      assert.equal((await store.scope({ ...THERE, stream: "prices" }, fence).commit({ expectedRevision: 0, cursor: "evt-1" })).cursor, "evt-1", "Nor a cursor in a stream with nothing pending.");
      assert.deepEqual(await store.unresolved(fence), [], "Only intents inherited from earlier generations need reconciling.");
    });

    test("an unguarded outcome settles a leased intent, so offline reconciliation unblocks the next holder", async () => {
      const store = await create();
      const old = await claim(store, "w-1");
      await store.scope(HERE, old).begin(intent("op-1"));
      await store.release(old);
      await store.scope(HERE).commit({ expectedRevision: 1, outcomes: [done("op-1")] });
      const fence = await claim(store, "w-2");
      assert.equal((await store.scope(THERE, fence).begin(intent("op-2"))).created, true, "An outcome written without a fence must still clear the intent it resolves.");
    });

    test("managed startup refuses pre-lease pending receipts until offline reconciliation", async () => {
      const legacy = await create();
      await legacy.scope(HERE).begin(intent("op-1"));
      const tracked = await claim(legacy, "w-1");
      await legacy.scope(THERE, tracked).begin(intent("op-1"));
      await legacy.release(tracked);
      await rejects(reopen(legacy, { requireLease: true }), "INTENT_CONFLICT",
        "A matching operation id in a different partition cannot cover a pre-lease pending receipt.");
      await legacy.scope(HERE).commit({ expectedRevision: 1, outcomes: [done("op-1")] });
      const store = await reopen(legacy, { requireLease: true });
      const next = await claim(store, "w-2");
      assert.deepEqual(await store.unresolved(next), [{ scope: THERE, operationId: "op-1", generation: 1 }],
        "An upgrade must keep attributed pending work available for reconciliation.");
    });

    test("another live resource cannot retry or settle a pending receipt", async () => {
      const store = await create({ requireLease: true });
      const a = await claim(store, "w-1");
      const b = await claim(store, "w-2", { ...RESOURCE, resourceId: "seller-2", sellerId: "seller-2" });
      const first = store.scope(HERE, a);
      const second = store.scope(HERE, b);
      await first.begin(intent("op-1"));
      await second.begin(intent("op-2"));
      await rejects(second.begin(intent("op-1")), "INTENT_CONFLICT", "A different lease cannot retry another resource's pending operation.");
      await rejects(second.commit({ expectedRevision: 2, outcomes: [done("op-2"), done("op-1")] }), "INTENT_CONFLICT",
        "A batch containing another resource's operation must be refused atomically.");
      assert.deepEqual((await first.pending()).map(row => row.operationId), ["op-1", "op-2"], "Both receipts must remain pending.");
      await store.release(a);
      assert.deepEqual(await store.unresolved(await claim(store, "w-3")), [{ scope: HERE, operationId: "op-1", generation: 1 }],
        "Another resource's rejected outcome must not erase the first holder's intent.");
      await second.commit({ expectedRevision: 2, outcomes: [done("op-2")] });
    });

    test("requireLease refuses every unfenced write", async () => {
      const store = await create({ requireLease: true });
      assert.deepEqual([store.requireLease, (await create()).requireLease], [true, false], "A store must say which mode it was opened in.");
      const open = store.scope(HERE);
      const writes = {
        begin: () => open.begin(intent("op-1")),
        commit: () => open.commit({ expectedRevision: 0, cursor: "evt-1" }),
        block: () => open.block({ expectedRevision: 0, reason: "OPERATOR" }),
        unblock: () => open.unblock({ expectedRevision: 0, evidence: sha("e") }),
        restore: async () => store.restore(await store.snapshot()),
      };
      for (const [label, attempt] of Object.entries(writes))
        await rejects(attempt(), "LEASE_REQUIRED", `A managed store must refuse an unfenced ${label}.`);
      assert.deepEqual([await open.read(), (await store.snapshot()).partitions], [FRESH, []], "Reads and snapshots need no lease, and the refusals stored nothing.");
      const fence = await claim(store, "w-1");
      assert.equal((await store.scope(HERE, fence).begin(intent("op-1"))).created, true, "A fenced write must pass.");
      assert.equal((await (await reopen(store)).scope(HERE).commit({ expectedRevision: 1, outcomes: [done("op-1")] })).revision, 2, "Opening without the option keeps the existing unfenced API for offline use.");
    });

    test("a restart keeps the lease, its generation and the intents it left behind", async () => {
      const first = await create();
      const fence = await claim(first, "w-1");
      await first.scope(HERE, fence).begin(intent("op-1"));
      const store = await reopen(first, { requireLease: true });
      await rejects(claim(store, "w-2"), "LEASE_HELD", "A restart must not free a live lease.");
      assert.equal((await store.scope(HERE, fence).begin(intent("op-1"))).created, false, "The fence is plain data: the holder may keep using it after a restart while it is live.");
      await expire(store, fence);
      const next = await claim(store, "w-1");
      assert.equal(next.generation, 2, "The restarted worker gets a new generation, never its old one.");
      await rejects(store.scope(THERE, next).begin(intent("op-2")), "INTENT_CONFLICT", "The intent left by the previous run must survive the restart and block dispatch.");
      await store.scope(HERE, next).commit({ expectedRevision: 1, outcomes: [done("op-1")] });
      assert.equal((await store.scope(THERE, next).begin(intent("op-2"))).created, true, "After reconciling its own leftover the restarted worker dispatches again.");
    });

    test("restore fails closed: fresh epoch, no inherited lease, every restored intent blocks", async () => {
      const source = await create();
      const sourceFence = await claim(source, "w-1");
      await seed(source, sourceFence);
      const snapshot = await source.snapshot();

      const target = await create();
      const early = await claim(target, "w-2");
      await target.restore(structuredClone(snapshot));
      await rejects(target.renew(early, TTL), "LEASE_LOST", "A lease taken before the restore must not survive it.");
      await rejects(target.renew(sourceFence, TTL), "LEASE_LOST", "A fence from the store the backup came from must mean nothing here.");
      const fence = await claim(target, "w-3");
      assert.equal(fence.generation, 1, "The restored store starts its own generation sequence.");
      assert.ok(![early.epoch, sourceFence.epoch].includes(fence.epoch), "The sequence must run under a fresh epoch, or generation 1 of an old fence would match.");
      for (const stale of [early, sourceFence, { ...sourceFence, epoch: fence.epoch, generation: 2 }])
        await rejects(target.scope(HERE, stale).commit({ expectedRevision: 2, outcomes: [done("op-1")] }), "LEASE_LOST", "A pre-restore fence must not write.");

      const here = target.scope(HERE, fence);
      const there = target.scope(THERE, fence);
      const { restoreId } = await here.read();
      await rejects(there.begin({ ...intent("op-9"), restoreId }), "BLOCKED", "Restored partitions stay blocked under a lease.");
      await there.unblock({ restoreId, expectedRevision: 1, evidence: sha("audit") });
      await rejects(there.begin({ ...intent("op-9"), restoreId }), "INTENT_CONFLICT", "The backup lost which resource the pending intent belonged to, so it must block every resource of its environment.");
      await rejects(there.commit({ restoreId, expectedRevision: 2, cursor: "evt-9" }), "INTENT_CONFLICT", "And every cursor.");
      assert.deepEqual(await target.unresolved(fence), [{ scope: HERE, operationId: "op-1", generation: null }], "A restored intent must be listed without a generation: nobody knows who began it.");
      const production = await claim(target, "w-4", { ...RESOURCE, environment: "PRODUCTION" });
      assert.deepEqual(await target.unresolved(production), [], "Another environment cannot share an external effect with it.");

      await here.commit({ restoreId, expectedRevision: 2, outcomes: [done("op-1")] });
      assert.equal((await there.begin({ ...intent("op-9"), restoreId })).created, true, "Dispatch resumes once the restored intent is reconciled.");
    });
  });
}

// One pending intent in HERE and one settled partition in THERE.
async function seed(store, fence) {
  await store.scope(THERE, fence).commit({ expectedRevision: 0, cursor: "evt-1" });
  await store.scope(HERE, fence).commit({ expectedRevision: 0, cursor: "evt-1" });
  await store.scope(HERE, fence).begin(intent("op-1"));
}
