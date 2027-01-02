import { randomBytes } from "node:crypto";
import { closeSync, constants, lstatSync, openSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  BLOCK_REASONS,
  ENVIRONMENTS,
  MAX_INT,
  MODES,
  OUTCOMES,
  ProgressError,
  blockOf,
  checkLease,
  claimOf,
  commitOf,
  fenceOf,
  guardOf,
  intentOf,
  newHead,
  openSnapshot,
  planBegin,
  planBlock,
  planCommit,
  planUnblock,
  progressMoved,
  scopeOf,
  scopeOfKey,
  sealSnapshot,
  stateOf,
  ttlOf,
  unattributedKey,
  unblockOf,
  validId,
} from "./contract.mjs";

export const SQLITE_APPLICATION_ID = 0x434d5350;
const SCHEMA_VERSION = 1;
const SQLITE_BUSY = 5;
const SQLITE_LOCKED = 6;
const SQLITE_NOTADB = 26;

// CHECK passes on NULL, so every rule is forced to a boolean.
const rule = (sql) => `CHECK ((${sql}) IS TRUE)`;
const chars = (col, set, max, first) =>
  `instr(${col}, char(0)) = 0 AND length(${col}) BETWEEN 1 AND ${max} AND ${col} NOT GLOB '*[^${set}]*'` + (first ? ` AND ${col} GLOB '[${first}]*'` : "");
const id = (col) => chars(col, "A-Za-z0-9_.:-", 128, "A-Za-z0-9");
const digest = (col, size = 64) => `instr(${col}, char(0)) = 0 AND length(${col}) = ${size} AND ${col} NOT GLOB '*[^a-f0-9]*'`;
const int = (col, min = 0) => `${col} BETWEEN ${min} AND ${MAX_INT}`;
const among = (col, values) => `${col} IN (${values.map((value) => `'${value}'`).join()})`;
const orNull = (col, sql) => `${col} IS NULL OR (${sql})`;
const need = (type, sql) => `${type} NOT NULL ${rule(sql)}`;
const validOrigin = `(origin = 'FRESH' AND restore_id IS NULL AND snapshot_digest IS NULL)
  OR (origin = 'RESTORED' AND ${digest("restore_id", 32)} AND ${digest("snapshot_digest")})`;
const validOwner = "k = json_array(workspace_id, integration_id, environment, account_id, stream)";
const validCycle = `(cycle_digest IS NULL AND cycle_offset IS NULL AND cycle_total IS NULL)
  OR (${digest("cycle_digest")} AND ${int("cycle_offset")} AND ${int("cycle_total")} AND cycle_offset <= cycle_total)`;

// Storage refuses anything outside these whitelists, whatever code wrote it.
export const SQLITE_SCHEMA = `
CREATE TABLE meta (
  id INTEGER PRIMARY KEY ${rule("id = 1")},
  version INTEGER ${need("", "version = 1")},
  origin TEXT NOT NULL,
  restore_id TEXT,
  snapshot_digest TEXT,
  ${rule(validOrigin)}
) STRICT;
CREATE TABLE heads (
  k TEXT PRIMARY KEY,
  workspace_id ${need("TEXT", id("workspace_id"))},
  integration_id ${need("TEXT", id("integration_id"))},
  environment ${need("TEXT", among("environment", ENVIRONMENTS))},
  account_id ${need("TEXT", id("account_id"))},
  stream ${need("TEXT", id("stream"))},
  revision ${need("INTEGER", int("revision"))},
  mode ${need("TEXT", among("mode", MODES))},
  block_reason TEXT ${rule(orNull("block_reason", among("block_reason", BLOCK_REASONS)))},
  evidence TEXT ${rule(orNull("evidence", digest("evidence")))},
  pending ${need("INTEGER", int("pending"))},
  cursor TEXT ${rule(orNull("cursor", chars("cursor", "A-Za-z0-9_.:=+/-", 256)))},
  cycle_digest TEXT,
  cycle_offset INTEGER,
  cycle_total INTEGER,
  restore_id TEXT ${rule(orNull("restore_id", digest("restore_id", 32)))},
  ${rule(validOwner)},
  ${rule("(mode = 'BLOCKED') = (block_reason IS NOT NULL)")},
  ${rule(validCycle)}
) STRICT, WITHOUT ROWID;
CREATE INDEX heads_generation ON heads(restore_id);
CREATE TABLE receipts (
  k TEXT NOT NULL REFERENCES heads (k),
  operation_id ${need("TEXT", id("operation_id"))},
  fingerprint ${need("TEXT", digest("fingerprint"))},
  kind ${need("TEXT", chars("kind", "a-z0-9_.", 64, "a-z"))},
  status ${need("TEXT", among("status", ["PENDING", ...OUTCOMES]))},
  remote_id TEXT ${rule(orNull("remote_id", id("remote_id")))},
  code TEXT ${rule(orNull("code", chars("code", "A-Z0-9_", 64, "A-Z")))},
  intent_revision ${need("INTEGER", int("intent_revision", 1))},
  outcome_revision INTEGER ${rule(orNull("outcome_revision", int("outcome_revision", "intent_revision + 1")))},
  PRIMARY KEY (k, operation_id),
  ${rule("(status = 'PENDING') = (outcome_revision IS NULL)")},
  ${rule("status <> 'PENDING' OR (remote_id IS NULL AND code IS NULL)")}
) STRICT, WITHOUT ROWID;
CREATE INDEX receipts_pending ON receipts (k, operation_id) WHERE status = 'PENDING';
CREATE TABLE mappings (
  k TEXT NOT NULL REFERENCES heads (k),
  local_id ${need("TEXT", id("local_id"))},
  remote_id ${need("TEXT", id("remote_id"))},
  PRIMARY KEY (k, local_id),
  UNIQUE (k, remote_id)
) STRICT, WITHOUT ROWID;
PRAGMA application_id = ${SQLITE_APPLICATION_ID};
PRAGMA user_version = ${SCHEMA_VERSION};
`;

// Added on a writable open and left out of the version 1 schema, so files and readers from before leases keep working.
// Leases stay out of the snapshot on purpose: a restore starts every lease again under a new epoch.
const SQLITE_LEASE_SCHEMA = `
CREATE TABLE IF NOT EXISTS leases (
  r TEXT PRIMARY KEY,
  marketplace ${need("TEXT", id("marketplace"))},
  environment ${need("TEXT", among("environment", ENVIRONMENTS))},
  seller_id ${need("TEXT", id("seller_id"))},
  kind ${need("TEXT", id("kind"))},
  resource_id ${need("TEXT", id("resource_id"))},
  epoch ${need("TEXT", digest("epoch", 32))},
  generation ${need("INTEGER", int("generation", 1))},
  owner TEXT ${rule(orNull("owner", id("owner")))},
  expires_at INTEGER ${rule(orNull("expires_at", "expires_at > 0"))},
  ${rule("r = json_array(marketplace, environment, seller_id, kind, resource_id)")},
  ${rule("(owner IS NULL) = (expires_at IS NULL)")}
) STRICT, WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS lease_intents (
  k TEXT NOT NULL,
  operation_id TEXT NOT NULL,
  r TEXT NOT NULL,
  generation ${need("INTEGER", int("generation"))},
  PRIMARY KEY (k, operation_id),
  FOREIGN KEY (k, operation_id) REFERENCES receipts (k, operation_id)
) STRICT, WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS lease_intents_resource ON lease_intents (r, generation);
`;
// The clock of the host that owns the file, read inside the transaction; never a value a worker passed in.
const NOW = "CAST(unixepoch('subsec') * 1000 AS INTEGER)";
const LEASE = `SELECT epoch, generation, owner, expires_at AS expiresAt, coalesce(expires_at > ${NOW}, 0) AS live FROM leases WHERE r = ?`;
// An intent blocks while its receipt is pending; a row left by a writer that settled the receipt without the ledger does not.
const INHERITED = `FROM lease_intents JOIN receipts USING (k, operation_id)
  WHERE receipts.status = 'PENDING' AND lease_intents.r IN (?, ?) AND lease_intents.generation < ?`;

const RECEIPTS =
  "SELECT k, operation_id AS operationId, fingerprint, kind, status, remote_id AS remoteId, code, intent_revision AS intentRevision, outcome_revision AS outcomeRevision FROM receipts";
const MAPPINGS = "SELECT k, local_id AS localId, remote_id AS remoteId FROM mappings";

const fail = (code, message) => {
  throw new ProgressError(code, message);
};
const unsafe = (message) => fail("STORE_UNSAFE", message);

const toHead = (row) =>
  row && {
    scope: { workspaceId: row.workspace_id, integrationId: row.integration_id, environment: row.environment, accountId: row.account_id, stream: row.stream },
    restoreId: row.restore_id,
    revision: row.revision,
    mode: row.mode,
    blockReason: row.block_reason,
    evidence: row.evidence,
    pending: row.pending,
    cursor: row.cursor,
    cycle: row.cycle_digest === null ? null : { digest: row.cycle_digest, offset: row.cycle_offset, total: row.cycle_total },
  };
const stateArgs = (head) => [
  head.revision, head.mode, head.blockReason, head.evidence, head.pending, head.cursor,
  head.cycle?.digest ?? null, head.cycle?.offset ?? null, head.cycle?.total ?? null,
];
const toReceipt = (row) => {
  if (!row) return null;
  const { k, remoteId, code, intentRevision, outcomeRevision, ...rest } = row;
  if (rest.status === "PENDING" && (remoteId !== null || code !== null || outcomeRevision !== null))
    unsafe("pending receipt contains an outcome");
  return { ...rest, result: rest.status === "PENDING" ? null : { remoteId, code }, intentRevision, outcomeRevision };
};

// The store is owner-only: no symlink, hard link, foreign owner or shared directory may stand in for it.
function secureFile(input, readOnly) {
  if (typeof input !== "string" || !isAbsolute(input)) fail("INVALID", "path must be an absolute file path");
  let dir;
  try {
    dir = realpathSync(dirname(input));
  } catch {
    unsafe("the store directory does not exist");
  }
  const file = join(dir, basename(input));
  const uid = process.getuid?.();
  const owned = (stat, bits) => uid === undefined || (stat.uid === uid && !(stat.mode & bits));
  if (!owned(statSync(dir), 0o022)) unsafe("the store directory is writable by another user");
  if (!readOnly) try {
    closeSync(openSync(file, constants.O_RDWR | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), 0o600));
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
  }
  for (const suffix of ["", "-journal", "-wal", "-shm"]) {
    const stat = lstatSync(file + suffix, { throwIfNoEntry: false });
    if (stat && !(stat.isFile() && stat.nlink === 1 && owned(stat, 0o077)))
      unsafe("the store file must be a regular file private to its owner");
  }
  return file;
}

export async function openSqliteProgressStore({ path, readOnly = false, busyTimeoutMs = 5000, requireLease = false }) {
  if (!Number.isInteger(busyTimeoutMs) || busyTimeoutMs < 0 || busyTimeoutMs > 60000) fail("INVALID", "busyTimeoutMs is malformed");
  if (typeof requireLease !== "boolean") fail("INVALID", "requireLease is malformed");
  const unfenced = () => requireLease && fail("LEASE_REQUIRED", "this store accepts writes only under a lease");
  const db = new DatabaseSync(secureFile(path, readOnly), { readOnly });
  const cache = new Map();
  const q = (sql) => cache.get(sql) ?? cache.set(sql, db.prepare(sql)).get(sql);
  const sqlite = (error) => {
    const errcode = error?.errcode & 0xff;
    if (errcode === SQLITE_BUSY || errcode === SQLITE_LOCKED) fail("STORE_BUSY", "another process holds the store, nothing was written");
    if (errcode === SQLITE_NOTADB) unsafe("the file is not a progress store");
    throw error;
  };

  // IMMEDIATE takes the write lock before the first read, so a read-check-write never runs on a stale head.
  function tx(work, mode = "IMMEDIATE") {
    if (readOnly && mode === "IMMEDIATE") fail("READ_ONLY", "readonly progress store");
    try {
      db.exec(`BEGIN ${mode}`);
    } catch (error) {
      sqlite(error);
    }
    try {
      const result = work();
      db.exec("COMMIT");
      return result;
    } catch (error) {
      try {
        db.exec("ROLLBACK");
      } catch {}
      sqlite(error);
    }
  }

  let hasLedger;
  const requireLedger = () => {
    if (!hasLedger) fail("LEASE_UNAVAILABLE", "open this progress store for writing once to add lease tables");
  };
  try {
    // rollback journal + EXTRA + fullfsync: a commit that returned survives a crash or power loss.
    db.exec(`PRAGMA busy_timeout = ${busyTimeoutMs}; PRAGMA foreign_keys = ON; PRAGMA trusted_schema = OFF; PRAGMA synchronous = EXTRA; PRAGMA fullfsync = ON`);
    tx(() => {
      const pragma = (name) => Object.values(db.prepare(`PRAGMA ${name}`).get())[0];
      const used = db.prepare("SELECT count(*) AS n FROM sqlite_schema").get().n;
      const known = pragma("application_id") === SQLITE_APPLICATION_ID && pragma("user_version") === SCHEMA_VERSION;
      if (!known && (readOnly || used || pragma("application_id") || pragma("user_version"))) unsafe("the file is not a progress store");
      if (!known) db.exec(SQLITE_SCHEMA);
      if (!readOnly) db.exec(SQLITE_LEASE_SCHEMA);
      hasLedger = !readOnly || q("SELECT count(*) AS n FROM sqlite_schema WHERE type = 'table' AND name IN ('leases', 'lease_intents')").get().n === 2;
      if (requireLease) {
        requireLedger();
        if (q(`SELECT 1 FROM receipts LEFT JOIN lease_intents USING (k, operation_id)
          WHERE receipts.status = 'PENDING' AND lease_intents.r IS NULL LIMIT 1`).get())
          fail("INTENT_CONFLICT", "reconcile pending operations without a resource offline before starting a managed worker");
      }
    }, readOnly ? "DEFERRED" : "IMMEDIATE");
  } catch (error) {
    db.close();
    sqlite(error);
  }

  function metadata() {
    const rows = q(`SELECT origin, restore_id, (id = 1 AND version = 1 AND (${validOrigin})) AS valid FROM meta LIMIT 2`).all();
    if (rows.length > 1 || (rows.length && !rows[0].valid)) unsafe("invalid store metadata");
    if (!rows.length && q("SELECT 1 FROM heads UNION ALL SELECT 1 FROM receipts UNION ALL SELECT 1 FROM mappings LIMIT 1").get())
      unsafe("missing store metadata");
    if (rows.length) {
      const first = q("SELECT restore_id FROM heads ORDER BY restore_id LIMIT 1").get();
      const last = q("SELECT restore_id FROM heads ORDER BY restore_id DESC LIMIT 1").get();
      if (first && (first.restore_id !== rows[0].restore_id || last.restore_id !== rows[0].restore_id))
        unsafe("inconsistent restore generation");
    }
    return rows[0];
  }
  const heads = `SELECT heads.*, (${validOwner}) AS valid_owner, (${validCycle}) AS valid_cycle,
    (SELECT count(*) FROM receipts WHERE k = heads.k AND status = 'PENDING') AS pending_count FROM heads`;
  function checked(row) {
    if (!row.valid_owner) unsafe("partition key differs from the stored scope");
    if (row.pending !== row.pending_count) unsafe("pending count differs from pending receipts");
    if (!row.valid_cycle) unsafe("invalid stock cycle");
    return toHead(row);
  }
  const putHead = (k, head) =>
    q("INSERT INTO heads VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run(k, ...Object.values(head.scope), ...stateArgs(head), head.restoreId);

  function loadHead({ scope, key }, create) {
    const meta = metadata();
    const row = q(`${heads} WHERE k = ?`).get(key);
    if (row) return checked(row);
    if (q("SELECT 1 FROM receipts WHERE k = ? UNION ALL SELECT 1 FROM mappings WHERE k = ? LIMIT 1").get(key, key))
      unsafe("orphaned records");
    const head = newHead(scope, meta?.origin ?? "FRESH", meta?.restore_id);
    if (create) {
      if (!meta) q("INSERT INTO meta VALUES (1, 1, 'FRESH', NULL, NULL)").run();
      putHead(key, head);
    }
    return head;
  }

  // Every write goes through this conditional update inside the write lock.
  function swap(k, head, next) {
    const { changes } = q(
      "UPDATE heads SET revision = ?, mode = ?, block_reason = ?, evidence = ?, pending = ?, cursor = ?, cycle_digest = ?, cycle_offset = ?, cycle_total = ? WHERE k = ? AND revision = ?",
    ).run(...stateArgs(next), k, head.revision);
    if (changes !== 1) fail("REVISION_CONFLICT", "the partition moved past the expected revision");
  }

  // Runs inside the caller's transaction: the lease check and the write it guards share one write lock.
  function held(fence, live) {
    requireLedger();
    const lease = q(LEASE).get(fence.key);
    checkLease(lease, fence, live ?? lease?.live === 1);
    return { resource: fence.resource, owner: fence.owner, generation: fence.generation, epoch: fence.epoch, expiresAt: lease.expiresAt };
  }

  function partition(input, fence) {
    const target = scopeOf(input);
    const k = target.key;
    const guard = fence === undefined ? null : guardOf(target.scope, fence);
    const receiptOf = (operationId) => toReceipt(q(`${RECEIPTS} WHERE k = ? AND operation_id = ?`).get(k, operationId));
    const read = (work) => tx(() => work(loadHead(target, false)), "DEFERRED");
    const write = (work) => {
      if (!guard) unfenced();
      return tx(() => {
        if (guard) held(guard);
        return work(loadHead(target, true));
      });
    };
    // Invariant: what an earlier holder left unresolved on the resource is settled before anything new is dispatched or passed.
    const inherited = () => {
      if (guard && q(`SELECT 1 ${INHERITED} LIMIT 1`).get(...guard.blockers, guard.generation))
        fail("INTENT_CONFLICT", "an earlier holder left an unresolved operation on this resource");
    };

    function transition(plan, change) {
      return write((current) => {
        const next = plan(current, change);
        swap(k, current, next);
        return stateOf(next);
      });
    }

    return {
      async read() {
        return read(stateOf);
      },
      async receipt(operationId) {
        return read(() => receiptOf(validId("operationId", operationId)));
      },
      async pending() {
        return read(() => q(`${RECEIPTS} WHERE k = ? AND status = 'PENDING' ORDER BY operation_id`).all(k).map(toReceipt));
      },
      async mapping(localId) {
        return read(() => q("SELECT remote_id FROM mappings WHERE k = ? AND local_id = ?").get(k, validId("localId", localId))?.remote_id ?? null);
      },
      async begin(input) {
        const intent = intentOf(input);
        return write((current) => {
          const plan = planBegin(current, receiptOf(intent.operationId), intent);
          if (guard && !plan.created && plan.receipt.status === "PENDING" &&
              !q("SELECT 1 FROM lease_intents WHERE k = ? AND operation_id = ? AND r = ?").get(k, intent.operationId, guard.key))
            fail("INTENT_CONFLICT", "a pending operation belongs to a different resource");
          inherited();
          if (plan.created) {
            swap(k, current, plan.head);
            const { operationId, fingerprint, kind, intentRevision } = plan.receipt;
            q("INSERT INTO receipts VALUES (?, ?, ?, ?, 'PENDING', NULL, NULL, ?, NULL)").run(k, operationId, fingerprint, kind, intentRevision);
            if (guard) q("INSERT INTO lease_intents VALUES (?, ?, ?, ?)").run(k, operationId, guard.key, guard.generation);
          }
          return { created: plan.created, revision: plan.head.revision, receipt: plan.receipt };
        });
      },
      async commit(input) {
        const change = commitOf(input);
        return write((current) => {
          const next = planCommit(current, change);
          swap(k, current, next);
          for (const { operationId, status, result } of change.outcomes) {
            const { changes } = q(
              "UPDATE receipts SET status = ?, remote_id = ?, code = ?, outcome_revision = ? WHERE k = ? AND operation_id = ? AND status = 'PENDING'",
            ).run(status, result.remoteId, result.code, next.revision, k, operationId);
            if (changes !== 1) fail("NOT_PENDING", "an outcome names an operation that is not pending");
            if (guard) {
              const removed = q("DELETE FROM lease_intents WHERE k = ? AND operation_id = ? AND r IN (?, ?)").run(k, operationId, ...guard.blockers);
              if (!removed.changes) fail("INTENT_CONFLICT", "an outcome belongs to a different resource");
            } else q("DELETE FROM lease_intents WHERE k = ? AND operation_id = ?").run(k, operationId);
          }
          if (progressMoved(current, next)) inherited();
          for (const { localId, remoteId } of change.mappings)
            if (remoteId === null) q("DELETE FROM mappings WHERE k = ? AND local_id = ?").run(k, localId);
            else {
              if (q("SELECT 1 FROM mappings WHERE k = ? AND remote_id = ? AND local_id <> ?").get(k, remoteId, localId))
                fail("MAPPING_CONFLICT", "the remote object is already mapped to another local object");
              q("INSERT INTO mappings VALUES (?, ?, ?) ON CONFLICT (k, local_id) DO UPDATE SET remote_id = excluded.remote_id").run(k, localId, remoteId);
            }
          return stateOf(next);
        });
      },
      block: async (input) => transition(planBlock, blockOf(input)),
      unblock: async (input) => transition(planUnblock, unblockOf(input)),
    };
  }

  return {
    requireLease,
    scope: partition,
    async claim(input) {
      const { resource, key, owner, ttlMs } = claimOf(input);
      return tx(() => {
        const lease = q(LEASE).get(key);
        if (lease?.live) fail("LEASE_HELD", "the resource is leased until it is released or expires");
        if (lease?.generation >= MAX_INT) fail("LEASE_LIMIT", "lease generations exhausted");
        // The row outlives release and expiry, so the generation only ever counts up.
        if (lease) q(`UPDATE leases SET generation = generation + 1, owner = ?, expires_at = ${NOW} + ? WHERE r = ?`).run(owner, ttlMs, key);
        else q(`INSERT INTO leases VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ${NOW} + ?)`).run(key, ...Object.values(resource), randomBytes(16).toString("hex"), owner, ttlMs);
        const { epoch, generation, expiresAt } = q(LEASE).get(key);
        return { resource, owner, generation, epoch, expiresAt };
      });
    },
    async renew(input, ttlMs) {
      const fence = fenceOf(input);
      const ttl = ttlOf(ttlMs);
      return tx(() => {
        held(fence);
        q(`UPDATE leases SET expires_at = ${NOW} + ? WHERE r = ?`).run(ttl, fence.key);
        return held(fence, true);
      });
    },
    async release(input) {
      const fence = fenceOf(input);
      tx(() => {
        held(fence, true);
        q("UPDATE leases SET owner = NULL, expires_at = NULL WHERE r = ?").run(fence.key);
      });
    },
    async unresolved(input) {
      const fence = fenceOf(input);
      return tx(() => {
        held(fence);
        return q(`SELECT k, operation_id AS operationId, lease_intents.r, lease_intents.generation ${INHERITED} ORDER BY k, operation_id`)
          .all(...fence.blockers, fence.generation)
          .map((row) => ({ scope: scopeOfKey(row.k), operationId: row.operationId, generation: row.r === fence.key ? row.generation : null }));
      }, "DEFERRED");
    },
    async snapshot() {
      if (arguments.length) fail("INVALID", "snapshot takes no filters");
      return tx(() => {
        metadata();
        const owned = (sql, map) => Object.groupBy(q(sql).all().map((row) => ({ k: row.k, row: map(row) })), (entry) => entry.k);
        const rows = q(heads).all();
        if (q("PRAGMA foreign_key_check").get()) unsafe("orphaned records");
        const receipts = owned(RECEIPTS, toReceipt);
        const mappings = owned(MAPPINGS, ({ localId, remoteId }) => ({ localId, remoteId }));
        const of = (group, k) => (group[k] ?? []).map((entry) => entry.row);
        const snapshot = sealSnapshot(rows.map((row) => ({ ...checked(row), receipts: of(receipts, row.k), mappings: of(mappings, row.k) })));
        openSnapshot(snapshot, randomBytes(16).toString("hex"));
        return snapshot;
      }, "DEFERRED");
    },
    async restore(snapshot) {
      unfenced();
      const restoreId = randomBytes(16).toString("hex");
      const rows = openSnapshot(snapshot, restoreId);
      tx(() => {
        if (metadata()) fail("NOT_EMPTY", "restore needs an empty store");
        q("INSERT INTO meta VALUES (1, 1, 'RESTORED', ?, ?)").run(restoreId, snapshot.digest);
        // No lease survives a restore: the next claim starts a new epoch, so no earlier fence can match it.
        q("DELETE FROM leases").run();
        for (const { key, head, receipts, mappings } of rows) {
          putHead(key, head);
          for (const row of receipts) {
            q("INSERT INTO receipts VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
              key, row.operationId, row.fingerprint, row.kind, row.status, row.result?.remoteId ?? null, row.result?.code ?? null, row.intentRevision, row.outcomeRevision,
            );
            if (row.status === "PENDING") q("INSERT INTO lease_intents VALUES (?, ?, ?, 0)").run(key, row.operationId, unattributedKey(head.scope.environment));
          }
          for (const row of mappings) q("INSERT INTO mappings VALUES (?, ?, ?)").run(key, row.localId, row.remoteId);
        }
      });
      return { partitions: rows.length, mode: "BLOCKED" };
    },
    async close() {
      cache.clear();
      db.close();
    },
  };
}
