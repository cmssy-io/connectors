import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { chmodSync, linkSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, test } from "node:test";
import { credentialStoreConformance } from "../conformance/suite.mjs";
import { createVault, openSqliteCredentials } from "../index.mjs";

// Synthetic data only: every store lives in a private temp directory removed after the run.
const root = mkdtempSync(join(tmpdir(), "credentials-sqlite-"));
after(() => rmSync(root, { recursive: true, force: true }));
let seq = 0;
const fresh = () => join(root, `vault-${++seq}.db`);
const rejects = (promise, code, why) => assert.rejects(promise, (error) => error.name === "CredentialError" && error.code === code, why);

credentialStoreConformance({
  name: "sqlite",
  create: async () => {
    const filename = fresh();
    return { open: () => openSqliteCredentials({ filename }) };
  },
});

const SCOPE = { workspaceId: "ws_1", integrationId: "int_1", environment: "SANDBOX", accountId: "acct_1", marketplace: "allegro", sellerId: "seller_1", clientId: "client_1" };
const K = JSON.stringify(Object.values(SCOPE));
const SEALED = "A".repeat(43);

test("the vault file is private and nothing else is ever opened as a vault", async () => {
  const filename = fresh();
  await (await openSqliteCredentials({ filename })).close();
  assert.equal(statSync(filename).mode & 0o777, 0o600, "A new vault file must be owner-only; it holds seller grants.");

  await rejects(openSqliteCredentials({ filename: "relative.db" }), "INVALID", "A relative path would resolve against whatever cwd the worker has.");
  await rejects(openSqliteCredentials({ filename: ":memory:" }), "INVALID", "An in-memory vault silently loses the refresh claim.");
  await rejects(openSqliteCredentials({ filename: `file:${filename}?mode=ro` }), "INVALID", "URI filenames would bypass the file checks.");
  await rejects(openSqliteCredentials({ filename: join(root, "missing", "v.db") }), "STORE_UNSAFE", "The adapter must not create directories on its own.");

  const loose = fresh();
  writeFileSync(loose, "", { mode: 0o644 });
  chmodSync(loose, 0o644);
  await rejects(openSqliteCredentials({ filename: loose }), "STORE_UNSAFE", "A group/world readable file was accepted as a vault.");
  assert.equal(statSync(loose).size, 0, "Refusal must not write a schema into the existing file.");

  const alias = fresh();
  symlinkSync(filename, alias);
  await rejects(openSqliteCredentials({ filename: alias }), "STORE_UNSAFE", "A symlink could point the vault at another file.");
  const twin = fresh();
  linkSync(filename, twin);
  await rejects(openSqliteCredentials({ filename }), "STORE_UNSAFE", "A hard-linked vault is readable through a path nobody checked.");
  rmSync(twin);

  const foreign = fresh();
  writeFileSync(foreign, "", { mode: 0o600 });
  const other = new DatabaseSync(foreign);
  other.exec("CREATE TABLE notes (body TEXT); PRAGMA application_id = 7");
  other.close();
  await rejects(openSqliteCredentials({ filename: foreign }), "STORE_UNSAFE", "Another application's database must not be adopted as a vault.");
});

test("the schema refuses rows outside the whitelist, whoever writes them", async () => {
  const filename = fresh();
  await (await openSqliteCredentials({ filename })).close();
  const db = new DatabaseSync(filename);
  after(() => db.close());
  const columns = db.prepare("SELECT name FROM pragma_table_info('grants') ORDER BY name").all().map((row) => row.name);
  assert.deepEqual(columns, ["claim", "k", "key_id", "revision", "sealed", "state", "updated_at"], "The table must have no column a plaintext secret could be written to.");
  assert.deepEqual(db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table'").all().map((row) => row.name), ["grants"], "The vault must own exactly this table.");
  const insert = db.prepare("INSERT INTO grants (k, revision, state, claim, key_id, sealed, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)");
  const valid = [K, 1, "ACTIVE", null, "v1", SEALED, 1];
  const refused = [
    [K, 0, "ACTIVE", null, "v1", SEALED, 1],
    [K, 1, "PENDING", null, "v1", SEALED, 1],
    [K, 1, "ACTIVE", "a".repeat(32), "v1", SEALED, 1],
    [K, 1, "REFRESHING", null, "v1", SEALED, 1],
    [K, 1, "REFRESHING", "not-a-claim", "v1", SEALED, 1],
    [K, 1, "ACTIVE", null, "", SEALED, 1],
    [K, 1, "ACTIVE", null, "v1", '{"accessToken":"x"}', 1],
    [K, 1, "ACTIVE", null, "v1", "short", 1],
    [K, 1, "ACTIVE", null, "v1", SEALED, -1],
    ["", 1, "ACTIVE", null, "v1", SEALED, 1],
  ];
  for (const row of refused) assert.throws(() => insert.run(...row), /constraint/i, `The schema accepted ${JSON.stringify(row.slice(1, 5))}; it is the last line keeping malformed grants out.`);
  assert.equal(insert.run(...valid).changes, 1, "A well-formed row must be accepted, or the refusals above prove nothing.");
});

test("neither tokens nor keys reach the disk in the clear", async () => {
  const filename = fresh();
  const key = randomBytes(32);
  const store = await openSqliteCredentials({ filename });
  let clock = 1_800_000_000_000;
  const grant = createVault({ store, keys: { v1: key }, activeKeyId: "v1", now: () => clock }).scope(SCOPE);
  const stage = (n) => ({ accessToken: `plain-access-${n}`, refreshToken: `plain-refresh-${n}`, expiresAt: clock + 1000 });
  await grant.authorize(stage(1), async () => {});
  await grant.accessToken({ refresh: async () => stage(2), verify: async () => {} });
  await grant.accessToken({ refresh: async () => Promise.reject(new Error("lost")), verify: async () => {} }).catch(() => {});
  await grant.authorize(stage(3), async () => {});
  await grant.disconnect();
  await store.close();

  const files = readdirSync(root).filter((name) => name.startsWith(`vault-${seq}.db`));
  assert.equal(files.includes(`vault-${seq}.db`), true, "The fixture must scan the vault that was just written.");
  for (const name of files) {
    const bytes = readFileSync(join(root, name));
    for (const needle of ["plain-access", "plain-refresh", "accessToken", "refreshToken"])
      assert.equal(bytes.includes(needle), false, `${needle} is readable in the vault file; a copied database must be useless without the key.`);
    for (const form of [key, key.toString("base64url"), key.toString("hex"), key.toString("base64")])
      assert.equal(bytes.includes(form), false, "The encryption key must never be written next to the ciphertext.");
  }
});

test("a closed store refuses further use", async () => {
  const store = await openSqliteCredentials({ filename: fresh() });
  await store.close();
  await rejects(store.get(K), "STORE_CLOSED", "A closed vault must fail loudly, not look empty and read as disconnected.");
});
