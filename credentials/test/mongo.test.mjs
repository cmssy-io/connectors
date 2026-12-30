import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { after, test } from "node:test";
import { MongoClient } from "mongodb";
import { credentialStoreConformance } from "../conformance/suite.mjs";
import { createVault, openMongoCredentials } from "../index.mjs";

// Pinned on purpose: these tests may only ever touch new random databases on the local replica.
const URL = "mongodb://127.0.0.1:27318/?directConnection=true";
const client = new MongoClient(URL, { serverSelectionTimeoutMS: 5000 });
const created = [];

async function freshDb() {
  const dbName = `credentials_test_${randomBytes(8).toString("hex")}`;
  const existing = await client.db(dbName).listCollections({}, { nameOnly: true }).toArray();
  assert.deepEqual(existing, [], "The random test database already exists; refusing to reuse it.");
  created.push(dbName);
  return dbName;
}

after(async () => {
  for (const dbName of created) await client.db(dbName).dropDatabase();
  await client.close();
});

credentialStoreConformance({
  name: "mongodb",
  create: async () => {
    const dbName = await freshDb();
    return { open: () => openMongoCredentials({ client, dbName }) };
  },
});

const SCOPE = { workspaceId: "ws_1", integrationId: "int_1", environment: "SANDBOX", accountId: "acct_1", marketplace: "allegro", sellerId: "seller_1", clientId: "client_1" };
const K = JSON.stringify(Object.values(SCOPE));
const SEALED = "A".repeat(43);

test("the database refuses documents outside the whitelist, whoever writes them", async () => {
  const dbName = await freshDb();
  await openMongoCredentials({ client, dbName });
  const db = client.db(dbName);
  const names = (await db.listCollections({}, { nameOnly: true }).toArray()).map((entry) => entry.name);
  assert.deepEqual(names, ["credential_grants"], "The vault must own exactly this collection; a new one needs its own validator.");
  const valid = { _id: K, revision: 1, state: "ACTIVE", claim: null, keyId: "v1", sealed: SEALED, updatedAt: 1_800_000_000_000 };
  const refused = [
    { ...valid, accessToken: "x" },
    { ...valid, tokens: { refreshToken: "x" } },
    { ...valid, sealed: '{"accessToken":"x"}' },
    { ...valid, sealed: "short" },
    { ...valid, state: "PENDING" },
    { ...valid, revision: 0 },
    { ...valid, claim: "a".repeat(32) },
    { ...valid, state: "REFRESHING" },
    { ...valid, state: "REFRESHING", claim: "not-a-claim" },
    { ...valid, keyId: "" },
    { ...valid, updatedAt: "now" },
  ];
  for (const doc of refused)
    await assert.rejects(db.collection("credential_grants").insertOne(doc), (error) => {
      assert.equal(error.code, 121, "credential_grants accepted a document outside its whitelist; the validator is the last line keeping plaintext out of backups.");
      return true;
    });
  assert.equal((await db.collection("credential_grants").insertOne(valid)).acknowledged, true, "A well-formed document must be accepted, or the refusals above prove nothing.");
});

test("neither tokens nor keys reach the database in the clear", async () => {
  const dbName = await freshDb();
  const key = randomBytes(32);
  const store = await openMongoCredentials({ client, dbName });
  let clock = 1_800_000_000_000;
  const grant = createVault({ store, keys: { v1: key }, activeKeyId: "v1", now: () => clock }).scope(SCOPE);
  const stage = (n) => ({ accessToken: `plain-access-${n}`, refreshToken: `plain-refresh-${n}`, expiresAt: clock + 1000 });
  const stored = [];
  const capture = async () => stored.push(JSON.stringify(await client.db(dbName).collection("credential_grants").find({}).toArray()));
  await grant.authorize(stage(1), async () => {});
  await capture();
  await grant.accessToken({ refresh: async () => (await capture(), stage(2)), verify: capture });
  await capture();
  await grant.disconnect();
  await capture();

  assert.equal(stored.length, 5, "The fixture must look at the document in every state it passes through.");
  for (const text of stored) {
    for (const needle of ["plain-access", "plain-refresh", "accessToken", "refreshToken"])
      assert.equal(text.includes(needle), false, `${needle} is readable in the stored document; a database dump must be useless without the key.`);
    for (const form of [key.toString("base64url"), key.toString("hex"), key.toString("base64")])
      assert.equal(text.includes(form), false, "The encryption key must never be written next to the ciphertext.");
  }
});

test("a closed store refuses further use and leaves the injected client open", async () => {
  const store = await openMongoCredentials({ client, dbName: await freshDb() });
  await store.close();
  await assert.rejects(store.get(K), (error) => error.name === "CredentialError" && error.code === "STORE_CLOSED", "A closed vault must fail loudly, not look empty and read as disconnected.");
  assert.deepEqual(await client.db("admin").command({ ping: 1 }).then((reply) => reply.ok), 1, "The client belongs to the host; closing the store must not close it.");
});
