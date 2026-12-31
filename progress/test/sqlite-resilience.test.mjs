import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createVault, openSqliteCredentials } from "../../credentials/index.mjs";
import { createFakeCmssy } from "../../runtime/fake-cmssy.mjs";
import { OPERATIONS, createRuntimeWorker } from "../../runtime/index.mjs";
import { runEffect } from "../src/recovery.mjs";
import { openSqliteProgressStore } from "../src/sqlite.mjs";

const success = { result: "SUCCESS", changed: true, backlog: 0 };
const env = "SANDBOX";
const canary = "synthetic-private-" + randomUUID();
const verify = (token) => token.startsWith(canary);
const proof = (request, receiptId) => ({ ...request, status: "SUCCEEDED", receiptId });

async function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "resilience-"));
  const files = [];
  const clock = { ms: 1_800_000_000_000 };
  const now = () => clock.ms;
  const keys = { old: randomBytes(32), fresh: randomBytes(32) };
  async function keep(opened) {
    const store = await opened;
    files.push(store);
    return store;
  }
  t.after(async () => {
    try {
      for (const file of files) await file.close();
      for (const name of readdirSync(dir))
        assert.equal(readFileSync(join(dir, name)).includes(canary), false, "A plaintext token reached the vault or progress store.");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  const progress = (name = "journal", requireLease = true) =>
    keep(openSqliteProgressStore({ path: join(dir, name), requireLease }));
  const vault = async (activeKeyId = "old") => createVault({
    store: await keep(openSqliteCredentials({ filename: join(dir, "vault") })), keys, activeKeyId, now,
  });
  const first = await vault();
  const store = await progress();

  async function binding(workspaceId, accountId) {
    const integrationId = "integration-1";
    const sellerId = "seller-" + accountId;
    const scope = { workspaceId, integrationId, environment: env, accountId, stream: "ORDERS" };
    const resource = { marketplace: "demo", environment: env, sellerId, kind: "sale", resourceId: "order-1" };
    const effect = { scope, resource, operationId: "event-1", kind: "order.import", fingerprint: "a".repeat(64), cursor: "after-1" };
    const approval = createFakeCmssy({ workspaceId, accountId, now, hostingMode: "MANAGED" });
    const { fingerprint, operator, execute } = approval;
    const connect = () => createRuntimeWorker({ execute, fingerprint, now });
    const send = (action) => operator.request({
      fingerprint, expectedVersion: operator.runtime().version, requestId: randomUUID(), action,
      ...(action === "RESUME" && { streams: ["ORDERS"] }),
    });
    const target = { workspaceId, integrationId, environment: env, accountId, marketplace: "demo", sellerId, clientId: "client" };
    const grant = first.scope(target);
    const tokens = (n) => ({
      accessToken: [canary, workspaceId, accountId, n].join("."),
      refreshToken: [canary, workspaceId, accountId, "refresh", n].join("."),
      expiresAt: now() + 600_000,
    });
    await grant.authorize(tokens(1), verify);
    const options = {
      store, effect, approvalFingerprint: fingerprint, owner: randomUUID(), ttlMs: 30_000,
      authorize: async () => ({ allowed: (await grant.status()).state === "ACTIVE", scope, resource, approvalFingerprint: fingerprint }),
    };
    return { scope, target, resource, grant, tokens, options, approval, connect, send };
  }

  return { binding, clock, store, progress, vault };
}

test("colliding operation IDs in two workspaces and two seller accounts keep separate authority, grants and receipts", async t => {
  const { binding, store } = await fixture(t);
  const owners = [];
  const sent = [];
  for (const ws of ["ws-a", "ws-b"]) {
    for (const account of ["account-a", "account-b"]) {
      const row = await binding(ws, account);
      const worker = row.connect();
      row.send("RESUME");
      await worker.claim();
      await worker.runOnce(async stream => {
        const receipt = await runEffect({ ...row.options, async dispatch(request) {
          const token = await row.grant.accessToken({ verify });
          assert.equal(token === row.tokens(1).accessToken, true, "The grant crossed a workspace or seller boundary.");
          sent.push([stream, request.scope.workspaceId, request.scope.accountId]);
          return proof(request, ws + "." + account);
        } });
        assert.equal(receipt.status, "SUCCEEDED");
        return success;
      });
      const report = row.approval.calls.filter(call => call.field === "reportRuntime").at(-1);
      owners.push({ ...row, report });
      assert.equal(row.approval.operator.runtime().streams[0].freshness, "FRESH", "A valid isolated dispatch did not report success.");
    }
  }
  assert.deepEqual(sent, [["ORDERS", "ws-a", "account-a"], ["ORDERS", "ws-a", "account-b"],
    ["ORDERS", "ws-b", "account-a"], ["ORDERS", "ws-b", "account-b"]]);
  for (const owner of owners) {
    const current = await owner.grant.accessToken({ verify });
    assert.ok(current === owner.tokens(1).accessToken, "A later authorization replaced an earlier grant.");
    const otherInstallation = createFakeCmssy({
      workspaceId: owner.scope.workspaceId, accountId: owner.scope.accountId,
      integrationId: "integration-2", hostingMode: "MANAGED", now: () => 1_800_000_000_000,
    });
    await assert.rejects(otherInstallation.execute(OPERATIONS.reportRuntime, owner.report.variables),
      { code: "STALE_APPROVAL" }, "A report crossed installations for the same seller.");
    for (const peer of owners.filter(row => row !== owner)) {
      await assert.rejects(runEffect({ ...peer.options, effect: owner.options.effect }), { code: "UNAUTHORIZED" },
        "A foreign grant read a cached receipt.");
      await assert.rejects(peer.approval.execute(OPERATIONS.reportRuntime, owner.report.variables),
        { code: "STALE_APPROVAL" }, "A foreign fingerprint reached another session's report handler.");
    }
    const replay = await runEffect({ ...owner.options });
    assert.equal(replay.result.remoteId, owner.scope.workspaceId + "." + owner.scope.accountId, "A peer replaced an approved receipt.");
  }
  assert.equal((await store.snapshot()).partitions.length, 4);
  assert.equal(JSON.stringify(owners.map(row => row.approval.calls)).includes(canary), false, "Reports contain a token.");
});

test("overlapping deploys quarantine a lost reply and recover only by exact receiver readback", async t => {
  const { binding, store, progress, clock } = await fixture(t);
  const { approval, options, connect, send, scope } = await binding("ws-a", "account-a");
  const receiver = [];
  const worker = connect();
  await worker.claim();
  send("RESUME");
  const part = store.scope(scope);
  let dispatchState;
  const view = await worker.runOnce(async () => {
    const result = await runEffect({ ...options, async dispatch(request) {
      dispatchState = {
        takeover: await connect().claim().catch(error => error.code),
        inFlight: approval.operator.runtime().inFlight,
        journal: (await part.receipt("event-1"))?.status,
      };
      receiver.push(proof(request, "order-ref"));
      throw Error(canary);
    } });
    if (result.status !== "SUCCEEDED") throw Error(canary);
    return success;
  });
  assert.deepEqual(dispatchState, { takeover: "TRANSPORT_FAILED", inFlight: 1, journal: "PENDING" },
    "Dispatch needs exclusive control, a reported outstanding check and a durable intent.");
  assert.equal(view.unknown, true, "A transport failure looked like a completed sale.");
  assert.equal(approval.operator.runtime().streams[0].lastSuccessAt, null);
  assert.equal(receiver.length, 1, "The receiver must have accepted the write before the reply was lost.");
  assert.equal((await part.read()).cursor, null);
  clock.ms += 90_001;
  const next = connect();
  await next.claim();
  send("RECOVER");
  let checks = 0;
  await next.runOnce(() => { checks++; return success; });
  assert.equal(checks, 0, "A replacement started ordinary work while RECOVER was pending.");
  const retry = {
    ...options, owner: next.workerId, store: await progress(),
    dispatch(request) { receiver.push(proof(request, "duplicate")); },
  };
  for (const answer of [null, { ...receiver[0], scope: { ...scope, accountId: "account-b" } }]) {
    const result = await runEffect({ ...retry, readback: () => answer });
    assert.equal(result.status, "UNKNOWN", "Missing or foreign evidence settled an unknown sale.");
    assert.equal((await part.read()).pending, 1);
  }
  const recovered = await runEffect({ ...retry, readback: () => receiver[0] });
  assert.deepEqual(recovered.result, { remoteId: "order-ref", code: "READBACK" });
  assert.equal((await part.read()).cursor, "after-1");
  assert.deepEqual(await runEffect(retry), recovered, "Redelivery forgot the terminal receipt.");
  assert.equal(receiver.length, 1, "Recovery duplicated an external write.");
  await next.report({ observed: "UNKNOWN", inFlight: 0, ack: true, streams: [] });
  assert.deepEqual(next.state().intake, [], "Readback does not approve restarting the binding.");
  assert.equal(JSON.stringify([approval.calls, approval.operator.runtime(), await store.snapshot()]).includes(canary), false,
    "A provider error escaped into reports or the logical backup.");
});

test("a competing refresh cannot overwrite the winning token, a key rotation or a revocation", async t => {
  const { binding, vault, store } = await fixture(t);
  const a = await binding("ws-a", "account-a");
  const b = await binding("ws-b", "account-b");
  const successor = (await vault("fresh")).scope(a.target);
  const refreshes = [];
  function hold(grant, n) {
    const entered = Promise.withResolvers();
    const exit = Promise.withResolvers();
    const refresh = async token => {
      refreshes.push(token === a.tokens(n).refreshToken ? n : "foreign");
      entered.resolve();
      return exit.promise;
    };
    return { entered: entered.promise, finish: () => exit.resolve(a.tokens(n + 1)),
      token: grant.accessToken({ force: true, verify, refresh }) };
  }
  const first = hold(a.grant, 1);
  await first.entered;
  await assert.rejects(successor.accessToken({ force: true, verify, refresh() {
    refreshes.push("duplicate");
    return a.tokens(3);
  } }), { code: "REFRESH_UNRESOLVED" });
  assert.deepEqual(await successor.rotateKey(), { rotated: true, keyId: "fresh" });
  first.finish();
  assert.equal((await first.token) === a.tokens(2).accessToken, true, "Refresh returned a discarded token.");
  assert.equal((await a.grant.status()).keyId, "fresh", "The old deployment wrote the old key over the rotation.");
  const late = hold(successor, 2);
  await late.entered;
  await a.grant.disconnect();
  late.finish();
  await assert.rejects(late.token, { code: "SUPERSEDED" });
  await assert.rejects(successor.accessToken({ verify }), { code: "NOT_CONNECTED" });
  assert.deepEqual(refreshes, [1, 2], "A consumed token was reused or sent to the wrong seller.");
  const sent = [];
  await assert.rejects(runEffect({ ...a.options, dispatch: request => sent.push(request) }), { code: "UNAUTHORIZED" });
  assert.deepEqual(sent, []);
  assert.equal(await store.scope(a.scope).receipt("event-1"), null, "A revoked grant created a new intent.");
  assert.equal((await b.grant.accessToken({ verify })) === b.tokens(1).accessToken, true, "A peer's grant was replaced.");
  a.approval.revoke();
  await assert.rejects(a.connect().claim(), { code: "TRANSPORT_FAILED" });
  assert.equal((await b.connect().claim()).generation, 1, "A tenant revocation invalidated an unrelated session.");
});

test("restoring an older backup rejects the old epoch and blocks a write invisible in the journal", async t => {
  const { binding, progress, store } = await fixture(t);
  const a = await binding("ws-a", "account-a");
  const b = await binding("ws-b", "account-b");
  await runEffect({ ...b.options, dispatch: request => proof(request, "peer-ref") });
  const claim = { owner: "worker", resource: a.resource, ttlMs: 30_000 };
  const old = await store.claim(claim);
  const backup = await store.snapshot();
  await store.release(old);
  const external = [];
  const dispatch = request => {
    const accepted = proof(request, "order-ref");
    external.push(accepted);
    return accepted;
  };
  assert.equal((await runEffect({ ...a.options, dispatch })).status, "SUCCEEDED");
  await a.grant.disconnect();
  const target = await progress("restored", false);
  await target.restore(backup);
  const restored = await progress("restored");
  const next = await restored.claim(claim);
  assert.equal(next.generation, old.generation, "The fixture must exercise the same owner and generation across restore.");
  assert.notEqual(next.epoch, old.epoch, "The old deployment retained a usable write fence.");
  await assert.rejects(restored.release(old), { code: "LEASE_LOST" });
  await restored.release(next);

  const part = restored.scope(a.scope);
  assert.equal((await part.read()).blockReason, "RESTORED");
  assert.equal(await part.receipt("event-1"), null, "The fixture must restore a point before acceptance.");
  assert.equal((await a.grant.status()).state, "DISCONNECTED", "Progress restore resurrected a revoked seller grant.");
  const replay = { ...a.options, store: restored, dispatch };
  await assert.rejects(runEffect(replay), { code: "UNAUTHORIZED" });
  await a.grant.authorize(a.tokens(2), verify);
  await assert.rejects(runEffect(replay), { code: "BLOCKED" });
  await assert.rejects(runEffect({ ...replay, dispatch: undefined, readback: () => external[0] }), { code: "NOT_PENDING" },
    "An unrecorded intent cannot be settled automatically from a pre-write snapshot.");
  assert.equal(external.length, 1, "An accepted operation missing from the snapshot was sent again.");
  assert.equal((await part.read()).cursor, null, "A gap in receiver history was acknowledged.");
  const peer = restored.scope(b.scope);
  assert.equal((await peer.receipt("event-1")).result.remoteId, "peer-ref", "Restore lost or reassigned a peer's receipt.");
  assert.equal((await peer.read()).mode, "BLOCKED", "A restored account resumed without reconciliation.");
});
