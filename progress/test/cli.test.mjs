import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  rmSync, statSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { openSqliteProgressStore } from "../src/sqlite.mjs";

const cli = fileURLToPath(new URL("../cli.mjs", import.meta.url));
const scope = { workspaceId: "ws1", integrationId: "integration1", environment: "SANDBOX", accountId: "account1", stream: "orders" };
const origin = { apiUrl: "https://example.invalid/graphql", workspaceId: "ws1", accountId: "account1" };
const fingerprint = "b".repeat(64);
const header = { scope: createHash("sha256").update(JSON.stringify([origin.apiUrl, "ws1", "account1"])).digest("hex") };
const cursor = { key: "ws1/account1/cursor/orders", entry: { after: "event1" } };
const journal = (...rows) => [header, ...rows].map((row) => JSON.stringify(row)).join("\n") + "\n";
const put = (path, value) => writeFileSync(path, typeof value === "string" ? value : JSON.stringify(value), { mode: 0o600 });

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "progress-cli-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return (name) => join(dir, name);
}

function run(...args) {
  const result = spawnSync(process.execPath, ["--no-warnings", cli, ...args], { encoding: "utf8", timeout: 10000 });
  assert.equal(result.signal, null, "a hung or crashed child must never count as a refusal");
  return result;
}

function ok(...args) {
  const { status, stdout, stderr } = run(...args);
  assert.equal(status, 0, stderr);
  assert.equal(stderr, "", "successful commands must not print input or diagnostic details");
  return JSON.parse(stdout);
}

function refused(code, ...args) {
  const { status, stdout, stderr } = run(...args);
  assert.equal(status, 1, `${args[0]} must refuse invalid or unsafe input`);
  assert.equal(stdout, "", "a failed command must not print partial state");
  assert.equal(stderr, code + "\n", "diagnostics must contain only the stable refusal code");
}

async function withStore(path, work) {
  const store = await openSqliteProgressStore({ path });
  try {
    await work(store.scope(scope));
  } finally {
    await store.close();
  }
}

test("export and inspect are read-only and disclose only counts, import preserves state in quarantine", async (t) => {
  const path = fixture(t);
  const db = path("original.db"), json = path("backup.json"), restored = path("restored.db");
  await withStore(db, async (part) => {
    await part.commit({ expectedRevision: 0, cursor: "event1", mappings: [{ localId: "sku", remoteId: "offer" }] });
    await part.begin({ operationId: "op1", kind: "sale", fingerprint });
  });
  const before = readFileSync(db);
  const counts = { partitions: 1, blocked: 0, pending: 1, receipts: 1, mappings: 1 };
  assert.deepEqual(ok("inspect", db), counts);
  assert.deepEqual(ok("export", db, json), counts);
  assert.deepEqual(readFileSync(db), before, "source SQLite bytes must survive both reads");
  assert.deepEqual(ok("import", json, restored), { ...counts, blocked: 1 });
  for (const file of [json, restored]) assert.equal(statSync(file).mode & 0o777, 0o600, "outputs contain private ids");
  await withStore(restored, async (part) => {
    const state = await part.read();
    assert.deepEqual([state.cursor, state.mode, state.blockReason, await part.mapping("sku")], ["event1", "BLOCKED", "RESTORED", "offer"]);
    assert.equal((await part.receipt("op1")).fingerprint, fingerprint, "a restore must preserve unresolved intent identity");
    assert.match(state.restoreId, /^[0-9a-f]{32}$/, "a restore must invalidate earlier write generations");
    await assert.rejects(part.begin({ operationId: "op2", kind: "sale", fingerprint, restoreId: state.restoreId }), { code: "BLOCKED" });
  });
  const backup = readFileSync(json);
  refused("OUTPUT_EXISTS", "export", db, json);
  refused("OUTPUT_EXISTS", "import", json, db);
  assert.deepEqual(readFileSync(json), backup, "a repeated export must leave the backup intact");
  assert.deepEqual(readFileSync(db), before, "import must never replace a source store");
});

test("broken input, unsafe files and sidecars do not publish partial output", async (t) => {
  const path = fixture(t);
  const source = path("input"), db = path("out"), json = path("snapshot");
  await withStore(source, (part) => part.commit({ expectedRevision: 0, cursor: "event1" }));
  ok("export", source, json);
  put(db + "-wal", "keep");
  refused("SIDECAR", "import", json, db);
  assert.equal(readFileSync(db + "-wal", "utf8"), "keep", "an old WAL must never be applied or deleted");
  const snapshot = JSON.parse(readFileSync(json));
  snapshot.partitions[0].cursor = "tampered";
  put(json, snapshot);
  refused("SNAPSHOT_INVALID", "import", json, db);
  put(json, "{synthetic-private");
  refused("INVALID_JSON", "import", json, db);
  symlinkSync(json, path("link"));
  refused("IO_ERROR", "import", path("link"), db);
  chmodSync(json, 0o644);
  refused("UNSAFE_PATH", "import", json, db);
  chmodSync(json, 0o600);
  linkSync(json, path("hard"));
  refused("UNSAFE_PATH", "import", json, db);
  assert.deepEqual(readdirSync(path(".")).sort(), ["hard", "input", "link", "out-wal", "snapshot"], "failed publication leaked an output or stage");
});

test("read commands never initialise a missing or empty store", (t) => {
  const path = fixture(t);
  const db = path("empty");
  assert.equal(run("inspect", db).status, 1, "inspect must refuse a typo");
  assert.equal(existsSync(db), false, "inspect created a missing store");
  put(db, "");
  assert.equal(run("export", db, path("backup")).status, 1, "an empty file is not a progress store");
  assert.equal(statSync(db).size, 0, "export initialised the source schema");
  assert.equal(existsSync(path("backup")), false, "exported an invented empty backup");
});

test("legacy-channel checks the header and imports one cursor and pending intent without payloads", async (t) => {
  const path = fixture(t);
  const config = path("config"), source = path("journal.jsonl"), db = path("new.db");
  put(config, { scope, origin, kinds: ["cursor", "sale"] });
  put(source, journal(cursor, { key: "ws1/account1/sale/s1", entry: { state: "SENDING", sent: fingerprint, payload: "omit-me" } }));
  const counts = ok("legacy-channel", config, source, db);
  assert.deepEqual([counts.blocked, counts.pending, counts.legacy.imported], [1, 1, 2]);
  assert.equal(readFileSync(db).includes("omit-me"), false, "legacy payload bytes reached SQLite");
  await withStore(db, async (part) => {
    const receipt = await part.receipt("sale:s1");
    assert.deepEqual([(await part.read()).cursor, receipt.status, receipt.result, receipt.fingerprint], ["event1", "PENDING", null, fingerprint]);
  });
  put(source, journal(cursor, { ...cursor, key: "ws1/account1/cursor/other" }));
  refused("AMBIGUOUS", "legacy-channel", config, source, path("other"));
  put(source, journal(cursor) + "{");
  refused("TORN_TAIL", "legacy-channel", config, source, path("other"));
  put(source, journal(cursor));
  put(config, { scope, origin: { ...origin, apiUrl: "https://other.invalid/graphql" }, kinds: ["cursor"] });
  refused("ORIGIN_MISMATCH", "legacy-channel", config, source, path("other"));
  put(config, { scope, origin: { ...origin, apiUrl: "https://example.invalid/graphql?unexpected" }, kinds: ["cursor"] });
  refused("INVALID", "legacy-channel", config, source, path("other"));
  assert.equal(existsSync(path("other")), false, "ambiguous or cross-origin input must publish nothing");
});

test("legacy-allegro reads only operational files and quarantines settled and ambiguous orders", async (t) => {
  const path = fixture(t);
  const config = path("config"), dir = path("legacy"), db = path("new.db");
  mkdirSync(dir, { mode: 0o700 });
  put(config, { scope, origin: { workspaceId: "ws1", sellerId: "seller1" }, kinds: ["order"] });
  const key = (name) => join(dir, encodeURIComponent("hosted/ws1/seller1/" + name) + ".json");
  put(key("order/s1"), { account: "seller1", saleId: "s1", status: "IMPORTED", orderId: "o1" });
  put(key("order/s2"), { account: "seller1", saleId: "s2", status: "UNKNOWN", orderId: "o2" });
  symlinkSync(path("absent"), join(dir, "auth-test.json"));
  const counts = ok("legacy-allegro", config, dir, db);
  assert.deepEqual([counts.blocked, counts.receipts, counts.pending, counts.legacy.credentials, counts.pendingHints], [1, 2, 1, 1, 1]);
  await withStore(db, async (part) => {
    const settled = await part.receipt("order:s1");
    const unknown = await part.receipt("order:s2");
    assert.deepEqual([settled.status, settled.result.remoteId, unknown.status, unknown.result], ["SUCCEEDED", "o1", "PENDING", null]);
  });
  put(key("order/s2"), { account: "seller2", saleId: "s2", status: "IMPORTED", orderId: "o2" });
  refused("INVALID", "legacy-allegro", config, dir, path("bad"));
  assert.equal(existsSync(path("bad")), false, "a mismatched seller must reject the entire batch");
});

test("legacy-channel requires a single mapping namespace and a stopped writer", async (t) => {
  const path = fixture(t);
  const config = path("config"), source = path("journal.jsonl"), db = path("new.db");
  const bound = { ...origin, sellerId: "seller1" };
  const sku = { key: "allegro/seller1/ws1/account1/sku/offer", entry: { sku: "sku" } };
  const created = { key: "allegro/seller1/ws1/account1/created", entry: { offers: { other: "marker" } } };
  put(source, journal({ key:"allegro/ws1/account1/seller",entry:{sellerId:"seller1"} },sku, created));
  put(config, { scope, origin: bound, kinds: ["allegro.sku", "allegro.created"] });
  refused("AMBIGUOUS", "legacy-channel", config, source, db);
  put(config, { scope, origin: bound, kinds: ["sale"] });
  refused("EMPTY_SELECTION", "legacy-channel", config, source, db);
  put(config, { scope, origin: bound, kinds: ["allegro.sku"] });
  put(path("journal.lock"), "1");
  refused("STORE_BUSY", "legacy-channel", config, source, db);
  rmSync(path("journal.lock"));
  const counts = ok("legacy-channel", config, source, db);
  assert.deepEqual(counts.legacy.excluded, { "allegro.created": 1, "allegro.seller": 1 }, "a partial selection must report every excluded kind");
  await withStore(db, async (part) => {
    assert.equal(await part.mapping("sku"), "offer", "the selected mapping must survive reopening");
    assert.equal(await part.mapping("marker"), null, "an excluded mapping must stay outside the partition");
  });
});

test("inspect refuses WAL and ambiguous paths before opening SQLite", async (t) => {
  const path = fixture(t);
  const db = path("db");
  await withStore(db, part => part.commit({ expectedRevision: 0, cursor: "ok" }));
  refused("UNSAFE_PATH", "export", db, path(".") + "/link/../unexpected");
  const { DatabaseSync } = await import("node:sqlite");
  const raw = new DatabaseSync(db);
  raw.exec("PRAGMA journal_mode=WAL");
  raw.close();
  refused("SIDECAR", "inspect", db);
  assert.deepEqual(readdirSync(path(".")), ["db"]);
});
