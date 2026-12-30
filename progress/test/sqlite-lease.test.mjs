import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { leaseConformance } from "../conformance/lease.mjs";
import { SQLITE_SCHEMA, openSqliteProgressStore } from "../src/sqlite.mjs";

// Synthetic data only: every store lives in a private temp directory removed after the run.
const root = mkdtempSync(join(tmpdir(), "progress-lease-"));
const paths = new Map();
after(async () => {
  for (const store of paths.keys()) await store.close();
  rmSync(root, { recursive: true, force: true });
});
async function open(path, options) {
  const store = await openSqliteProgressStore({ path, ...options });
  paths.set(store, path);
  return store;
}
const fresh = () => join(root, `${paths.size}-${Math.random().toString(16).slice(2)}.db`);

leaseConformance({ name: "sqlite", create: (options) => open(fresh(), options), reopen: (store, options) => open(paths.get(store), options) });

const RESOURCE = { marketplace: "allegro", environment: "SANDBOX", sellerId: "seller-1", kind: "seller", resourceId: "seller-1" };
const KEY = JSON.stringify(Object.values(RESOURCE));
const SCOPE = { workspaceId: "ws-1", integrationId: "int-1", environment: "SANDBOX", accountId: "acc-1", stream: "offers" };
const FP = "a".repeat(64);
const intent = (operationId) => ({ operationId, fingerprint: FP, kind: "offer.publish" });
const rejects = (promise, code, message) => assert.rejects(promise, (error) => error.name === "ProgressError" && error.code === code, message);
const MODULE = fileURLToPath(new URL("../src/sqlite.mjs", import.meta.url));

function worker(path, owner, startAt) {
  const source = `import { openSqliteProgressStore } from ${JSON.stringify(MODULE)};
    const [path, owner, startAt] = process.argv.slice(1);
    const store = await openSqliteProgressStore({ path, requireLease: true });
    while (Date.now() < Number(startAt));
    const report = { owner };
    try {
      const fence = await store.claim({ resource: ${JSON.stringify(RESOURCE)}, owner, ttlMs: 60000 });
      report.generation = fence.generation;
      report.begun = (await store.scope(${JSON.stringify(SCOPE)}, fence).begin({ operationId: "op-" + owner, fingerprint: ${JSON.stringify(FP)}, kind: "offer.publish" })).created;
    } catch (error) {
      report.code = String(error.code ?? error.message);
    }
    console.log(JSON.stringify(report));`;
  return new Promise((resolve, reject) => {
    const proc = spawn(process.execPath, ["--no-warnings", "--input-type=module", "-e", source, path, owner, String(startAt)], { stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    proc.stdout.on("data", (chunk) => (out += chunk));
    proc.stderr.on("data", (chunk) => (err += chunk));
    proc.on("error", reject);
    proc.on("close", (code) => (code === 0 ? resolve(JSON.parse(out)) : reject(new Error(`worker ${owner} crashed: ${err}`))));
  });
}

test("separate processes on one file race for the lease and only the winner writes", { timeout: 60000 }, async () => {
  const path = fresh();
  await open(path);
  const startAt = Date.now() + 1500;
  const reports = await Promise.all(["w0", "w1", "w2", "w3"].map((owner) => worker(path, owner, startAt)));
  const winners = reports.filter((report) => report.generation === 1);
  assert.equal(winners.length, 1, "exactly one process may hold the lease: " + JSON.stringify(reports));
  assert.deepEqual(reports.filter((report) => report.code).map((report) => report.code), Array(3).fill("LEASE_HELD"), "a losing process failed with something other than LEASE_HELD");
  const store = await open(path);
  assert.deepEqual((await store.scope(SCOPE).pending()).map((row) => row.operationId), [`op-${winners[0].owner}`], "only the winner's intent may reach the partition");
});

test("lease tables are added to a store created before leases existed, and its progress stays readable", async () => {
  const path = fresh();
  await open(path);
  const raw = new DatabaseSync(path);
  raw.exec("DROP TABLE lease_intents; DROP TABLE leases");
  raw.close();
  assert.doesNotMatch(SQLITE_SCHEMA, /lease/, "the version 1 schema must stay as released; leases are an additive migration");
  const viewer = await open(path, { readOnly: true });
  assert.equal((await viewer.scope(SCOPE).read()).revision, 0, "a read-only open of an older file must still read progress");
  const elsewhere = await open(fresh());
  const other = await elsewhere.claim({ resource: RESOURCE, owner: "w-1", ttlMs: 60000 });
  await rejects(viewer.unresolved(other), "LEASE_UNAVAILABLE", "A legacy reader must report missing lease support without leaking a SQLite error.");
  const store = await open(path);
  const fence = await store.claim({ resource: RESOURCE, owner: "w-1", ttlMs: 60000 });
  assert.equal((await store.scope(SCOPE, fence).begin(intent("op-1"))).created, true, "an older file must gain leases on its first writable open");
  assert.equal(new DatabaseSync(path, { readOnly: true }).prepare("PRAGMA user_version").get().user_version, 1, "the file version must not move, or the released CLI would refuse the file");
});

test("storage refuses lease rows outside the whitelist", async () => {
  const path = fresh();
  const store = await open(path);
  const fence = await store.claim({ resource: RESOURCE, owner: "w-1", ttlMs: 60000 });
  await store.scope(SCOPE, fence).begin(intent("op-1"));
  const raw = new DatabaseSync(path);
  raw.exec("PRAGMA foreign_keys = ON");
  const lease = { r: KEY.replace("seller-1", "seller-2"), marketplace: "allegro", environment: "SANDBOX", seller_id: "seller-2", kind: "seller", resource_id: "seller-1", epoch: "c".repeat(32), generation: 1, owner: "w-1", expires_at: 1 };
  const entry = { k: JSON.stringify(Object.values(SCOPE)), operation_id: "op-1", r: KEY, generation: 1 };
  const insert = (table, row) => {
    raw.exec("SAVEPOINT probe");
    try {
      raw.prepare(`INSERT OR REPLACE INTO ${table} VALUES (${Object.keys(row).map(() => "?").join()})`).run(...Object.values(row));
    } finally {
      raw.exec("ROLLBACK TO probe; RELEASE probe");
    }
  };
  assert.doesNotThrow(() => insert("leases", lease), "the valid lease control row was refused, so the probes below prove nothing");
  assert.doesNotThrow(() => insert("lease_intents", entry), "the valid intent control row was refused");
  const BAD = [
    ["leases", lease, { seller_id: "seller-3" }],
    ["leases", lease, { environment: "STAGING", r: lease.r.replace("SANDBOX", "STAGING") }],
    ["leases", lease, { epoch: "token" }],
    ["leases", lease, { generation: 0 }],
    ["leases", lease, { generation: 2147483648 }],
    ["leases", lease, { owner: "has space" }],
    ["leases", lease, { owner: null }],
    ["leases", lease, { expires_at: null }],
    ["leases", lease, { expires_at: -1 }],
    ["lease_intents", entry, { operation_id: "op-absent" }],
    ["lease_intents", entry, { generation: -1 }],
  ];
  for (const [table, row, broken] of BAD)
    assert.throws(() => insert(table, { ...row, ...broken }), /constraint/, `storage accepted ${table} with ${JSON.stringify(broken)}`);
  raw.close();
});

test("an intent settled by a writer that predates leases does not block the next holder", async () => {
  const path = fresh();
  const store = await open(path);
  const old = await store.claim({ resource: RESOURCE, owner: "w-1", ttlMs: 60000 });
  await store.scope(SCOPE, old).begin(intent("op-1"));
  await store.release(old);
  const fence = await store.claim({ resource: RESOURCE, owner: "w-2", ttlMs: 60000 });
  const next = store.scope({ ...SCOPE, stream: "stock" }, fence);
  await rejects(next.begin(intent("op-2")), "INTENT_CONFLICT", "the control: the pending intent must block before the old writer settles it");
  // The released package resolves the receipt and knows nothing of lease_intents.
  const raw = new DatabaseSync(path);
  raw.exec("UPDATE receipts SET status = 'FAILED', outcome_revision = 2; UPDATE heads SET revision = 2, pending = 0");
  raw.close();
  assert.deepEqual(await store.unresolved(fence), [], "a settled receipt is not unresolved, whatever the ledger still says");
  assert.equal((await next.begin(intent("op-2"))).created, true, "a ledger row whose receipt is settled must not block forever");
});

test("an exhausted generation refuses new claims instead of wrapping", async () => {
  const path = fresh();
  const store = await open(path);
  await store.release(await store.claim({ resource: RESOURCE, owner: "w-1", ttlMs: 60000 }));
  const raw = new DatabaseSync(path);
  raw.exec("UPDATE leases SET generation = 2147483647");
  raw.close();
  await rejects(store.claim({ resource: RESOURCE, owner: "w-2", ttlMs: 60000 }), "LEASE_LIMIT", "a wrapped generation would let an ancient fence match again");
});
