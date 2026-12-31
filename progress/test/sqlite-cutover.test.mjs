import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  CutoverError, CutoverLog, EXPECTED_OFFERS, Machine, REQUIRED_REFS, RESOURCE, Receiver, SELLER, Worker,
  contentDigest, cutover, deactivate, readLedger, rollback, sha, safeCode,
} from "../scripts/cutover.mjs";
import { classify, selectMutants } from "../scripts/cutover-verdict.mjs";
import { openSqliteProgressStore } from "../src/sqlite.mjs";

// Synthetic ids only. Every file lives in a private temp directory removed after each test.
const WS = "ws-canary";
const scope = (stream, accountId = "acc-1") => ({ workspaceId: WS, integrationId: "int-1", environment: "SANDBOX", accountId, stream });
const SKUS = Array.from({ length: EXPECTED_OFFERS }, (_, i) => `sku-${String(i + 1).padStart(2, "0")}`);
const offerOf = (sku) => sku.replace("sku", "offer");
// A step that must succeed fails as an ASSERTION, never as a stray rejection: mutation runs tell the two apart.
const ok = (promise) => promise.catch((error) => assert.fail(`expected success, got ${error.code ?? error.message}`));
const refusal = (promise, code) => assert.rejects(promise, (error) => error instanceof CutoverError && error.code === code, code);

async function peek(path, fn) {
  const store = await openSqliteProgressStore({ path, readOnly: true });
  try {
    return await fn(await store.snapshot());
  } finally {
    await store.close();
  }
}
const same = (snapshot) => snapshot;
const modes = (snapshot) => snapshot.partitions.map((p) => `${p.mode}/${p.blockReason}`);
const receiptOf = (snapshot, id) => snapshot.partitions.flatMap((p) => p.receipts).find((r) => r.operationId === id);
const pendingOf = (snapshot) => snapshot.partitions.reduce((n, p) => n + p.pending, 0);
const evidence = (receiver, id, status = "SUCCEEDED", fingerprint = sha(id), kind = "offer.stock", at = scope("offers")) =>
  receiver.put({ scope: at, operationId: id, fingerprint, kind, status });
const ledgerStatus = (path) => readLedger(path)?.status ?? null;
const SELLER_FENCE = RESOURCE("seller");

// A process that ignores this rehearsal's gate: raw store handle, optionally under the seller lease.
async function rogue(path, work, { lease = true } = {}) {
  const store = await openSqliteProgressStore({ path, requireLease: lease });
  try {
    const fence = lease ? await store.claim({ resource: SELLER_FENCE, owner: "rogue", ttlMs: 60000 }) : undefined;
    const part = (at) => store.scope(at, fence);
    return await work(part);
  } finally {
    await store.close();
  }
}
const touch = (path, at, mappings) =>
  rogue(path, async (part) => {
    const p = part(at);
    const { revision, restoreId } = await p.read();
    await p.commit({ ...(restoreId && { restoreId }), expectedRevision: revision, mappings });
  }, { lease: false });

// extra: a partition of another account; orphan: a stored mapping the marketplace does not list; stray: a mapping outside "offers".
async function rig(t, { pending = [], extra = false, orphan = false, stray = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "cutover-"));
  const source = join(dir, "source.db");
  const seed = await openSqliteProgressStore({ path: source });
  const offers = seed.scope(scope("offers"));
  await offers.begin({ operationId: "op-seed", kind: "offer.stock", fingerprint: sha("op-seed") });
  await offers.commit({
    expectedRevision: 1, cursor: "evt-42", cycle: { digest: sha("catalog"), offset: 12, total: 12 },
    mappings: [...SKUS, ...(orphan ? ["sku-99"] : [])].map((sku) => ({ localId: sku, remoteId: offerOf(sku) })),
    outcomes: [{ operationId: "op-seed", status: "SUCCEEDED" }],
  });
  await seed.scope(scope("orders")).commit({ expectedRevision: 0, cursor: "ord-7", mappings: stray ? [{ localId: "sku-98", remoteId: "offer-98" }] : [] });
  if (extra) await seed.scope(scope("offers", "acc-2")).commit({ expectedRevision: 0, cursor: "evt-42" }); // other account, same cursor
  await seed.close();

  const receiver = new Receiver();
  receiver.cursors = { offers: "evt-42", orders: "ord-7" };
  const machine = new Machine(dir, source);
  assert.equal(await machine.boot(), 2);
  for (const op of pending) await machine.worker.send(scope("offers"), op, receiver, { crash: true });
  const market = { reads: 0, sellerId: SELLER, workspaceId: WS, skus: SKUS, offers: null };
  const cloudPath = join(dir, "cloud.db");
  const env = {
    machine, dir, receiver, market, log: new CutoverLog(), refs: [...REQUIRED_REFS], hasRef: () => true,
    expected: { workspaceId: WS, integrationId: "int-1", environment: "SANDBOX", accountId: "acc-1" },
    readOffers: async () => {
      market.reads++;
      return { sellerId: market.sellerId, workspaceId: market.workspaceId, offers: market.offers ?? market.skus.map((sku) => ({ sku, offerId: offerOf(sku) })) };
    },
    cloud: { path: cloudPath, writer: new Worker("cloud-writer", cloudPath, "seller"), refresh: new Worker("cloud-refresh", cloudPath, "refresh", join(dir, "cloud-refresh-unresolved")) },
  };
  t.after(async () => {
    for (const w of [machine.worker, machine.refresh, env.cloud.writer, env.cloud.refresh]) await w.kill();
    rmSync(dir, { recursive: true, force: true });
  });
  return env;
}
const writers = (env, kind) => [env.machine.worker, env.machine.refresh, env.cloud.writer, env.cloud.refresh].filter((w) => w.running && w.kind === kind).length;
const source = (env) => join(env.dir, "source.db");
const retryAt = (env, name) => {
  env.attempt = 2;
  env.cloud.path = env.cloud.writer.path = env.cloud.refresh.path = join(env.dir, name);
};

test("cutover drains, stops the old owners, restores 12/12 offers and enables one cloud writer", async (t) => {
  const env = await rig(t, { pending: ["op-pending"] });
  evidence(env.receiver, "op-pending");
  const before = await peek(env.machine.worker.path, contentDigest);
  const result = await ok(cutover(env));
  assert.equal(JSON.parse(readFileSync(env.machine.file, "utf8")).disabled, true, "disable must persist in the agent file");
  assert.deepEqual([env.machine.worker.running, env.machine.refresh.running], [false, false]);
  assert.equal(result.digest, before, "fidelity digest is taken before the pending intent is settled");
  const cloud = await peek(env.cloud.path, same);
  assert.deepEqual(modes(cloud), ["ACTIVE/null", "ACTIVE/null"]);
  assert.equal(receiptOf(cloud, "op-pending").status, "SUCCEEDED", "pending intent settled from receiver evidence");
  const offers = cloud.partitions.find((p) => p.scope.stream === "offers");
  assert.deepEqual([offers.mappings.length, offers.cursor, offers.pending], [12, "evt-42", 0]);
  assert.deepEqual(await peek(source(env), modes), ["BLOCKED/TRANSFER", "BLOCKED/TRANSFER"]);
  assert.equal(env.log.entries.find((e) => e.step === "cutover-1.readonly-check").offers, "12/12");
  assert.equal(env.cloud.writer.fence.generation, 2, "cutover held generation 1 and released it");
  assert.deepEqual([writers(env, "seller"), writers(env, "refresh")], [1, 1]);
  assert.equal(ledgerStatus(source(env)), "ENABLED");
});

test("reboot gate: a lost marker cannot start the old files or dispatch on a new stream", async (t) => {
  const env = await rig(t);
  await ok(cutover(env));
  assert.equal(await env.machine.reboot(), 0, "disabled agent starts nothing");
  assert.equal(writers(env, "seller"), 1);
  env.machine.setAgent(false); // hostile: marker lost or re-enabled by hand
  await assert.rejects(env.machine.reboot(), { code: "SOURCE_DEACTIVATED" });
  assert.deepEqual([env.machine.worker.running, env.machine.refresh.running], [false, false], "neither the writer nor a second refresh owner starts");
  const ghost = new Worker("ghost", source(env), "seller");
  await assert.rejects(ghost.start(), { code: "SOURCE_DEACTIVATED" });
  await assert.rejects(ghost.send(scope("stock"), "op-ghost", env.receiver), { code: "NOT_RUNNING" });
  assert.equal(env.receiver.calls, 0, "nothing reached the receiver");
  assert.deepEqual(await peek(source(env), (s) => s.partitions.map((p) => p.scope.stream)), ["offers", "orders"], "no new partition was created in the old file");
  await env.cloud.writer.send(scope("offers"), "op-cloud", env.receiver);
  assert.equal(env.receiver.calls, 1);
  await assert.rejects(new Worker("cloud-writer-2", env.cloud.path, "seller").start(), { code: "LEASE_HELD" });
});

test("send gate: a worker already running stops dispatching once its source is deactivated", async (t) => {
  const env = await rig(t);
  const other = join(env.dir, "other.db");
  const seed = await openSqliteProgressStore({ path: other });
  await seed.close();
  const w = new Worker("running-writer", other, "seller");
  await w.start();
  t.after(() => w.kill());
  await ok(w.send(scope("stock"), "op-before", env.receiver));
  deactivate(other);
  await assert.rejects(w.send(scope("stock"), "op-after", env.receiver), { code: "SOURCE_DEACTIVATED" });
  assert.equal(env.receiver.calls, 1);
  assert.deepEqual(env.receiver.ids(), ["op-before"]);
  assert.equal(receiptOf(await peek(other, same), "op-after"), undefined, "refused before an intent was even recorded");
});

test("a stale fence re-claims and retries the same operation once; a contested lease does not", async (t) => {
  const env = await rig(t);
  await ok(cutover(env));
  const writer = env.cloud.writer;
  await writer.store.release(writer.fence);
  const other = new Worker("other-writer", env.cloud.path, "seller");
  await other.start();
  await other.stop();
  const stale = writer.fence.generation;
  await writer.send(scope("offers"), "op-retry", env.receiver);
  assert.ok(writer.fence.generation > stale + 1, "writer re-claimed after losing the fence");
  assert.equal(env.receiver.calls, 1);
  await writer.store.release(writer.fence);
  await other.start();
  await assert.rejects(writer.send(scope("offers"), "op-blocked", env.receiver), { code: "LEASE_HELD" });
  assert.equal(env.receiver.has("op-blocked"), false);
  await other.kill();
});

test("replay: a committed operation id is never dispatched a second time", async (t) => {
  const env = await rig(t);
  await ok(cutover(env));
  await ok(env.cloud.writer.send(scope("offers"), "op-once", env.receiver));
  const receipt = await ok(env.cloud.writer.send(scope("offers"), "op-once", env.receiver));
  assert.equal(receipt?.status, "SUCCEEDED");
  assert.equal(receipt.operationId, "op-once");
  assert.equal(env.receiver.calls, 1, "one invocation, not one distinct id");
  await ok(env.cloud.writer.send(scope("offers"), "op-open", env.receiver, { crash: true }));
  await ok(env.cloud.writer.send(scope("offers"), "op-open", env.receiver));
  assert.equal(env.receiver.calls, 1, "an unknown pending intent is reconciled, not resent");
});

test("a dirty cursor is refused and both sides stay blocked", async (t) => {
  const env = await rig(t);
  env.receiver.cursors.offers = "evt-41";
  await refusal(cutover(env), "CURSOR_DIRTY");
  assert.deepEqual(await peek(env.cloud.path, modes), ["BLOCKED/RESTORED", "BLOCKED/RESTORED"]);
  assert.deepEqual(await peek(source(env), modes), ["BLOCKED/TRANSFER", "BLOCKED/TRANSFER"]);
  assert.equal(env.cloud.writer.running, false);
  assert.equal(env.log.entries.some((e) => e.step.endsWith("writes-enabled")), false);
});

test("a prior unknown stays pending until receiver evidence arrives, then a retried cutover finishes", async (t) => {
  const env = await rig(t, { pending: ["op-unknown", "op-rejected"] });
  await refusal(cutover(env), "UNRESOLVED_INTENT");
  assert.equal(await peek(env.cloud.path, pendingOf), 2);
  assert.equal(env.cloud.writer.running, false);
  assert.equal(ledgerStatus(source(env)), "ABORTED", "the destination was proved never active");
  evidence(env.receiver, "op-unknown");
  evidence(env.receiver, "op-rejected", "REJECTED");
  retryAt(env, "cloud-2.db");
  await ok(cutover(env));
  const cloud = await peek(env.cloud.path, same);
  assert.deepEqual([receiptOf(cloud, "op-unknown").status, receiptOf(cloud, "op-rejected").status], ["SUCCEEDED", "FAILED"]);
  assert.deepEqual(modes(cloud), ["ACTIVE/null", "ACTIVE/null"]);
  assert.equal(ledgerStatus(source(env)), "ENABLED");
  assert.equal(readLedger(source(env)).history.length, 1, "the aborted attempt is kept in the ledger");
});

test("failed readback and mismatched evidence leave the intent pending and refuse writes", async (t) => {
  for (const arrange of [
    (r) => (r.readbackFails = true),
    (r) => evidence(r, "op-1", "SUCCEEDED", sha("other")),
    (r) => evidence(r, "op-1", "PENDING"),
    (r) => evidence(r, "op-1", "SUCCEEDED", sha("op-1"), "offer.price"),
  ]) {
    const env = await rig(t, { pending: ["op-1"] });
    arrange(env.receiver);
    await refusal(cutover(env), "UNRESOLVED_INTENT");
    const cloud = await peek(env.cloud.path, same);
    assert.deepEqual([receiptOf(cloud, "op-1").status, modes(cloud)[0]], ["PENDING", "BLOCKED/RESTORED"]);
  }
});

test("evidence binding: another operation or another stream never settles a pending intent", async (t) => {
  const foreign = [
    ["another operation", (r) => (r.readback = async () => ({ scope: scope("offers"), operationId: "op-bar", fingerprint: sha("op-foo"), kind: "offer.stock", status: "SUCCEEDED" }))],
    ["another stream, hostile receiver", (r) => (r.readback = async () => ({ scope: scope("orders"), operationId: "op-foo", fingerprint: sha("op-foo"), kind: "offer.stock", status: "SUCCEEDED" }))],
    ["another account, hostile receiver", (r) => (r.readback = async () => ({ scope: scope("offers", "acc-2"), operationId: "op-foo", fingerprint: sha("op-foo"), kind: "offer.stock", status: "SUCCEEDED" }))],
    ["same id on another stream, honest receiver", (r) => evidence(r, "op-foo", "SUCCEEDED", sha("op-foo"), "offer.stock", scope("orders"))],
  ];
  for (const [name, arrange] of foreign) {
    const env = await rig(t, { pending: ["op-foo"] });
    arrange(env.receiver);
    await refusal(cutover(env), "UNRESOLVED_INTENT");
    const cloud = await peek(env.cloud.path, same);
    assert.equal(receiptOf(cloud, "op-foo").status, "PENDING", name);
    assert.equal(modes(cloud)[0], "BLOCKED/RESTORED", name);
  }
  const env = await rig(t, { pending: ["op-foo"] });
  evidence(env.receiver, "op-foo"); // the exact scope and operation
  await ok(cutover(env));
  assert.equal(receiptOf(await peek(env.cloud.path, same), "op-foo").status, "SUCCEEDED");
});

test("a write that lands between seal and export fails the fidelity digest", async (t) => {
  const env = await rig(t);
  env.afterSeal = () => rogue(env.machine.worker.path, async (part) => {
    // A blocked partition still accepts mappings under a lease; a process that ignores the gate is the one thing seal cannot stop.
    const p = part(scope("offers"));
    await p.commit({ expectedRevision: (await p.read()).revision, mappings: [{ localId: "sku-01", remoteId: null }] });
  });
  await refusal(cutover(env), "DIGEST_MISMATCH");
  assert.equal(env.cloud.writer.running, false);
  assert.deepEqual(await peek(env.cloud.path, modes), ["BLOCKED/RESTORED", "BLOCKED/RESTORED"]);
});

test("seller, workspace or offer mismatch blocks writes and the check only reads", async (t) => {
  const offers = (extra) => SKUS.map((sku, i) => (i === 11 ? extra : { sku, offerId: offerOf(sku) }));
  for (const [name, mutate, opts] of [
    ["eleven offers", (m) => (m.skus = SKUS.slice(1))],
    ["extra offer", (m) => (m.skus = [...SKUS, "sku-13"])],
    ["duplicated offers", (m) => (m.skus = Array(EXPECTED_OFFERS).fill(SKUS[0]))],
    ["other seller", (m) => (m.sellerId = "seller-2")],
    ["other workspace", (m) => (m.workspaceId = "ws-other")],
    ["empty offer object", (m) => (m.offers = offers({}))],
    ["offer with extra field", (m) => (m.offers = offers({ sku: SKUS[11], offerId: offerOf(SKUS[11]), price: 1 }))],
    ["numeric ids", (m) => (m.offers = offers({ sku: 12, offerId: 12 }))],
    ["unmapped pair", (m) => (m.offers = offers({ sku: SKUS[11], offerId: "offer-99" }))],
    ["no offer list", (m) => (m.offers = "none")],
    ["stored mapping the marketplace does not list", () => {}, { orphan: true }],
    ["mapping outside the offers stream", () => {}, { stray: true }],
  ]) {
    const env = await rig(t, opts);
    mutate(env.market);
    await refusal(cutover(env), "SELLER_MISMATCH");
    assert.equal(env.market.reads, 1, name);
    assert.deepEqual(await peek(env.cloud.path, modes), ["BLOCKED/RESTORED", "BLOCKED/RESTORED"], name);
  }
});

test("scope identity: another account in the source is refused before anything is sealed", async (t) => {
  const env = await rig(t, { extra: true });
  await refusal(cutover(env), "SCOPE_MISMATCH");
  assert.equal(existsSync(env.cloud.path), false, "nothing was exported");
  assert.equal(readLedger(source(env)), null);
  assert.ok((await peek(source(env), modes)).every((m) => m === "ACTIVE/null"), "source untouched");
  const other = await rig(t);
  other.expected.accountId = "acc-9";
  await refusal(cutover(other), "SCOPE_MISMATCH");
});

test("credential references: both expected references must be present and resolve", async (t) => {
  for (const [name, refs, hasRef] of [
    ["empty list", [], () => true],
    ["one missing", [REQUIRED_REFS[0]], () => true],
    ["unexpected extra", [...REQUIRED_REFS, "ref-other-1"], () => true],
    ["unresolvable", [...REQUIRED_REFS], (ref) => ref !== "ref-refresh-1"],
    ["not an array", undefined, () => true],
    ["async lookup says no", [...REQUIRED_REFS], async () => false],
    ["truthy non-boolean", [...REQUIRED_REFS], () => "yes"],
    ["lookup throws", [...REQUIRED_REFS], () => { throw new Error("vault down"); }],
  ]) {
    const env = await rig(t);
    Object.assign(env, { refs, hasRef });
    await refusal(cutover(env), "CREDENTIAL_REF_MISSING");
    assert.equal(env.cloud.writer.running, false, name);
    assert.equal(readLedger(source(env)), null, name);
    assert.ok((await peek(source(env), modes)).every((m) => m === "ACTIVE/null"), `${name}: nothing sealed`);
  }
});

test("handoff refuses while a refresh is unresolved or any old owner still holds a lease", async (t) => {
  const env = await rig(t);
  env.machine.refresh.unresolved = true;
  await refusal(env.machine.refresh.stop(), "REFRESH_UNRESOLVED");
  await refusal(cutover(env), "REFRESH_UNRESOLVED");
  assert.equal(readdirSync(env.dir).some((f) => f.endsWith("backup.json")), false, "nothing exported before the refresh settles");
  assert.deepEqual(await peek(source(env), modes), ["ACTIVE/null", "ACTIVE/null"]);
  env.machine.refresh.unresolved = false;
  await env.machine.worker.stop();
  const zombie = new Worker("zombie-writer", env.machine.worker.path, "seller");
  await zombie.start(); // a process the machine model does not know about
  await refusal(cutover(env), "WRITER_ALIVE");
  assert.equal(existsSync(env.cloud.path), false);
  await zombie.kill();
});

test("machine reconstruction keeps the disabled marker, the restored path and an unresolved refresh", async (t) => {
  const env = await rig(t);
  await env.machine.worker.stop(); // the old process objects are gone: only files survive
  await env.machine.refresh.stop(); // stopped, not running: still unresolved
  env.machine.refresh.unresolved = true;
  const rebuilt = new Machine(env.dir, "elsewhere.db");
  assert.equal(rebuilt.refresh.unresolved, true, "survives reconstruction");
  assert.equal(rebuilt.worker.path, source(env), "the saved path wins over the constructor argument");
  env.machine = rebuilt;
  await refusal(rebuilt.refresh.stop(), "REFRESH_UNRESOLVED");
  await refusal(cutover(env), "REFRESH_UNRESOLVED");
  assert.equal(existsSync(env.cloud.path), false, "no premature handover while the refresh is stopped and unresolved");
  rebuilt.refresh.unresolved = false;

  await ok(cutover(env));
  assert.equal(new Machine(env.dir, source(env)).agent().disabled, true, "reconstruction does not re-enable the agent");
  assert.equal(new Machine(env.dir, "elsewhere.db").worker.path, source(env), "disabling kept the saved path");
  assert.equal(await new Machine(env.dir, source(env)).boot(), 0);
  const restored = join(env.dir, "restored.db");
  await ok(rollback(env, restored));
  const again = new Machine(env.dir, source(env));
  assert.deepEqual([again.worker.path, again.refresh.path, again.agent().disabled], [restored, restored, false]);
});

test("in-flight work drains before the owner stops and a late send is refused cleanly", async (t) => {
  const env = await rig(t);
  let open;
  env.receiver.gate = new Promise((resolve) => (open = resolve));
  const flight = env.machine.worker.send(scope("offers"), "op-flight", env.receiver).then(() => "settled", (error) => error.code ?? error.message);
  const run = cutover(env);
  run.catch(() => {}); // a failing run is reported through the assertions below
  setTimeout(open, 50);
  await assert.rejects(env.machine.worker.send(scope("offers"), "op-late", env.receiver), { code: "ADMISSION_CLOSED" });
  await ok(run);
  assert.equal(await flight, "settled", "the in-flight send finished before the store closed");
  const cloud = await peek(env.cloud.path, same);
  assert.equal(receiptOf(cloud, "op-flight").status, "SUCCEEDED");
  assert.equal(receiptOf(cloud, "op-late"), undefined);
  assert.equal(pendingOf(cloud), 0);
  assert.equal(env.receiver.calls, 1);
});

test("exclusive transfer: a second cutover of the same sealed source cannot enable another writer", async (t) => {
  const env = await rig(t);
  await ok(cutover(env));
  const first = readLedger(source(env));
  retryAt(env, "cloud-2.db");
  await refusal(cutover(env), "TRANSFER_CLAIMED");
  assert.equal(existsSync(env.cloud.path), false, "no second destination");
  assert.deepEqual(readLedger(source(env)), first, "the ledger still names the first transfer");
  assert.equal(writers(env, "seller"), 1);
  await ok(env.cloud.writer.send(scope("offers"), "op-still-healthy", env.receiver)); // the refusal did not close the healthy writer
  assert.deepEqual([env.cloud.writer.admitting, env.cloud.refresh.admitting, env.receiver.calls], [true, true, 1]);

  // A claim that lands after the early check (during the drain) is still caught where the ledger is taken.
  const raced = await rig(t);
  const drain = raced.machine.refresh.stop.bind(raced.machine.refresh);
  raced.machine.refresh.stop = async () => {
    await drain();
    deactivate(source(raced));
  };
  await refusal(cutover(raced), "TRANSFER_CLAIMED");
  assert.equal(readLedger(source(raced)).transferId, "manual", "the earlier claim was not replaced");
  assert.equal(existsSync(raced.cloud.path), false);
});

test("ambiguous transfers are never retried automatically", async (t) => {
  const env = await rig(t);
  env.beforeUnblock = async (i) => {
    assert.equal(ledgerStatus(source(env)), "UNBLOCKING");
    // the second partition moves after the snapshot we verified: its pinned revision no longer matches
    if (i === 1) await touch(env.cloud.path, scope("orders"), [{ localId: "x", remoteId: "y" }]);
  };
  await assert.rejects(cutover(env), { code: "REVISION_CONFLICT" });
  assert.equal(ledgerStatus(source(env)), "AMBIGUOUS");
  assert.ok((await peek(env.cloud.path, modes)).every((m) => m.startsWith("BLOCKED")), "partially unblocked partitions were blocked again");
  env.beforeUnblock = undefined;
  retryAt(env, "cloud-2.db");
  await refusal(cutover(env), "TRANSFER_CLAIMED");
  assert.equal(existsSync(env.cloud.path), false);

  // A destination that turned active while the transfer failed can never be proved unused.
  const lost = await rig(t);
  const read = lost.readOffers;
  lost.readOffers = async () => {
    await rogue(lost.cloud.path, async (part) => {
      const p = part(scope("orders"));
      const { revision, restoreId } = await p.read();
      await p.unblock({ restoreId, expectedRevision: revision, evidence: sha("lost-ack") });
    }, { lease: false });
    return { ...(await read()), sellerId: "seller-2" };
  };
  await refusal(cutover(lost), "SELLER_MISMATCH");
  assert.equal(ledgerStatus(source(lost)), "AMBIGUOUS");
  retryAt(lost, "cloud-2.db");
  await refusal(cutover(lost), "TRANSFER_CLAIMED");
});

test("pre-existing blocks: an operator or foreign block is never transferred as active", async (t) => {
  for (const reason of ["OPERATOR", "TRANSFER"]) {
    const env = await rig(t);
    await rogue(source(env), async (part) => {
      const p = part(scope("orders"));
      await p.block({ expectedRevision: (await p.read()).revision, reason });
    }, { lease: false });
    await refusal(cutover(env), "PREBLOCKED");
    assert.equal(existsSync(env.cloud.path), false, reason);
    assert.equal(readLedger(source(env)), null, reason);
    assert.deepEqual(await peek(source(env), modes), ["ACTIVE/null", `BLOCKED/${reason}`], `${reason}: the offers partition was not sealed either`);
  }
});

test("drift: a partition that changes while the seller is read is not unblocked", async (t) => {
  const env = await rig(t);
  const read = env.readOffers;
  env.readOffers = async () => {
    await touch(env.cloud.path, scope("offers"), [{ localId: "sku-01", remoteId: null }]); // a callback deleting a mapping
    return read();
  };
  await refusal(cutover(env), "SNAPSHOT_DRIFT");
  const cloud = await peek(env.cloud.path, same);
  assert.ok(modes(cloud).every((m) => m.startsWith("BLOCKED")));
  assert.equal(cloud.partitions.find((p) => p.scope.stream === "offers").mappings.length, 11);
  assert.equal(ledgerStatus(source(env)), "AMBIGUOUS");
});

test("ambiguous re-block after another process committed must not lose the effect on retry", async (t) => {
  const env = await rig(t);
  const read = env.readOffers;
  env.readOffers = async () => {
    await rogue(env.cloud.path, async (part) => {
      const p = part(scope("orders"));
      const { revision, restoreId } = await p.read();
      await p.unblock({ restoreId, expectedRevision: revision, evidence: sha("ran") });
      const operationId = "op-effect";
      await p.begin({ restoreId, operationId, kind: "offer.stock", fingerprint: sha(operationId) });
      await p.commit({ restoreId, expectedRevision: (await p.read()).revision, outcomes: [{ operationId, status: "SUCCEEDED" }] });
      await p.block({ restoreId, expectedRevision: (await p.read()).revision, reason: "OPERATOR" });
    }, { lease: false });
    return read();
  };
  await refusal(cutover(env), "SNAPSHOT_DRIFT");
  assert.equal(ledgerStatus(source(env)), "AMBIGUOUS");
  env.readOffers = read;
  retryAt(env, "fresh.db");
  await refusal(cutover(env), "TRANSFER_CLAIMED");
  assert.equal(existsSync(env.cloud.path), false);
});

test("activation failure: a refresh that cannot start leaves no writer, closed admission and a blocked destination", async (t) => {
  const env = await rig(t);
  env.cloud.refresh.start = async () => {
    throw new Error("injected refresh failure");
  };
  await assert.rejects(cutover(env), { message: "injected refresh failure" });
  assert.equal(env.cloud.writer.running, false, "the already started writer was stopped");
  assert.equal(writers(env, "seller"), 0);
  await assert.rejects(env.cloud.writer.send(scope("offers"), "op-early", env.receiver), { code: "ADMISSION_CLOSED" });
  assert.equal(env.receiver.calls, 0);
  assert.deepEqual(await peek(env.cloud.path, modes), ["BLOCKED/OPERATOR", "BLOCKED/OPERATOR"]);
  assert.equal(ledgerStatus(source(env)), "ACTIVATION_FAILED");
  const probe = new Worker("probe", env.cloud.path, "seller");
  await ok(probe.start());
  const generation = probe.fence.generation;
  await assert.rejects(probe.send(scope("offers"), "op-probe", env.receiver), { code: "BLOCKED" });
  assert.equal(probe.fence.generation, generation, "a refusal that is not a lost lease does not re-claim");
  await probe.stop();
  retryAt(env, "cloud-2.db");
  await refusal(cutover(env), "TRANSFER_CLAIMED");
});

test("rollback restores the cloud state, keeps one writer and round-trips the digest", async (t) => {
  const env = await rig(t);
  const original = await peek(env.machine.worker.path, contentDigest);
  await ok(cutover(env));
  const restored = join(env.dir, "restored.db");
  await ok(rollback(env, restored));
  assert.equal(await peek(restored, contentDigest), original, "source -> cloud -> restored keeps the content digest");
  assert.deepEqual(await peek(restored, modes), ["ACTIVE/null", "ACTIVE/null"]);
  assert.deepEqual(await peek(env.cloud.path, modes), ["BLOCKED/TRANSFER", "BLOCKED/TRANSFER"]);
  assert.equal(await env.machine.reboot(), 2);
  assert.equal(writers(env, "seller"), 1);
  await env.machine.worker.send(scope("offers"), "op-after", env.receiver);
  const stray = new Worker("cloud-restart", env.cloud.path, "seller");
  await assert.rejects(stray.start(), { code: "SOURCE_DEACTIVATED" });
  assert.deepEqual(env.receiver.ids(), ["op-after"]);
});

test("rollback carries cloud-side work, including an intent that only the receiver knows", async (t) => {
  const env = await rig(t);
  await ok(cutover(env));
  await env.cloud.writer.send(scope("offers"), "op-cloud-1", env.receiver);
  await env.cloud.writer.send(scope("offers"), "op-cloud-2", env.receiver, { crash: true });
  evidence(env.receiver, "op-cloud-2");
  const restored = join(env.dir, "restored.db");
  await ok(rollback(env, restored));
  const snapshot = await peek(restored, same);
  assert.deepEqual(["op-cloud-1", "op-cloud-2"].map((id) => receiptOf(snapshot, id).status), ["SUCCEEDED", "SUCCEEDED"]);
  assert.equal(snapshot.partitions.find((p) => p.scope.stream === "offers").mappings.length, 12);
});

test("the cutover log is redacted", async (t) => {
  const env = await rig(t, { pending: ["op-pending"] });
  evidence(env.receiver, "op-pending");
  await ok(cutover(env));
  await ok(rollback(env, join(env.dir, "restored.db")));
  const text = JSON.stringify(env.log.entries);
  for (const canary of [WS, SELLER, "offer-01", "sku-01", "evt-42", "ord-7", "ref-sandbox", "op-pending", env.dir, "acc-1"]) assert.equal(text.includes(canary), false, `log leaked ${canary}`);
  assert.ok(env.log.entries.length >= 12);
  const refused = await rig(t);
  refused.market.sellerId = "seller-2";
  await assert.rejects(cutover(refused));
  assert.equal(JSON.stringify(refused.log.entries).includes("seller-2"), false);
  assert.ok(refused.log.entries.some((e) => e.step.endsWith(".refused") && e.code === "SELLER_MISMATCH"));
});

test("destination: a cloud path changed on one side is refused before anything moves", async (t) => {
  const env = await rig(t);
  env.cloud.path = join(env.dir, "cloud-2.db"); // the workers would still start on the old, empty cloud.db
  await refusal(cutover(env), "DESTINATION_MISMATCH");
  assert.deepEqual([readLedger(source(env)), env.machine.agent().disabled, writers(env, "seller"), existsSync(env.cloud.path)], [null, false, 1, false]);

  const live = await rig(t);
  await ok(cutover(live));
  live.cloud.writer.path = join(live.dir, "elsewhere.db");
  const restored = join(live.dir, "restored.db");
  await refusal(rollback(live, restored), "DESTINATION_MISMATCH");
  assert.deepEqual([live.cloud.writer.running, live.cloud.writer.admitting, existsSync(restored)], [true, true, false], "the cloud writer was not touched");
});

test("startup gate: no writer sends before both owners can start", async (t) => {
  const env = await rig(t);
  await env.machine.worker.stop();
  await env.machine.refresh.stop();
  const fresh = new Machine(env.dir, source(env));
  let outcome;
  fresh.refresh.start = async () => {
    outcome = await fresh.worker.send(scope("offers"), "op-in-boot", env.receiver).then((r) => r.status, (err) => err.code);
    throw new CutoverError("WRITER_ALIVE");
  };
  await refusal(fresh.boot(), "WRITER_ALIVE");
  assert.equal(outcome, "ADMISSION_CLOSED");
  assert.equal(env.receiver.calls, 0);
  assert.equal(await peek(source(env), (s) => receiptOf(s, "op-in-boot")), undefined);
});

test("startup gate: an existing unresolved refresh prevents a fresh boot", async (t) => {
  const env = await rig(t);
  await env.machine.worker.stop();
  await env.machine.refresh.stop();
  env.machine.refresh.unresolved = true;
  await refusal(env.machine.boot(), "REFRESH_UNRESOLVED");
  assert.equal(writers(env, "seller"), 0);
});

test("verified state: re-blocking and reopening the first partition changes its evidence", async (t) => {
  const env = await rig(t);
  env.beforeUnblock = async (n) => {
    if (n !== 1) return;
    await rogue(env.cloud.path, async (part) => {
      const first = part(scope("offers"));
      const { revision, restoreId } = await first.read();
      await first.block({ restoreId, expectedRevision: revision, reason: "OPERATOR" });
      await first.unblock({ restoreId, expectedRevision: revision + 1, evidence: sha("other") });
    }, { lease: false });
  };
  await refusal(cutover(env), "SNAPSHOT_DRIFT");
  assert.equal(ledgerStatus(source(env)), "AMBIGUOUS");
  assert.deepEqual(await peek(env.cloud.path, modes), ["BLOCKED/OPERATOR", "BLOCKED/OPERATOR"]);
});

test("pinned destination: seller read cannot redirect the writer to an empty store", async (t) => {
  const env = await rig(t);
  const target = env.cloud.path;
  const read = env.readOffers;
  env.readOffers = () => {
    env.cloud.writer.path = join(env.dir, "wrong.db");
    return read();
  };
  await refusal(cutover(env), "DESTINATION_MISMATCH");
  assert.equal(writers(env, "seller"), 0);
  assert.equal(existsSync(env.cloud.writer.path), false);
  assert.deepEqual(await peek(target, modes), ["BLOCKED/RESTORED", "BLOCKED/RESTORED"]);
});

test("pinned destination: a late config change re-blocks only the original destination", async (t) => {
  const env = await rig(t);
  const target = env.cloud.path;
  const start = env.cloud.refresh.start.bind(env.cloud.refresh);
  env.cloud.refresh.start = async () => {
    await start();
    retryAt(env, "wrong.db");
  };
  await refusal(cutover(env), "DESTINATION_MISMATCH");
  assert.equal(ledgerStatus(source(env)), "ACTIVATION_FAILED");
  assert.equal(writers(env, "seller"), 0);
  assert.equal(existsSync(env.cloud.path), false);
  assert.deepEqual(await peek(target, modes), ["BLOCKED/OPERATOR", "BLOCKED/OPERATOR"]);
});

test("target refresh: pre-existing uncertainty leaves the current writer untouched", async (t) => {
  const env = await rig(t);
  env.cloud.refresh.unresolved = true;
  await refusal(cutover(env), "REFRESH_UNRESOLVED");
  assert.equal(env.machine.agent().disabled, false);
  assert.equal(env.machine.worker.admitting && env.machine.worker.running, true);
  assert.equal(existsSync(env.cloud.path), false);
});

test("target refresh: a flag that appears during start keeps admission closed", async (t) => {
  const env = await rig(t);
  const start = env.cloud.refresh.start.bind(env.cloud.refresh);
  env.cloud.refresh.start = async () => {
    await start();
    env.cloud.refresh.unresolved = true;
  };
  await refusal(cutover(env), "REFRESH_UNRESOLVED");
  assert.equal(ledgerStatus(source(env)), "ACTIVATION_FAILED");
  assert.equal(writers(env, "seller"), 0);
  assert.equal(env.cloud.writer.admitting, false);
  assert.deepEqual(await peek(env.cloud.path, modes), ["BLOCKED/OPERATOR", "BLOCKED/OPERATOR"]);
});

test("rollback gate: changing every configured path cannot abandon the live store", async (t) => {
  const env = await rig(t);
  await ok(cutover(env));
  const live = env.cloud.path;
  await ok(env.cloud.writer.send(scope("offers"), "op-latest", env.receiver));
  retryAt(env, "other.db");
  const restored = join(env.dir, "restored.db");
  await refusal(rollback(env, restored), "DESTINATION_MISMATCH");
  assert.equal(env.cloud.writer.running && env.cloud.writer.admitting, true);
  assert.equal(existsSync(restored), false);
  assert.equal((await peek(live, (s) => receiptOf(s, "op-latest"))).status, "SUCCEEDED");
  await env.cloud.writer.stop();
  await env.cloud.refresh.stop();
  await (await openSqliteProgressStore({ path: env.cloud.path })).close();
  await refusal(rollback(env, restored), "DESTINATION_MISMATCH");
  assert.equal(env.machine.agent().disabled, true);
});

test("rollback gate: unknown refresh during reference checks cannot enable the old machine", async (t) => {
  const env = await rig(t);
  await ok(cutover(env));
  const restored = join(env.dir, "restored.db");
  env.hasRef = async () => {
    env.cloud.refresh.unresolved = true;
    return true;
  };
  await refusal(rollback(env, restored), "REFRESH_UNRESOLVED");
  assert.equal(env.machine.agent().disabled, true);
  assert.equal(existsSync(restored), false);
});

test("partial boot: a refresh lease held elsewhere leaves no writer running, leased or admitting", async (t) => {
  const env = await rig(t);
  await ok(cutover(env));
  const restored = join(env.dir, "restored.db");
  await ok(rollback(env, restored));
  const ghost = new Worker("ghost-refresh", restored, "refresh", join(env.dir, "ghost-flag"));
  await ghost.start();
  t.after(() => ghost.kill());
  const fresh = new Machine(env.dir, restored); // a restart after the rollback, with the refresh lease still held
  await assert.rejects(fresh.boot(), { code: "LEASE_HELD" });
  assert.deepEqual([fresh.worker.running, fresh.refresh.running], [false, false]);
  await assert.rejects(fresh.worker.send(scope("offers"), "op-leak", env.receiver), { code: "ADMISSION_CLOSED" });
  assert.equal(env.receiver.calls, 0, "nothing reached the receiver");
  const probe = new Worker("probe", restored, "seller");
  await ok(probe.start()); // the writer lease was released, not left behind
  await probe.stop();
});

test("enable: a change to an already unblocked partition is not left enabled", async (t) => {
  const env = await rig(t);
  env.beforeUnblock = async (i) => {
    if (i === 1) await touch(env.cloud.path, scope("offers"), [{ localId: "sku-01", remoteId: null }]); // partition 0 is live by now
  };
  await refusal(cutover(env), "SNAPSHOT_DRIFT");
  assert.equal(ledgerStatus(source(env)), "AMBIGUOUS");
  assert.ok((await peek(env.cloud.path, modes)).every((m) => m.startsWith("BLOCKED")), "every partition was blocked again");
  assert.equal(writers(env, "seller"), 0);
  assert.equal(env.log.entries.some((e) => e.step.endsWith("writes-enabled")), false);
});

test("drift: a partition added while the seller is read is refused as drift, not as a crash", async (t) => {
  const env = await rig(t);
  const read = env.readOffers;
  env.readOffers = async () => {
    await touch(env.cloud.path, scope("zzz"), [{ localId: "x", remoteId: "y" }]);
    return read();
  };
  await refusal(cutover(env), "SNAPSHOT_DRIFT");
  assert.equal(env.cloud.writer.running, false);
  assert.notEqual(ledgerStatus(source(env)), "ENABLED");
});

test("cloud refresh: an unresolved outcome survives replacing the worker, and a refresh owner needs a durable flag", async (t) => {
  assert.throws(() => new Worker("flagless", "x.db", "refresh"), { code: "FLAG_REQUIRED" });
  const env = await rig(t);
  await ok(cutover(env));
  const { flagFile } = env.cloud.refresh;
  env.cloud.refresh.unresolved = true;
  await env.cloud.refresh.kill(); // lease lost with the process
  env.cloud.refresh = new Worker("cloud-replacement", env.cloud.path, "refresh", join(env.dir, "wrong-flag"));
  await refusal(rollback(env, join(env.dir, "wrong.db")), "DESTINATION_MISMATCH");
  env.cloud.refresh = new Worker("cloud-refresh-2", env.cloud.path, "refresh", flagFile);
  const restored = join(env.dir, "restored.db");
  await refusal(rollback(env, restored), "REFRESH_UNRESOLVED");
  assert.equal(existsSync(restored), false, "no rollback while a refresh outcome is unknown");
  assert.deepEqual(await peek(env.cloud.path, modes), ["ACTIVE/null", "ACTIVE/null"]);
});

test("the log carries only known codes, never one a callback threw", async (t) => {
  const env = await rig(t);
  env.readOffers = async () => {
    throw Object.assign(new Error("boom"), { code: "seller-2" });
  };
  await assert.rejects(cutover(env), { code: "seller-2" });
  assert.deepEqual(env.log.entries.filter((e) => e.step.endsWith(".refused")).map((e) => e.code), ["ERROR"]);
  assert.equal(JSON.stringify(env.log.entries).includes("seller-2"), false);

  const act = await rig(t);
  act.cloud.refresh.start = async () => {
    throw Object.assign(new Error("boom"), { code: WS });
  };
  await assert.rejects(cutover(act), { code: WS });
  assert.deepEqual(act.log.entries.filter((e) => e.step === "cloud.activation-failed").map((e) => e.code), ["ERROR"]);
  assert.equal(JSON.stringify(act.log.entries).includes(WS), false);
  assert.deepEqual([safeCode({ code: "LEASE_HELD" }), safeCode(null), safeCode({ code: 5 })], ["LEASE_HELD", "ERROR", "ERROR"]);
});

test("mutant selector: a key or label selects, an unknown word is an error, not an empty pass", () => {
  const mutants = [["alpha guard", "^a"], ["beta guard", "^b"], ["gamma", "^b"]];
  const keyOf = (pattern) => ({ "^a": "first", "^b": "second" })[pattern];
  const names = (words) => selectMutants(mutants, words, keyOf).map(([label]) => label);
  assert.deepEqual(names([]), ["alpha guard", "beta guard", "gamma"]);
  assert.deepEqual(names(["second"]), ["beta guard", "gamma"], "by test key");
  assert.deepEqual(names(["alpha", "gamma"]), ["alpha guard", "gamma"], "by label fragment");
  assert.throws(() => names(["reboot"]), /selects no mutant: reboot/);
  assert.throws(() => names(["first", "typo"]), /typo/);
});

test("mutant verdict: only an assertion failure in the intended test of a full run is a kill", () => {
  const tap = (tests, summary = { total: tests.length }) =>
    [
      ...tests.map(([name, failure], i) => `${failure ? "not ok" : "ok"} ${i + 1} - ${name}\n${failure ? `  ---\n  failureType: 'testCodeFailure'\n  code: '${failure}'\n  ...\n` : ""}`),
      `# tests ${summary.total}\n`,
      `# pass ${tests.filter(([, f]) => !f).length}\n`,
    ].join("");
  const aim = { count: 2, names: ["aimed", "other"] };
  const cases = [
    [tap([["aimed", "ERR_ASSERTION"], ["other", null]]), "KILLED"],
    [tap([["aimed", null], ["other", null]]), "SURVIVED"],
    [tap([["aimed", "ERR_TEST_FAILURE"], ["other", null]]), "CRASHED"],
    [tap([["aimed", "ERR_ASSERTION"], ["other", "ERR_TEST_FAILURE"]]), "CRASHED"],
    [tap([["aimed", "ERR_ASSERTION"]]), "CRASHED"],
    [tap([["stray", "ERR_ASSERTION"], ["other", null]]), "WRONG_TEST"],
    ["SyntaxError: Unexpected token\n", "CRASHED"],
    ["", "CRASHED"],
  ];
  for (const [output, verdict] of cases) assert.equal(classify(output, aim).verdict, verdict, output);
});
