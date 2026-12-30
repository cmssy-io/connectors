import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { violations } from "../src/contract.mjs";
import { SQLITE_APPLICATION_ID, openSqliteProgressStore } from "../src/sqlite.mjs";

// Synthetic data only: every store lives in a private temp directory removed after the run.
const root = mkdtempSync(join(tmpdir(), "progress-sqlite-"));
after(() => rmSync(root, { recursive: true, force: true }));
let seq = 0;
const fresh = () => join(root, `store-${++seq}.db`);
const open = (path, options) => openSqliteProgressStore({ path, ...options });

const SCOPE = { workspaceId: "ws-1", integrationId: "int-1", environment: "SANDBOX", accountId: "acc-1", stream: "offers" };
const KEY = '["ws-1","int-1","SANDBOX","acc-1","offers"]';
const FP = "a".repeat(64);
const FP2 = "b".repeat(64);
const intent = (operationId, fingerprint = FP) => ({ operationId, fingerprint, kind: "offer.publish" });
const rejects = (promise, code, message) => assert.rejects(promise, (error) => error.name === "ProgressError" && error.code === code, message);

const MODULE = fileURLToPath(new URL("../src/sqlite.mjs", import.meta.url));
const child = (body, args, onLine) =>
  new Promise((resolve, reject) => {
    const source = `import { openSqliteProgressStore } from ${JSON.stringify(MODULE)};\nconst argv = process.argv.slice(1);\nconst part = (await openSqliteProgressStore({ path: argv[0] })).scope(${JSON.stringify(SCOPE)});\n${body}`;
    const proc = spawn(process.execPath, ["--no-warnings", "--input-type=module", "-e", source, ...args.map(String)], { stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    proc.stdout.on("data", (chunk) => {
      out += chunk;
      if (out.includes("\n")) onLine?.(proc);
    });
    proc.stderr.on("data", (chunk) => (err += chunk));
    proc.on("error", reject);
    proc.on("close", (code, signal) => resolve({ out, err, code, signal }));
  });

test("the store file is private and nothing else is ever opened as a store", async () => {
  const path = fresh();
  const store = await open(path);
  await store.close();
  assert.equal(statSync(path).mode & 0o777, 0o600, "a new store must be created owner-only, it holds operation receipts");

  await rejects(open("relative.db"), "INVALID", "a relative path would resolve against whatever cwd the CLI has");
  await rejects(open(":memory:"), "INVALID", "an in-memory store silently loses every receipt");
  await rejects(open(`file:${path}?mode=ro`), "INVALID", "URI filenames would bypass the file checks");
  await rejects(open(join(root, "missing", "s.db")), "STORE_UNSAFE", "the adapter must not create directories on its own");

  const loose = fresh();
  writeFileSync(loose, "", { mode: 0o644 });
  chmodSync(loose, 0o644);
  await rejects(open(loose), "STORE_UNSAFE", "a group/world readable file was accepted as a store");
  assert.equal(statSync(loose).mode & 0o777, 0o644, "refusal must not touch the existing file");
  assert.equal(statSync(loose).size, 0, "refusal must not write a schema into the existing file");

  const target = fresh();
  const link = fresh();
  symlinkSync(target, link);
  await rejects(open(link), "STORE_UNSAFE", "a symlink was followed, the store could be redirected to any file");
  assert.equal(lstatSync(target, { throwIfNoEntry: false }), undefined, "the symlink target was created through the link");

  const linked = fresh();
  await (await open(linked)).close();
  linkSync(linked, fresh());
  await rejects(open(linked), "STORE_UNSAFE", "a hard-linked store is reachable under a second name");

  const shared = join(root, "shared");
  mkdirSync(shared);
  chmodSync(shared, 0o777);
  await rejects(open(join(shared, "s.db")), "STORE_UNSAFE", "a world-writable directory lets another user swap the store");

  const foreign = fresh();
  writeFileSync(foreign, "", { mode: 0o600 });
  const raw = new DatabaseSync(foreign);
  raw.exec("CREATE TABLE user_notes (body TEXT); INSERT INTO user_notes VALUES ('synthetic')");
  await rejects(open(foreign), "STORE_UNSAFE", "an unrelated SQLite database was adopted as a progress store");
  assert.deepEqual(raw.prepare("SELECT name FROM sqlite_schema").all().map((row) => row.name), ["user_notes"], "tables were added to a database that is not ours");
  assert.equal(raw.prepare("PRAGMA application_id").get().application_id, 0, "a foreign database was stamped as a progress store");
  raw.close();

  const text = fresh();
  writeFileSync(text, "synthetic, not a database\n".repeat(40), { mode: 0o600 });
  const before = readFileSync(text, "utf8");
  await rejects(open(text), "STORE_UNSAFE", "a non-database file must be refused with a stable code");
  assert.equal(readFileSync(text, "utf8"), before, "a non-database file was modified");
});

test("storage refuses rows outside the contract whitelist", async () => {
  const path = fresh();
  const store = await open(path);
  const part = store.scope(SCOPE);
  await part.begin(intent("op-seed"));
  await part.commit({ expectedRevision: 1, mappings: [{ localId: "l-1", remoteId: "r-1" }] });
  await store.close();
  const raw = new DatabaseSync(path);
  raw.exec("PRAGMA foreign_keys = ON");
  assert.equal(raw.prepare("PRAGMA application_id").get().application_id, 0x434d5350, "the store must be stamped so other files are never mistaken for it");
  assert.equal(SQLITE_APPLICATION_ID, 0x434d5350);
  const plan = raw.prepare("EXPLAIN QUERY PLAN SELECT count(*) FROM receipts WHERE k = ? AND status = 'PENDING'").all(KEY);
  assert.match(plan.map((row) => row.detail).join(" "), /receipts_pending/, "checking the pending count must not scan settled history");
  assert.deepEqual(
    raw.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' ORDER BY name").all().map((row) => row.name),
    ["heads", "lease_intents", "leases", "mappings", "meta", "receipts"],
    "the table set changed: a new table needs a whitelist and a snapshot decision (leases are left out of the snapshot on purpose)",
  );

  const head = { k: KEY.replace("offers", "stock"), workspace_id: "ws-1", integration_id: "int-1", environment: "SANDBOX", account_id: "acc-1", stream: "stock", revision: 1, mode: "ACTIVE", block_reason: null, evidence: null, pending: 0, cursor: null, cycle_digest: null, cycle_offset: null, cycle_total: null, restore_id: null };
  const receipt = { k: KEY, operation_id: "op-x", fingerprint: FP, kind: "offer.publish", status: "SUCCEEDED", remote_id: "r-1", code: null, intent_revision: 1, outcome_revision: 2 };
  const mapping = { k: KEY, local_id: "l-2", remote_id: "r-2" };
  const meta = { id: 1, version: 1, origin: "FRESH", restore_id: null, snapshot_digest: null };
  const insert = (table, row) => {
    raw.exec("SAVEPOINT probe");
    try {
      raw.prepare(`INSERT INTO ${table} VALUES (${Object.keys(row).map(() => "?").join()})`).run(...Object.values(row));
    } finally {
      raw.exec("ROLLBACK TO probe; RELEASE probe");
    }
  };
  // Each probe is a valid row with one field broken; the valid rows themselves must be accepted.
  for (const [table, row] of [["heads", head], ["receipts", receipt], ["mappings", mapping]])
    assert.doesNotThrow(() => insert(table, row), `the valid ${table} control row was refused, so the probes below prove nothing`);
  const BAD = [
    ["heads", head, { mode: "OPEN" }],
    ["heads", head, { environment: "STAGING", k: KEY.replace("offers", "stock").replace("SANDBOX", "STAGING") }],
    ["heads", head, { stream: "other" }],
    ["heads", head, { workspace_id: "ws 1", k: '["ws 1","int-1","SANDBOX","acc-1","stock"]' }],
    ["heads", head, { revision: -1 }],
    ["heads", head, { revision: 2147483648 }],
    ["heads", head, { mode: "BLOCKED" }],
    ["heads", head, { block_reason: "OPERATOR" }],
    ["heads", head, { mode: "BLOCKED", block_reason: "BORED" }],
    ["heads", head, { evidence: "A".repeat(64) }],
    ["heads", head, { evidence: "a".repeat(63) }],
    ["heads", head, { cursor: "has space" }],
    ["heads", head, { cursor: "ok\0hidden" }],
    ["heads", head, { cursor: "c".repeat(257) }],
    ["heads", head, { cycle_digest: FP }],
    ["heads", head, { cycle_digest: FP, cycle_offset: 3, cycle_total: 2 }],
    ["receipts", receipt, { k: KEY.replace("offers", "absent") }],
    ["receipts", receipt, { operation_id: "op-seed" }],
    ["receipts", receipt, { operation_id: "-op" }],
    ["receipts", receipt, { operation_id: "o".repeat(129) }],
    ["receipts", receipt, { fingerprint: "secret-token" }],
    ["receipts", receipt, { fingerprint: FP + "\0hidden" }],
    ["receipts", receipt, { operation_id: "op\0hidden" }],
    ["receipts", receipt, { kind: "Offer.Publish" }],
    ["receipts", receipt, { status: "DONE" }],
    ["receipts", receipt, { status: "PENDING" }],
    ["receipts", receipt, { outcome_revision: null }],
    ["receipts", receipt, { status: "PENDING", outcome_revision: null }],
    ["receipts", receipt, { code: "lower" }],
    ["receipts", receipt, { remote_id: "raw payload {}" }],
    ["receipts", receipt, { intent_revision: 0 }],
    ["receipts", receipt, { intent_revision: 2 }],
    ["receipts", receipt, { intent_revision: 3 }],
    ["mappings", mapping, { k: KEY.replace("offers", "absent") }],
    ["mappings", mapping, { local_id: "" }],
    ["mappings", mapping, { remote_id: "r/1" }],
    ["meta", { ...meta, id: 2 }, {}],
    ["meta", meta, {}],
  ];
  raw.exec("DELETE FROM meta");
  const restored = { ...meta, origin: "RESTORED", restore_id: "c".repeat(32), snapshot_digest: FP };
  assert.doesNotThrow(() => insert("meta", restored), "the valid meta control row was refused");
  for (const broken of [{ version: 2 }, { origin: "COPIED" }, { origin: "FRESH" }, { snapshot_digest: null }, { snapshot_digest: "x" }, { restore_id: null }, { restore_id: "C".repeat(32) }, { restore_id: "c".repeat(31) }, { restore_id: restored.restore_id + "\0hidden" }])
    assert.throws(() => insert("meta", { ...restored, ...broken }), /constraint/, "storage accepted a meta row with " + JSON.stringify(broken));
  raw.exec("INSERT INTO meta VALUES (1, 1, 'FRESH', NULL, NULL)");
  for (const [table, row, broken] of BAD)
    assert.throws(() => insert(table, { ...row, ...broken }), /constraint/, `storage accepted ${table} with ${JSON.stringify(broken)}; the CHECK that mirrors the contract is gone`);
  assert.throws(() => insert("mappings", { ...mapping, remote_id: "r-1" }), /constraint/, "one remote object was mapped to two local objects at storage level");

  // A file edited behind the constraints must be refused on read, not exported or trusted.
  const reopened = await open(path);
  raw.exec("PRAGMA foreign_keys = OFF; INSERT INTO mappings VALUES ('" + KEY.replace("offers", "absent") + "', 'l-9', 'r-9')");
  await rejects(reopened.snapshot(), "STORE_UNSAFE", "a row owned by no partition was silently left out of the backup");
  raw.exec("DELETE FROM mappings WHERE local_id = 'l-9'");
  assert.equal((await reopened.snapshot()).partitions.length, 1, "the store did not recover once the orphan was removed, so the refusal above proves nothing");
  raw.exec("PRAGMA ignore_check_constraints = ON; UPDATE heads SET account_id = 'acc-2'");
  await rejects(reopened.scope(SCOPE).read(), "STORE_UNSAFE", "a head whose scope no longer matches its key was served as this partition's progress");
  await rejects(reopened.snapshot(), "STORE_UNSAFE", "a head whose scope no longer matches its key was exported under another seller");
  await reopened.close();
  raw.close();
});

test("every operation checks ownership, pending receipts and store metadata in its transaction", async () => {
  const path = fresh();
  const store = await open(path);
  const part = store.scope(SCOPE);
  await part.commit({ expectedRevision: 0, mappings: [{ localId: "l-1", remoteId: "r-1" }] });
  await part.begin(intent("op-1"));
  const raw = new DatabaseSync(path);
  raw.exec("PRAGMA ignore_check_constraints = ON; PRAGMA foreign_keys = OFF");
  const corruptions = [
    ["UPDATE heads SET pending = 0", "UPDATE heads SET pending = 1"],
    ["UPDATE heads SET account_id = 'acc-2'", "UPDATE heads SET account_id = 'acc-1'"],
    ["UPDATE heads SET account_id = account_id || char(0) || 'other'", "UPDATE heads SET account_id = 'acc-1'"],
    ["UPDATE meta SET origin = 'RESTORED', restore_id = '" + "c".repeat(32) + "', snapshot_digest = '" + FP + "'", "UPDATE meta SET origin = 'FRESH', restore_id = NULL, snapshot_digest = NULL"],
    ["UPDATE meta SET origin = 'RESTORED'", "UPDATE meta SET origin = 'FRESH'"],
    ["DELETE FROM meta", "INSERT INTO meta VALUES (1, 1, 'FRESH', NULL, NULL)"],
  ];
  for (const [damage, repair] of corruptions) {
    raw.exec(damage);
    await rejects(part.read(), "STORE_UNSAFE", damage);
    await rejects(part.receipt("op-1"), "STORE_UNSAFE", damage);
    await rejects(part.pending(), "STORE_UNSAFE", damage);
    await rejects(part.mapping("l-1"), "STORE_UNSAFE", damage);
    await rejects(part.begin(intent("op-2")), "STORE_UNSAFE", damage);
    await rejects(part.commit({ expectedRevision: 2, cursor: "unsafe" }), "STORE_UNSAFE", damage);
    await rejects(part.block({ expectedRevision: 2, reason: "OPERATOR" }), "STORE_UNSAFE", damage);
    await rejects(part.unblock({ expectedRevision: 2, evidence: FP }), "STORE_UNSAFE", damage);
    await rejects(store.snapshot(), "STORE_UNSAFE", damage);
    if (damage.includes("meta")) {
      const unseen = store.scope({ ...SCOPE, stream: "stock" });
      await rejects(unseen.read(), "STORE_UNSAFE", "lost restore information made an unseen partition active");
      await rejects(unseen.begin(intent("op-2")), "STORE_UNSAFE", "a new writer silently re-created fresh metadata");
    }
    raw.exec(repair);
    assert.equal((await part.read()).revision, 2, "a refused operation changed the partition");
  }
  raw.exec("DELETE FROM heads");
  await rejects(part.receipt("op-1"), "STORE_UNSAFE", "a receipt with no owner was returned");
  await rejects(part.mapping("l-1"), "STORE_UNSAFE", "a mapping with no owner was returned");
  await rejects(part.begin(intent("op-2")), "STORE_UNSAFE", "a new writer adopted orphaned receipts");
  raw.exec("DELETE FROM receipts");
  await rejects(part.mapping("l-1"), "STORE_UNSAFE", "a mapping with no owner or receipts was returned");
  raw.close();
  await store.close();
});

test("export refuses fields that a null cycle or pending receipt would hide", async () => {
  const path = fresh();
  const store = await open(path);
  await store.scope(SCOPE).begin(intent("op-1"));
  const raw = new DatabaseSync(path);
  raw.exec("PRAGMA ignore_check_constraints = ON");
  for (const [table, column, value] of [["heads", "cycle_offset", 0], ["heads", "cycle_total", 2], ["receipts", "remote_id", "r-1"], ["receipts", "code", "FAILED"]]) {
    raw.prepare("UPDATE " + table + " SET " + column + " = ?").run(value);
    await rejects(store.snapshot(), "STORE_UNSAFE", column + " was silently discarded during export");
    raw.exec("UPDATE " + table + " SET " + column + " = NULL");
  }
  assert.equal((await store.snapshot()).partitions[0].pending, 1, "the repaired backup must retain the pending intent");
  raw.close();
  await store.close();
});

test("a stale handle loses the compare-and-swap in both commit orders", async () => {
  const path = fresh();
  const [a, b] = [await open(path), await open(path)];
  const [pa, pb] = [a.scope(SCOPE), b.scope(SCOPE)];
  for (const [first, second, tag] of [[pa, pb, "ab"], [pb, pa, "ba"]]) {
    const { revision } = await first.read();
    assert.equal((await second.read()).revision, revision, "both handles must see the same committed head");
    await second.commit({ expectedRevision: revision, cursor: `won-${tag}` });
    await rejects(first.commit({ expectedRevision: revision, cursor: `lost-${tag}` }), "REVISION_CONFLICT", "a handle committed over a head another handle had already moved");
    assert.deepEqual({ ...(await first.read()) }, { restoreId: null, revision: revision + 1, mode: "ACTIVE", blockReason: null, evidence: null, pending: 0, cursor: `won-${tag}`, cycle: null }, "the losing commit left a trace in the stored head");
  }
  await a.close();
  await b.close();
});

test("concurrent processes serialize on one partition without losing or doubling a write", { timeout: 120000 }, async () => {
  const path = fresh();
  await (await open(path)).close();
  const WORKERS = 6;
  const ROUNDS = 20;
  const body = `
    const [, name, startAt, rounds] = argv;
    while (Date.now() < Number(startAt));
    const report = { won: [], lost: 0, created: 0, other: [] };
    for (let i = 0; i < Number(rounds); i++) {
      try {
        const { revision } = await part.read();
        await part.commit({ expectedRevision: revision, mappings: [{ localId: name + "-" + i, remoteId: "r-" + name + "-" + i }] });
        report.won.push(i);
      } catch (error) {
        if (error.code === "REVISION_CONFLICT") report.lost++;
        else report.other.push(String(error.code ?? error.message));
      }
      try {
        const begun = await part.begin({ operationId: "op-" + i, fingerprint: ${JSON.stringify(FP)}, kind: "offer.publish" });
        if (begun.created) report.created++;
      } catch (error) {
        report.other.push(String(error.code ?? error.message));
      }
    }
    console.log(JSON.stringify(report));`;
  const startAt = Date.now() + 1500;
  const runs = await Promise.all(Array.from({ length: WORKERS }, (_, n) => child(body, [path, `w${n}`, startAt, ROUNDS])));
  const reports = runs.map((run) => {
    assert.equal(run.code, 0, `a worker crashed, so its writes are unknown: ${run.err}`);
    return JSON.parse(run.out);
  });
  assert.deepEqual(reports.flatMap((report) => report.other), [], "a writer failed with something other than a revision conflict; lock waits must not surface as errors under normal contention");
  const won = reports.reduce((sum, report) => sum + report.won.length, 0);
  const lost = reports.reduce((sum, report) => sum + report.lost, 0);
  assert.equal(won + lost, WORKERS * ROUNDS, "a commit neither won nor lost");
  assert.equal(reports.reduce((sum, report) => sum + report.created, 0), ROUNDS, "one operationId was created by more or fewer than exactly one process");

  const store = await open(path);
  const part = store.scope(SCOPE);
  const state = await part.read();
  assert.equal(state.revision, won + ROUNDS, "the stored revision does not equal the number of acknowledged writes: an update was lost or applied twice");
  assert.equal(state.pending, ROUNDS, "the pending counter drifted from the intents that were created");
  assert.equal((await part.pending()).length, ROUNDS, "pending receipts do not match the created intents");
  for (const [n, report] of reports.entries())
    for (let i = 0; i < ROUNDS; i++)
      assert.equal(await part.mapping(`w${n}-${i}`), report.won.includes(i) ? `r-w${n}-${i}` : null, "an acknowledged mapping is missing or a rejected commit left its mapping behind");
  const snapshot = await store.snapshot();
  assert.equal(snapshot.partitions.length, 1);
  assert.deepEqual(violations(snapshot.partitions[0]), [], "the stored partition breaks a contract invariant after contention");
  await store.close();
});

test("a failed commit leaves no partial effect and a held lock surfaces as STORE_BUSY", async () => {
  const path = fresh();
  const store = await open(path, { busyTimeoutMs: 50 });
  const part = store.scope(SCOPE);
  await part.begin(intent("op-1"));
  await part.begin(intent("op-2"));
  await part.commit({ expectedRevision: 2, outcomes: [{ operationId: "op-2", status: "FAILED", result: { code: "REMOTE_REJECTED" } }], mappings: [{ localId: "l-1", remoteId: "r-1" }] });

  const other = await open(path);
  const seen = async () => ({ state: { ...(await other.scope(SCOPE).read()) }, op1: (await other.scope(SCOPE).receipt("op-1")).status, l2: await other.scope(SCOPE).mapping("l-2") });
  const unchanged = { state: { restoreId: null, revision: 3, mode: "ACTIVE", blockReason: null, evidence: null, pending: 1, cursor: null, cycle: null }, op1: "PENDING", l2: null };

  await rejects(
    part.commit({ expectedRevision: 3, outcomes: [{ operationId: "op-1", status: "SUCCEEDED", result: { remoteId: "r-9" } }], mappings: [{ localId: "l-2", remoteId: "r-1" }], cursor: "c-1" }),
    "MAPPING_CONFLICT",
    "a remote object already mapped must be a contract conflict, not a raw storage error",
  );
  assert.deepEqual(await seen(), unchanged, "the outcome, head and cursor of a commit that failed on its mapping were kept: the commit is not atomic");
  await rejects(
    part.commit({ expectedRevision: 3, outcomes: [{ operationId: "op-2", status: "SUCCEEDED" }], mappings: [{ localId: "l-2", remoteId: "r-2" }] }),
    "NOT_PENDING",
    "an already resolved operation was resolved again",
  );
  assert.deepEqual(await seen(), unchanged, "a commit rejected on a resolved receipt still moved the head or the mapping");
  assert.deepEqual({ ...(await other.scope(SCOPE).receipt("op-2")) }, { operationId: "op-2", fingerprint: FP, kind: "offer.publish", status: "FAILED", result: { remoteId: null, code: "REMOTE_REJECTED" }, intentRevision: 2, outcomeRevision: 3 }, "the first outcome was overwritten by the rejected retry");

  const raw = new DatabaseSync(path);
  raw.exec("BEGIN IMMEDIATE");
  await rejects(part.begin(intent("op-3")), "STORE_BUSY", "a lock held by another process must surface as a stable retryable code");
  await rejects(part.commit({ expectedRevision: 3, mappings: [{ localId: "l-3", remoteId: "r-3" }] }), "STORE_BUSY");
  raw.exec("ROLLBACK; BEGIN EXCLUSIVE");
  await rejects(part.receipt("op-1"), "STORE_BUSY", "a receipt read leaked the driver lock error");
  await rejects(part.pending(), "STORE_BUSY", "a pending read leaked the driver lock error");
  await rejects(part.mapping("l-1"), "STORE_BUSY", "a mapping read leaked the driver lock error");
  raw.exec("ROLLBACK");
  raw.close();
  assert.deepEqual(await seen(), unchanged, "a write refused as busy still reached the store");
  const begun = await part.begin(intent("op-3"));
  assert.deepEqual([begun.created, begun.revision], [true, 4], "the handle did not recover after the lock was released");
  await store.close();
  await other.close();
});

test("an intent survives a killed process and replays instead of repeating", { timeout: 60000 }, async () => {
  const path = fresh();
  const run = await child(
    `await part.begin({ operationId: "op-kill", fingerprint: ${JSON.stringify(FP)}, kind: "offer.publish" });\nconsole.log("ready");\nsetInterval(() => {}, 1000);`,
    [path],
    (proc) => proc.kill("SIGKILL"),
  );
  assert.equal(run.signal, "SIGKILL", `the writer was meant to die holding an open handle: ${run.err}`);

  const store = await open(path);
  const part = store.scope(SCOPE);
  const expected = { operationId: "op-kill", fingerprint: FP, kind: "offer.publish", status: "PENDING", result: null, intentRevision: 1, outcomeRevision: null };
  assert.deepEqual((await part.pending()).map((row) => ({ ...row })), [expected], "the intent acknowledged before the kill is not in the store, so the effect could be dispatched twice");
  const replay = await part.begin(intent("op-kill"));
  assert.deepEqual({ created: replay.created, revision: replay.revision, receipt: { ...replay.receipt } }, { created: false, revision: 1, receipt: expected }, "replaying the same operation created a second intent or moved the revision");
  await rejects(part.begin(intent("op-kill", FP2)), "FINGERPRINT_CONFLICT", "an operationId was reused with different input after a restart");
  assert.equal((await part.read()).pending, 1, "replay changed the pending count");

  const production = store.scope({ ...SCOPE, environment: "PRODUCTION" });
  const again = await production.begin(intent("op-kill", FP2));
  assert.equal(again.created, true, "the same operationId in another environment must be a separate partition");
  await production.commit({ expectedRevision: 1, outcomes: [{ operationId: "op-kill", status: "SUCCEEDED", result: { remoteId: "r-1" } }], mappings: [{ localId: "l-1", remoteId: "r-1" }] });
  await part.commit({ expectedRevision: 1, mappings: [{ localId: "l-1", remoteId: "r-1" }] });
  assert.equal((await part.receipt("op-kill")).status, "PENDING", "an outcome in PRODUCTION resolved the SANDBOX receipt");
  await store.close();
});

test("backup restores blocked into an empty store only, and stays blocked across reopen", async () => {
  const source = await open(fresh());
  const part = source.scope(SCOPE);
  const cycle = { digest: FP2, offset: 2, total: 5 };
  await part.commit({ expectedRevision: 0, cursor: "c-1", cycle, mappings: [{ localId: "l-1", remoteId: "r-1" }] });
  await part.begin(intent("op-ok"));
  await part.commit({ expectedRevision: 2, outcomes: [{ operationId: "op-ok", status: "SUCCEEDED", result: { remoteId: "r-2" } }] });
  await part.begin(intent("op-open"));
  await source.scope({ ...SCOPE, environment: "PRODUCTION" }).commit({ expectedRevision: 0, cursor: "p-1" });
  const snapshot = await source.snapshot();
  assert.equal(snapshot.partitions.length, 2);

  const path = fresh();
  const target = await open(path);
  const forged = structuredClone(snapshot);
  forged.partitions[1].cursor = "c-2";
  await rejects(target.restore(forged), "SNAPSHOT_INVALID", "a snapshot edited after sealing was restored");
  assert.equal((await target.scope(SCOPE).read()).mode, "ACTIVE", "a refused restore still marked the store as restored");
  assert.deepEqual(await target.restore(structuredClone(snapshot)), { partitions: 2, mode: "BLOCKED" });
  await rejects(target.restore(snapshot), "NOT_EMPTY", "a restore ran twice over the same store");
  await rejects(source.restore(snapshot), "NOT_EMPTY", "a restore overwrote a store that holds live progress");
  assert.equal((await source.snapshot()).digest, snapshot.digest, "a refused restore changed the live store");
  await target.close();

  const restored = await open(path);
  const back = restored.scope(SCOPE);
  const { restoreId } = await back.read();
  assert.match(String(restoreId), /^[a-f0-9]{32}$/, "the restore generation did not survive a reopen, so approvals from before the restore cannot be fenced");
  assert.deepEqual({ ...(await back.read()) }, { restoreId, revision: 4, mode: "BLOCKED", blockReason: "RESTORED", evidence: null, pending: 1, cursor: "c-1", cycle }, "the restored head differs from the backup, or came back unblocked");
  assert.deepEqual({ ...(await back.receipt("op-ok")) }, { operationId: "op-ok", fingerprint: FP, kind: "offer.publish", status: "SUCCEEDED", result: { remoteId: "r-2", code: null }, intentRevision: 2, outcomeRevision: 3 }, "a resolved receipt did not survive the backup, so its effect could be repeated");
  assert.deepEqual((await back.pending()).map((row) => row.operationId), ["op-open"], "the unresolved operation was dropped by the backup");
  assert.equal(await back.mapping("l-1"), "r-1", "a mapping was dropped by the backup");
  assert.equal((await restored.scope({ ...SCOPE, environment: "PRODUCTION" }).read()).cursor, "p-1", "the second partition was not restored");
  const again = await restored.snapshot();
  assert.deepEqual(again.partitions.map((row) => ({ ...row, restoreId: null, mode: "ACTIVE", blockReason: null })), snapshot.partitions, "a restored store does not re-export the data it was restored from");
  assert.deepEqual(again.partitions.map((row) => row.restoreId), [restoreId, restoreId], "partitions of one restore must share its generation");

  await rejects(back.begin(intent("op-new")), "BLOCKED", "a restored partition dispatched before it was verified against external evidence");
  const unseen = restored.scope({ ...SCOPE, stream: "stock" });
  assert.deepEqual([(await unseen.read()).blockReason, (await unseen.read()).restoreId], ["RESTORED", restoreId], "a partition missing from the backup reads as fresh, though the backup cannot prove it was never used");
  await rejects(unseen.begin(intent("op-new")), "BLOCKED", "a partition missing from the backup dispatched in a restored store");
  const outcome = { expectedRevision: 4, outcomes: [{ operationId: "op-open", status: "FAILED", result: { code: "NOT_FOUND_REMOTE" } }] };
  await rejects(back.commit(outcome), "RESTORE_CONFLICT", "a writer that never read the restore generation committed into the restored store");
  await rejects(back.commit({ ...outcome, restoreId: "f".repeat(32) }), "RESTORE_CONFLICT", "an approval from another restore was accepted");
  await rejects(back.unblock({ restoreId, expectedRevision: 4, evidence: FP }), "UNRESOLVED", "a restored partition reopened over an unresolved operation");
  await back.commit({ ...outcome, restoreId });
  await back.unblock({ restoreId, expectedRevision: 5, evidence: FP });
  assert.equal((await back.begin({ ...intent("op-new"), restoreId })).created, true, "a verified partition stayed blocked");
  await restored.close();

  const viewer = await open(path, { readOnly: true });
  assert.equal((await viewer.scope(SCOPE).read()).revision, 7, "a read-only handle does not see committed progress");
  await assert.rejects(viewer.scope(SCOPE).begin({ ...intent("op-ro"), restoreId }), /readonly/, "a read-only handle wrote to the store");
  await viewer.close();
  const absent = fresh();
  await assert.rejects(open(absent, { readOnly: true }), "opening a missing store read-only must fail");
  assert.equal(lstatSync(absent, { throwIfNoEntry: false }), undefined, "a read-only open created a store file");
  const check = await open(path);
  assert.deepEqual([(await check.scope(SCOPE).read()).revision, await check.scope(SCOPE).receipt("op-ro")], [7, null], "the refused read-only write reached the store");
  await check.close();
  await source.close();
});
