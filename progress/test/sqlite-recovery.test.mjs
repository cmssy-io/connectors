import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { runEffect } from "cmssy-connector-progress/recovery";
import { openSqliteProgressStore } from "../src/sqlite.mjs";

const scope = { workspaceId: "ws", integrationId: "integration", accountId: "acc", environment: "SANDBOX", stream: "ORDERS" };
const resource = { marketplace: "demo", environment: "SANDBOX", sellerId: "seller", kind: "sale", resourceId: "order-1" };
const approvalFingerprint = "b".repeat(64);
const effect = { scope, resource, operationId: "event-1", kind: "order.import", fingerprint: "a".repeat(64), cursor: "after-1" };
const authority = { allowed: true, scope, resource, approvalFingerprint };
const proof = ({ scope, resource, operationId, kind, fingerprint }) =>
  ({ scope, resource, operationId, kind, fingerprint, status: "SUCCEEDED", receiptId: "remote-1" });
const config = { owner: "worker", ttlMs: 30000, effect, approvalFingerprint, authorize: () => authority };
const refused = (promise, code) => assert.rejects(promise, { name: "ProgressError", code });

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "recovery-"));
  const path = join(dir, "progress.db");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return {
    path,
    async open(requireLease = true) {
      const store = await openSqliteProgressStore({ path, requireLease });
      t.after(() => store.close());
      return store;
    },
  };
}

for (const [stream, kind] of [["ORDERS", "order.import"], ["PAYMENTS", "payment.capture"], ["INVENTORY", "stock.adjust"]]) {
  test(`${kind} survives SIGKILL after acceptance, an early miss and duplicate delivery`, async (t) => {
    const { path, open } = fixture(t);
    const input = { ...effect, kind, scope: { ...scope, stream } };
    const grant = { ...authority, scope: input.scope };
    const source = `
      import { appendFileSync } from "node:fs";
      import { runEffect } from "cmssy-connector-progress/recovery";
      import { openSqliteProgressStore } from "cmssy-connector-progress/sqlite";
      const path = process.argv[1];
      const store = await openSqliteProgressStore({ path, requireLease: true });
      await runEffect({
        ...${JSON.stringify(config)}, store, owner: "crash", ttlMs: 250, effect: ${JSON.stringify(input)},
        authorize: () => (${JSON.stringify(grant)}),
        async dispatch(request) {
          const receipt = await store.scope(request.scope).receipt(request.operationId);
          if (receipt?.status !== "PENDING") throw Error("missing durable intent");
          appendFileSync(path + ".receiver", JSON.stringify((${proof})(request)) + "\\n");
          process.kill(process.pid, "SIGKILL");
        },
      });`;
    const child = spawnSync(process.execPath, ["--input-type=module", "-e", source, path], {
      cwd: new URL("../", import.meta.url), encoding: "utf8", timeout: 5000,
    });
    assert.equal(child.signal, "SIGKILL", child.stderr);
    const receiver = () => readFileSync(path + ".receiver", "utf8").trim().split("\n").map(JSON.parse);
    assert.deepEqual(receiver(), [proof(input)], "receiver must record the exact request before the crash");
    await wait(300);
    const store = await open();
    const part = store.scope(input.scope);
    let sends = 0;
    const run = (options = {}) => runEffect({
      ...config, effect: input, store, authorize: () => grant, dispatch() { sends++; },
      readback: () => receiver()[0], ...options,
    });
    const misses = [];
    assert.equal((await run({ readback(request) { misses.push(request); return null; } })).status, "UNKNOWN");
    const { cursor, ...expected } = input;
    assert.deepEqual(misses, [expected]);
    assert.equal((await part.read()).pending, 1);
    assert.equal((await part.read()).cursor, null, "an early miss cannot skip the event");
    await refused(run({ effect: { ...input, operationId: "event-2" } }), "INTENT_CONFLICT");
    assert.equal((await run({ dispatch: undefined })).status, "SUCCEEDED");
    assert.equal((await run()).status, "SUCCEEDED");
    assert.equal(sends, 0, "a recovering or duplicate worker must never resend");
    assert.equal((await part.read()).cursor, "after-1");
    assert.deepEqual((await part.receipt("event-1")).result, { remoteId: "remote-1", code: "READBACK" });
  });
}

test("timeout stays UNKNOWN until a terminal receipt matches the entire request", async (t) => {
  const store = await fixture(t).open();
  const part = store.scope(scope);
  const run = (changes) => runEffect({ ...config, store, ...changes });
  assert.equal((await run({ dispatch() { throw Error("private provider text"); } })).status, "UNKNOWN");
  for (const mismatch of [
    { operationId: "other" }, { fingerprint: "c".repeat(64) }, { kind: "stock.adjust" },
    { scope: { ...scope, workspaceId: "other" } }, { resource: { ...resource, resourceId: "other" } },
    { status: "ACCEPTED" }, { status: "FAILED" }, { receiptId: undefined }, { errors: ["timeout"] },
  ]) {
    const result = await run({ readback: () => ({ ...proof(effect), ...mismatch }) });
    assert.equal(result.status, "UNKNOWN", `inconclusive evidence was accepted for ${Object.keys(mismatch)}`);
  }
  for (const change of [{ cursor: "later" }, { fingerprint: "f".repeat(64) }, { resource: { ...resource, resourceId: "other" } }])
    await refused(run({ effect: { ...effect, ...change }, readback: proof,
      authorize: () => ({ ...authority, resource: change.resource ?? resource }) }), "FINGERPRINT_CONFLICT");
  assert.equal((await part.read()).pending, 1);
  assert.equal((await run({ readback: () => ({ ...proof(effect), status: "REJECTED" }) })).status, "FAILED");
  assert.equal((await part.read()).cursor, null, "a rejection must not skip the failed event");
  assert.equal((await part.receipt("event-1")).status, "FAILED");
});

test("a previous owner cannot settle its delayed response or release a successor's lease", async (t) => {
  const store = await fixture(t).open();
  let next;
  const late = runEffect({ ...config, store, ttlMs: 150, async dispatch(request) {
    await wait(200);
    next = await store.claim({ resource, owner: "other", ttlMs: 30000 });
    return proof(request);
  } });
  await refused(late, "LEASE_LOST");
  assert.equal((await store.scope(scope).read()).pending, 1);
  assert.equal((await store.unresolved(next)).length, 1);
  await store.release(next);
  assert.equal((await runEffect({ ...config, store, readback: proof })).status, "SUCCEEDED");
});

test("current authority gates dispatch, recovery, settlement and cached receipts", async (t) => {
  const { open } = fixture(t);
  const store = await open();
  const calls = [];
  const run = (options) => runEffect({ ...config, store,
    dispatch(request) { calls.push("dispatch"); return proof(request); },
    readback(request) { calls.push("readback"); return proof(request); }, ...options,
  });
  const denied = (operation, change) => (phase) => phase === operation ? { ...authority, ...change } : authority;
  await refused(run({ store: await open(false) }), "LEASE_REQUIRED");
  await refused(run({ authorize: denied("DISPATCH", { approvalFingerprint: "f".repeat(64) }) }), "UNAUTHORIZED");
  assert.deepEqual(calls, []);
  assert.equal(await store.scope(scope).receipt("event-1"), null);
  await refused(run({ authorize: denied("SETTLE", { allowed: false }) }), "UNAUTHORIZED");
  await refused(run({ authorize: denied("READBACK", { resource: { ...resource, sellerId: "other" } }) }), "UNAUTHORIZED");
  await refused(run({ authorize: denied("READBACK", { scope: { ...scope, integrationId: "other" } }) }), "UNAUTHORIZED");
  assert.deepEqual(calls, ["dispatch"]);
  assert.equal((await store.scope(scope).read()).pending, 1);
  assert.equal((await run()).status, "SUCCEEDED");
  await refused(run({ authorize: () => ({ ...authority, allowed: false }) }), "UNAUTHORIZED");
  assert.deepEqual(calls, ["dispatch", "readback"]);
});

test("recovery alone cannot start work and a fresh dispatch commits once before redelivery", async (t) => {
  const store = await fixture(t).open();
  const part = store.scope(scope);
  const run = (callbacks) => runEffect({ ...config, store, ...callbacks });
  await refused(run({ readback: proof }), "NOT_PENDING");
  assert.equal((await part.read()).revision, 0);
  let sends = 0;
  const dispatch = (request) => { sends++; return proof(request); };
  const accepted = await run({ dispatch });
  assert.equal(accepted.status, "SUCCEEDED");
  assert.deepEqual(accepted.result, { remoteId: "remote-1", code: "DISPATCH" });
  assert.equal((await part.read()).cursor, "after-1");
  assert.deepEqual(await run({ dispatch }), accepted);
  assert.equal(sends, 1, "cached success must bypass the adapter");
});

test("expiry during authorization fences readback even before a takeover", async (t) => {
  const store = await fixture(t).open();
  const run = (options) => runEffect({ ...config, store, ...options });
  assert.equal((await run({ dispatch: () => null })).status, "UNKNOWN");
  let reads = 0;
  await refused(run({
    ttlMs: 150,
    async authorize(phase) {
      if (phase === "READBACK") await wait(200);
      return authority;
    },
    readback(request) { reads++; return proof(request); },
  }), "LEASE_EXPIRED");
  assert.equal(reads, 0, "expired ownership must stop the read, not just fence a late commit");
  assert.equal((await store.scope(scope).read()).pending, 1);
});

test("takeover after persisting intent but before dispatch stops the original worker", async (t) => {
  const store = await fixture(t).open();
  let next;
  let sends = 0;
  const delayed = {
    ...store,
    scope(...args) {
      const part = store.scope(...args);
      return {
        ...part,
        async begin(intent) {
          const saved = await part.begin(intent);
          await wait(200);
          next = await store.claim({ resource, owner: "other", ttlMs: 30000 });
          return saved;
        },
      };
    },
  };
  await refused(runEffect({
    ...config, store: delayed, ttlMs: 150,
    dispatch(request) { sends++; return proof(request); },
  }), "LEASE_LOST");
  assert.equal(sends, 0, "a delayed begin response cannot authorize an expired writer");
  assert.equal((await store.unresolved(next)).length, 1, "the successor must reconcile the interrupted intent");
  await store.release(next);
});

test("revoked dispatch after begin leaves a recoverable intent without sending", async (t) => {
  const store = await fixture(t).open();
  let sends = 0;
  await refused(runEffect({
    ...config, store,
    async authorize(phase) {
      if (phase === "DISPATCH" && (await store.scope(scope).read()).pending)
        return { ...authority, allowed: false };
      return authority;
    },
    dispatch(request) { sends++; return proof(request); },
  }), "UNAUTHORIZED");
  assert.equal(sends, 0);
  assert.equal((await store.scope(scope).read()).pending, 1);
});

test("a delayed renewal response cannot authorize an expired writer", async (t) => {
  const store = await fixture(t).open();
  let sends = 0;
  const delayed = { ...store, async renew(...args) {
    const renewed = await store.renew(...args);
    await wait(240);
    return renewed;
  } };
  await refused(runEffect({
    ...config, store: delayed, ttlMs: 180,
    dispatch(request) { sends++; return proof(request); },
  }), "LEASE_EXPIRED");
  assert.equal(sends, 0, "a late response cannot authorize external I/O");
  assert.equal((await store.scope(scope).read()).pending, 1);
});

test("operator block during renewal stops dispatch", async (t) => {
  const store = await fixture(t).open();
  let sends = 0;
  const blocked = { ...store, async renew(fence, ttlMs) {
    const renewed = await store.renew(fence, ttlMs);
    const part = store.scope(scope, renewed);
    await part.block({ expectedRevision: (await part.read()).revision, reason: "OPERATOR" });
    return renewed;
  } };
  await refused(runEffect({
    ...config, store: blocked,
    dispatch(request) { sends++; return proof(request); },
  }), "BLOCKED");
  assert.equal(sends, 0);
  assert.equal((await store.scope(scope).read()).pending, 1);
});

test("successful readback during operator block marks the missing checkpoint durably", async (t) => {
  const store = await fixture(t).open();
  const options = { ...config, store };
  const lost = await runEffect({ ...options, dispatch: () => undefined });
  assert.equal(lost.status, "UNKNOWN");
  const block = async (change) => {
    const fence = await store.claim({ resource, owner: "operator", ttlMs: 30000 });
    try {
      const part = store.scope(scope, fence);
      await change(part, (await part.read()).revision);
    } finally { await store.release(fence); }
  };
  await block((part, expectedRevision) => part.block({ expectedRevision, reason: "OPERATOR" }));
  const settled = await runEffect({ ...options, readback: proof });
  assert.equal(settled.status, "SUCCEEDED");
  assert.equal(settled.result.code, "READBACK_DEFERRED");
  await block((part, expectedRevision) => part.unblock({ expectedRevision, evidence: "a".repeat(64) }));
  assert.deepEqual(await runEffect(options), settled);
  assert.equal((await store.scope(scope).read()).cursor, null);
  await block((part, expectedRevision) => part.commit({ expectedRevision, cursor: "after-2" }));
  await runEffect(options);
  assert.equal((await store.scope(scope).read()).cursor, "after-2", "cached success must never rewind a newer checkpoint");
});

test("two resources racing for the same cursor stream cannot strand each other", async (t) => {
  const store = await fixture(t).open();
  const part = store.scope(scope);
  const second = { ...effect, operationId: "event-2", resource: { ...resource, resourceId: "order-2" }, cursor: "after-2" };
  let sends = 0;
  const options = {
    ...config, store, effect: second, dispatch(request) { sends++; return proof(request); },
    authorize: () => ({ ...authority, resource: second.resource }),
  };
  let overlap = true;
  await refused(runEffect({ ...options, async authorize(phase) {
    if (phase === "DISPATCH" && overlap) {
      overlap = false;
      await runEffect({ ...config, store, dispatch: () => null });
    }
    return options.authorize();
  } }), "REVISION_CONFLICT");
  await refused(runEffect(options), "INTENT_CONFLICT");
  assert.equal(sends, 0);
  assert.equal((await part.read()).pending, 1);
  assert.equal(await part.receipt(second.operationId), null);
  await runEffect({ ...config, store, readback: proof });
  assert.equal((await part.read()).cursor, effect.cursor);
  await runEffect(options);
  assert.equal((await part.read()).cursor, second.cursor);
  assert.equal(sends, 1);
});

test("a store clock offset cannot invalidate a timely renewal", async (t) => {
  const store = await fixture(t).open();
  const offset = { ...store, async renew(...args) {
    const renewed = await store.renew(...args);
    return { ...renewed, expiresAt: renewed.expiresAt - 60000 };
  } };
  const result = await runEffect({ ...config, store: offset, dispatch: proof });
  assert.equal(result.status, "SUCCEEDED");
  assert.equal((await store.scope(scope).read()).pending, 0);
});
