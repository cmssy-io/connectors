import { closeSync, constants, lstatSync, openSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { MAX_INT, STATES, fail } from "./contract.mjs";

export const SQLITE_APPLICATION_ID = 0x434d5343;
const SCHEMA_VERSION = 1;
const SQLITE_BUSY = 5;
const SQLITE_LOCKED = 6;
const SQLITE_NOTADB = 26;

// CHECK passes on NULL, so every rule is forced to a boolean.
const rule = (sql) => `CHECK ((${sql}) IS TRUE)`;
const chars = (col, set, min, max, first) =>
  `instr(${col}, char(0)) = 0 AND length(${col}) BETWEEN ${min} AND ${max} AND ${col} NOT GLOB '*[^${set}]*'` + (first ? ` AND ${col} GLOB '[${first}]*'` : "");
const need = (type, sql) => `${type} NOT NULL ${rule(sql)}`;

// Storage refuses anything outside this whitelist, whatever code wrote it. There is no plaintext column.
export const SQLITE_SCHEMA = `
CREATE TABLE grants (
  k ${need("TEXT PRIMARY KEY", "length(k) <= 1024 AND CASE WHEN json_valid(k) THEN json_array_length(k) = 7 ELSE 0 END")},
  revision ${need("INTEGER", `revision BETWEEN 1 AND ${MAX_INT}`)},
  state ${need("TEXT", `state IN (${STATES.map((state) => `'${state}'`).join()})`)},
  claim TEXT ${rule(`claim IS NULL OR (${chars("claim", "a-f0-9", 32, 32)})`)},
  key_id ${need("TEXT", chars("key_id", "A-Za-z0-9_.-", 1, 64, "A-Za-z0-9"))},
  sealed ${need("TEXT", chars("sealed", "A-Za-z0-9_-", 43, 32768))},
  updated_at ${need("INTEGER", "updated_at >= 0")},
  ${rule("(state = 'REFRESHING') = (claim IS NOT NULL)")}
) STRICT, WITHOUT ROWID;
PRAGMA application_id = ${SQLITE_APPLICATION_ID};
PRAGMA user_version = ${SCHEMA_VERSION};
`;

const unsafe = (message) => fail("STORE_UNSAFE", message);

// The vault is owner-only: no symlink, hard link, foreign owner or shared directory may stand in for it.
export function secureFile(input) {
  if (typeof input !== "string" || !isAbsolute(input)) fail("INVALID", "filename must be an absolute file path");
  let dir;
  try {
    dir = realpathSync(dirname(input));
  } catch {
    unsafe("the vault directory does not exist");
  }
  const file = join(dir, basename(input));
  const uid = process.getuid?.();
  const owned = (stat, bits) => uid === undefined || (stat.uid === uid && !(stat.mode & bits));
  if (!owned(statSync(dir), 0o022)) unsafe("the vault directory is writable by another user");
  try {
    closeSync(openSync(file, constants.O_RDWR | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), 0o600));
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
  }
  for (const suffix of ["", "-journal", "-wal", "-shm"]) {
    const stat = lstatSync(file + suffix, { throwIfNoEntry: false });
    if (stat && !(stat.isFile() && stat.nlink === 1 && owned(stat, 0o077))) unsafe("the vault file must be a regular file private to its owner");
  }
  return file;
}

export async function openSqliteCredentials({ filename, busyTimeoutMs = 5000 }) {
  if (!Number.isInteger(busyTimeoutMs) || busyTimeoutMs < 0 || busyTimeoutMs > 60000) fail("INVALID", "busyTimeoutMs is malformed");
  let db = new DatabaseSync(secureFile(filename));
  const cache = new Map();
  const q = (sql) => cache.get(sql) ?? cache.set(sql, db.prepare(sql)).get(sql);
  const sqlite = (error) => {
    const errcode = error?.errcode & 0xff;
    if (errcode === SQLITE_BUSY || errcode === SQLITE_LOCKED) fail("STORE_BUSY", "another process holds the vault, nothing was written");
    if (errcode === SQLITE_NOTADB) unsafe("the file is not a credential vault");
    throw error;
  };
  // Each call is one statement, so SQLite's own write lock makes the revision swap atomic across processes.
  const run = (work) => {
    if (!db) fail("STORE_CLOSED", "the vault is closed");
    try {
      return work();
    } catch (error) {
      sqlite(error);
    }
  };

  try {
    // rollback journal + EXTRA + fullfsync: a claim that returned survives a crash or power loss.
    db.exec(`PRAGMA busy_timeout = ${busyTimeoutMs}; PRAGMA trusted_schema = OFF; PRAGMA synchronous = EXTRA; PRAGMA fullfsync = ON; PRAGMA secure_delete = ON`);
    db.exec("BEGIN IMMEDIATE");
    try {
      const pragma = (name) => Object.values(db.prepare(`PRAGMA ${name}`).get())[0];
      const used = db.prepare("SELECT count(*) AS n FROM sqlite_schema").get().n;
      if (pragma("application_id") !== SQLITE_APPLICATION_ID || pragma("user_version") !== SCHEMA_VERSION) {
        if (used || pragma("application_id") || pragma("user_version")) unsafe("the file is not a credential vault");
        db.exec(SQLITE_SCHEMA);
      }
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  } catch (error) {
    db.close();
    sqlite(error);
  }

  return {
    async get(k) {
      const row = run(() => q("SELECT revision, state, claim, key_id AS keyId, sealed, updated_at AS updatedAt FROM grants WHERE k = ?").get(k));
      return row ? { ...row } : null;
    },
    // Writes the row only if the grant is still at expectedRevision (0: no grant yet). Returns whether it did.
    async put(k, expectedRevision, { revision, state, claim, keyId, sealed, updatedAt }) {
      const { changes } = run(() =>
        expectedRevision === 0
          ? q("INSERT INTO grants (k, revision, state, claim, key_id, sealed, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT (k) DO NOTHING").run(k, revision, state, claim, keyId, sealed, updatedAt)
          : q("UPDATE grants SET revision = ?, state = ?, claim = ?, key_id = ?, sealed = ?, updated_at = ? WHERE k = ? AND revision = ?").run(revision, state, claim, keyId, sealed, updatedAt, k, expectedRevision),
      );
      return changes === 1;
    },
    async keyUsage() {
      return Object.fromEntries(run(() => q("SELECT key_id AS keyId, count(*) AS n FROM grants GROUP BY key_id ORDER BY key_id").all()).map((row) => [row.keyId, row.n]));
    },
    async close() {
      if (!db) return;
      cache.clear();
      db.close();
      db = null;
    },
  };
}
