import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { resolutionDigest, resolveEffect, runEffect } from "cmssy-connector-progress/recovery";
import { openSqliteProgressStore } from "../src/sqlite.mjs";

const scope = { workspaceId: "ws", integrationId: "integration", accountId: "acc", environment: "SANDBOX", stream: "ORDERS" };
const resource = { marketplace: "demo", environment: "SANDBOX", sellerId: "seller", kind: "sale", resourceId: "order-1" };
const approvalFingerprint = "b".repeat(64);
const evidenceDigest = "e".repeat(64);
const effect = { scope, resource, operationId: "event-1", kind: "order.import", fingerprint: "a".repeat(64), cursor: "after-1" };
const request = { scope, resource, operationId: "event-1", kind: "order.import", fingerprint: "a".repeat(64) };
const authority = { allowed: true, scope, resource, approvalFingerprint };
const grant = { allowed: true, operation: "effect.resolve", actor: "operator-7", evidenceDigest, ...request };
const entry = { ...request, status: "SUCCEEDED", receiptId: "remote-1", actor: "operator-7", evidenceDigest };
const worker = { owner: "worker", ttlMs: 30000, effect, approvalFingerprint, authorize: () => authority };
const config = {
  owner: "console", ttlMs: 30000, effect, approvalFingerprint, authorize: () => authority,
  actor: "operator-7", evidenceDigest, authorizeOperator: () => grant, evidence: () => entry,
};
// What an external auditor computes from its own entry, written out here instead of calling the package.
const auditDigest = (status, cursor = "after-1") => createHash("sha256").update(JSON.stringify([
  "resolution-v1",
  {
    scope: { workspaceId: "ws", integrationId: "integration", environment: "SANDBOX", accountId: "acc", stream: "ORDERS" },
    resource: { marketplace: "demo", environment: "SANDBOX", sellerId: "seller", kind: "sale", resourceId: "order-1" },
    operationId: "event-1", kind: "order.import", fingerprint: "a".repeat(64),
  },
  cursor, status, "remote-1", "operator-7", "e".repeat(64),
])).digest("hex");
const refused = (promise, code) => assert.rejects(promise, { name: "ProgressError", code });

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "resolution-"));
  const path = join(dir, "progress.db");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return async (requireLease = true) => {
    const store = await openSqliteProgressStore({ path, requireLease });
    t.after(() => store.close());
    return store;
  };
}

async function ambiguous(t) {
  const open = fixture(t);
  const store = await open();
  const lost = await runEffect({ ...worker, store, dispatch() { throw Error("timeout"); } });
  assert.equal(lost.status, "UNKNOWN");
  const part = store.scope(scope);
  const before = await part.read();
  assert.equal(before.pending, 1);
  const untouched = async (message) => {
    assert.deepEqual(await part.read(), before, message);
    assert.equal((await part.receipt("event-1")).status, "PENDING", message);
  };
  return { open, store, part, untouched, resolve: (changes) => resolveEffect({ ...config, store, ...changes }) };
}

test("an operator settles an ambiguous effect once, without sending, and leaves an auditable receipt", async (t) => {
  const { open, store, part, resolve } = await ambiguous(t);
  const calls = [];
  const sent = (name) => (...args) => { calls.push(name); return { ...request, status: "SUCCEEDED", receiptId: "forged" }; };
  const phases = [];
  const options = {
    dispatch: sent("dispatch"), readback: sent("readback"),
    authorizeOperator(phase, target) { phases.push([phase, target]); return grant; },
    evidence(target) { calls.push(target); return entry; },
  };
  const settled = await resolve(options);
  assert.deepEqual(calls, [request], "resolution reads the audit entry for the exact request and never reaches a worker callback");
  assert.deepEqual(phases, [["INSPECT", request], ["READBACK", request], ["SETTLE", request]],
    "the operator grant is re-read before inspection, before the evidence and before the commit");
  assert.equal(settled.status, "SUCCEEDED");
  assert.deepEqual(settled.result, { remoteId: auditDigest("SUCCEEDED"), code: "OPERATOR" },
    "the receipt must carry the digest an auditor derives from request, outcome, receiver receipt, actor and evidence");
  assert.equal(resolutionDigest({ effect, status: "SUCCEEDED", receiptId: "remote-1", actor: "operator-7", evidenceDigest }),
    auditDigest("SUCCEEDED"));
  assert.notEqual(resolutionDigest({ effect, status: "SUCCEEDED", receiptId: "remote-1", actor: "operator-8", evidenceDigest }),
    auditDigest("SUCCEEDED"), "another actor must not verify against this receipt");
  for (const change of [{ status: "FAILED" }, { receiptId: undefined }, { actor: undefined }, { evidenceDigest: [evidenceDigest] }])
    assert.throws(() => resolutionDigest({ effect, status: "SUCCEEDED", receiptId: "remote-1", actor: "operator-7", evidenceDigest, ...change }),
      { name: "ProgressError", code: "INVALID" }, `an auditor got a digest for an entry with a bad ${Object.keys(change)}`);
  assert.deepEqual(await (await open()).scope(scope).receipt("event-1"), settled, "the audit must survive in the stored receipt");
  const after = await part.read();
  assert.equal(after.pending, 0);
  assert.equal(after.cursor, "after-1");

  const replays = [
    await resolve(options),
    await resolve({ ...options, actor: "operator-9", evidenceDigest: "d".repeat(64),
      authorizeOperator: () => ({ ...grant, actor: "operator-9", evidenceDigest: "d".repeat(64) }),
      evidence: sent("late evidence") }),
    await runEffect({ ...worker, store, dispatch: sent("dispatch"), readback: sent("readback") }),
  ];
  for (const replay of replays) assert.deepEqual(replay, settled, "a replay returns the first durable resolution");
  assert.deepEqual(calls, [request], "a replay must not read evidence, send or read back again");
  assert.deepEqual(await part.read(), after, "a replay must not change partition progress");
});

test("the operator needs a current grant of its own for this exact resolution", async (t) => {
  const { part, untouched, resolve } = await ambiguous(t);
  let reads = 0;
  const evidence = () => { reads++; return entry; };
  const { operationId, ...unbound } = grant;
  const denials = {
    "worker grant reused": authority,
    "missing grant": null,
    revoked: { ...grant, allowed: false },
    "truthy but not true": { ...grant, allowed: "yes" },
    "grant for another operation": { ...grant, operation: "effect.dispatch" },
    "another actor": { ...grant, actor: "operator-8" },
    "other evidence": { ...grant, evidenceDigest: "d".repeat(64) },
    "other workspace": { ...grant, scope: { ...scope, workspaceId: "other" } },
    "other seller": { ...grant, resource: { ...resource, sellerId: "other" } },
    "other operation id": { ...grant, operationId: "event-2" },
    "other kind": { ...grant, kind: "stock.adjust" },
    "other request": { ...grant, fingerprint: "c".repeat(64) },
    "no operation id": unbound,
    "wider grant": { ...grant, any: true },
  };
  assert.equal(Object.keys(denials).length, 14);
  for (const [name, reply] of Object.entries(denials))
    for (const denied of ["INSPECT", "READBACK", "SETTLE"]) {
      await refused(resolve({ evidence, authorizeOperator: (phase) => (phase === denied ? reply : grant) }), "UNAUTHORIZED");
      await untouched(`${name} at ${denied} settled the effect`);
    }
  assert.equal(reads, 14, "evidence is read only once inspection and readback are both authorized");
  await refused(resolve({ evidence, authorizeOperator() { throw Error("identity provider text"); } }), "UNAUTHORIZED");
  await refused(resolve({ evidence, authorizeOperator: undefined }), "UNAUTHORIZED");
  await untouched("an unavailable operator identity settled the effect");
  assert.equal((await resolve({ evidence })).status, "SUCCEEDED");
  assert.equal((await part.read()).pending, 0);
});

test("an operator grant adds no authority the integration, the lease or the store withholds", async (t) => {
  const { open, store, untouched, resolve } = await ambiguous(t);
  let reads = 0;
  const evidence = () => { reads++; return entry; };
  for (const denied of ["INSPECT", "READBACK", "SETTLE"])
    for (const change of [{ allowed: false }, { approvalFingerprint: "f".repeat(64) }, { resource: { ...resource, sellerId: "other" } },
      { scope: { ...scope, integrationId: "other" } }]) {
      await refused(resolve({ evidence, authorize: (phase) => (phase === denied ? { ...authority, ...change } : authority) }), "UNAUTHORIZED");
      await untouched(`operator grant overrode integration ${Object.keys(change)} at ${denied}`);
    }
  assert.equal(reads, 4, "only a refusal at settlement may follow an evidence read");
  await refused(resolve({ evidence, store: await open(false) }), "LEASE_REQUIRED");
  const held = await store.claim({ resource, owner: "worker", ttlMs: 30000 });
  await refused(resolve({ evidence }), "LEASE_HELD");
  await store.release(held);
  await refused(resolve({ evidence, effect: { ...effect, operationId: "event-2" },
    authorizeOperator: () => ({ ...grant, operationId: "event-2" }) }), "NOT_PENDING");
  for (const change of [{ cursor: "later" }, { fingerprint: "f".repeat(64) }, { kind: "stock.adjust" }]) {
    const other = { ...effect, ...change };
    const target = { ...request, kind: other.kind, fingerprint: other.fingerprint };
    await refused(resolve({ effect: other, authorizeOperator: () => ({ ...grant, ...target }), evidence: () => ({ ...entry, ...target }) }),
      "FINGERPRINT_CONFLICT");
  }
  assert.equal(reads, 4);
  await untouched("a resolution for a different request settled the pending one");
  assert.equal(await store.scope(scope).receipt("event-2"), null, "resolution must not create an intent");
});

test("only terminal evidence for this request, actor and digest settles it", async (t) => {
  const { store, untouched, resolve } = await ambiguous(t);
  const inconclusive = {
    absent: null,
    nothing: undefined,
    empty: {},
    "no receiver receipt": { ...entry, receiptId: undefined },
    "malformed receiver receipt": { ...entry, receiptId: "not an id" },
    "accepted is not terminal": { ...entry, status: "ACCEPTED" },
    "unknown is not terminal": { ...entry, status: "UNKNOWN" },
    "stored status spelling": { ...entry, status: "FAILED" },
    "no status": { ...entry, status: undefined },
    "another actor": { ...entry, actor: "operator-8" },
    "no actor": { ...entry, actor: undefined },
    "other evidence": { ...entry, evidenceDigest: "d".repeat(64) },
    "no evidence digest": { ...entry, evidenceDigest: undefined },
    "other operation": { ...entry, operationId: "event-2" },
    "other request": { ...entry, fingerprint: "c".repeat(64) },
    "other kind": { ...entry, kind: "stock.adjust" },
    "other workspace": { ...entry, scope: { ...scope, workspaceId: "other" } },
    "other resource": { ...entry, resource: { ...resource, resourceId: "order-2" } },
    "unverified extra": { ...entry, note: "stock is zero" },
  };
  assert.equal(Object.keys(inconclusive).length, 19);
  for (const [name, reply] of Object.entries(inconclusive)) {
    assert.deepEqual(await resolve({ evidence: () => reply }), { status: "UNKNOWN" }, `${name} was accepted as evidence`);
    await untouched(`${name} settled the effect`);
  }
  assert.deepEqual(await resolve({ evidence() { throw Error("audit unavailable"); } }), { status: "UNKNOWN" });
  await untouched("an unavailable audit settled the effect");

  const generation = async () => {
    const fence = await store.claim({ resource, owner: "probe", ttlMs: 30000 });
    await store.release(fence);
    return fence.generation;
  };
  const claims = await generation();
  const invalid = {
    "zero digest": { evidenceDigest: "0".repeat(64) },
    "no digest": { evidenceDigest: undefined },
    "short digest": { evidenceDigest: "e".repeat(63) },
    "request fingerprint as evidence": { evidenceDigest: effect.fingerprint },
    "approval as evidence": { evidenceDigest: approvalFingerprint },
    "stored intent digest as evidence": { evidenceDigest: (await store.scope(scope).receipt("event-1")).fingerprint },
    "digest wrapped in a list": { evidenceDigest: [evidenceDigest] },
    "no actor": { actor: undefined },
    "malformed actor": { actor: "operator 7" },
    "no evidence source": { evidence: undefined },
  };
  assert.equal(Object.keys(invalid).length, 10);
  assert.notEqual(invalid["stored intent digest as evidence"].evidenceDigest, effect.fingerprint);
  for (const [name, change] of Object.entries(invalid)) {
    const digest = "evidenceDigest" in change ? change.evidenceDigest : evidenceDigest;
    const by = "actor" in change ? change.actor : "operator-7";
    await refused(resolve({
      authorizeOperator: () => ({ ...grant, actor: by, evidenceDigest: digest }),
      evidence: () => ({ ...entry, actor: by, evidenceDigest: digest }), ...change,
    }), "INVALID");
    await untouched(`${name} settled the effect`);
  }
  assert.equal(await generation(), claims + 1, "malformed input is refused before the resource is claimed");
});

test("a verified rejection is recorded as failed and never passes the checkpoint", async (t) => {
  const { part, resolve } = await ambiguous(t);
  const settled = await resolve({ evidence: () => ({ ...entry, status: "REJECTED" }) });
  assert.equal(settled.status, "FAILED");
  assert.deepEqual(settled.result, { remoteId: auditDigest("REJECTED"), code: "OPERATOR" });
  assert.notEqual(auditDigest("REJECTED"), auditDigest("SUCCEEDED"), "the audit digest must commit to the outcome");
  const head = await part.read();
  assert.equal(head.pending, 0);
  assert.equal(head.cursor, null, "a rejection must not skip the failed event");
});

test("resolution inside an operator block settles the receipt and defers the checkpoint", async (t) => {
  const { store, part, resolve } = await ambiguous(t);
  const fence = await store.claim({ resource, owner: "console", ttlMs: 30000 });
  await store.scope(scope, fence).block({ expectedRevision: (await part.read()).revision, reason: "OPERATOR" });
  await store.release(fence);
  const settled = await resolve();
  assert.equal(settled.status, "SUCCEEDED");
  assert.deepEqual(settled.result, { remoteId: auditDigest("SUCCEEDED"), code: "OPERATOR_DEFERRED" });
  const head = await part.read();
  assert.equal(head.mode, "BLOCKED");
  assert.equal(head.cursor, null, "a blocked partition must not advance");
  assert.deepEqual(await resolve(), settled);
});

test("an effect without a checkpoint is audited under its own digest", async (t) => {
  const store = await fixture(t)();
  const { cursor, ...plain } = effect;
  assert.equal((await runEffect({ ...worker, store, effect: plain, dispatch: () => null })).status, "UNKNOWN");
  const settled = await resolveEffect({ ...config, store, effect: plain });
  assert.equal(settled.result.remoteId, auditDigest("SUCCEEDED", null));
  assert.notEqual(auditDigest("SUCCEEDED", null), auditDigest("SUCCEEDED"));
  assert.equal((await store.scope(scope).read()).cursor, null);
});

test("the audit and settlement use a single snapshot of the effect", async (t) => {
  const { resolve, part } = await ambiguous(t);
  let reads = 0;
  const unstable = { ...effect, get cursor() { return ++reads === 1 ? "after-1" : "after-2"; } };
  const receipt = await resolve({ effect: unstable });
  assert.equal(receipt.result.remoteId, auditDigest("SUCCEEDED"));
  assert.equal((await part.read()).cursor, "after-1");
  assert.equal(reads, 1);
});

test("operator replay needs a fresh grant and cannot bypass a worker lease", async (t) => {
  const { store, resolve, part } = await ambiguous(t);
  const receipt = await resolve();
  const after = await part.read();
  await refused(resolve({ authorizeOperator: () => ({ ...grant, allowed: false }) }), "UNAUTHORIZED");
  const held = await store.claim({ resource, owner: "worker", ttlMs: 30000 });
  await refused(resolve(), "LEASE_HELD");
  await store.release(held);
  assert.deepEqual(await resolve(), receipt);
  const next = await store.claim({ resource, owner: "other", ttlMs: 30000 });
  assert.equal(next.generation, held.generation + 2, "one replay acquires a lease even on a cached outcome");
  await store.release(next);
  assert.deepEqual(await part.read(), after);
});

test("a restored intent without a resource binding cannot be resolved online", async (t) => {
  const { store } = await ambiguous(t);
  const open = fixture(t);
  const offline = await open(false);
  await offline.restore(await store.snapshot());
  const restored = await open();
  let reads = 0;
  await refused(resolveEffect({ ...config, store: restored, evidence() { reads++; return entry; } }), "INTENT_CONFLICT");
  assert.equal(reads, 0);
  assert.equal((await restored.scope(scope).receipt(effect.operationId)).status, "PENDING");
});

test("a stale checkpoint cannot be replaced between audit and settlement", async (t) => {
  const { resolve, untouched } = await ambiguous(t);
  let reads = 0;
  const swapped = { ...effect, get cursor() { return ++reads === 1 ? "after-2" : "after-1"; } };
  await refused(resolve({ effect: swapped }), "FINGERPRINT_CONFLICT");
  await untouched("a valid second cursor cannot justify an invalid first one");
});

for (const [name, code, takeover] of [["a worker took over", "LEASE_LOST", true], ["the lease merely expired", "LEASE_EXPIRED", false]])
  test(`audit evidence that arrives after ${name} settles nothing`, async (t) => {
    const { store, part, untouched, resolve } = await ambiguous(t);
    let next;
    await refused(resolve({ ttlMs: 400, async evidence() {
      await new Promise((done) => setTimeout(done, 450));
      if (takeover) next = await store.claim({ resource, owner: "worker", ttlMs: 30000 });
      return entry;
    } }), code);
    await untouched("an operator without a live lease settled the effect from a late audit entry");
    next ??= await store.claim({ resource, owner: "worker", ttlMs: 30000 });
    assert.deepEqual((await store.unresolved(next)).map((row) => row.operationId), ["event-1"],
      "the late resolution released the successor's lease or dropped the intent it must reconcile");
    await store.release(next);
    const settled = await resolve();
    assert.deepEqual(settled.result, { remoteId: auditDigest("SUCCEEDED"), code: "OPERATOR" });
    assert.equal((await part.read()).cursor, "after-1");
  });
