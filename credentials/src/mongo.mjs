import { MAX_INT, PATTERNS, STATES, fail } from "./contract.mjs";

const COLLECTION = "credential_grants";
// Single-document swaps, acknowledged by a majority and read from the primary: no transaction needed.
const DURABLE = { timeoutMS: 10000, writeConcern: { w: "majority", journal: true }, readConcern: { level: "majority" }, readPreference: "primary" };
const DUPLICATE_KEY = 11000;
const NAMESPACE_EXISTS = 48;

const str = (pattern) => ({ bsonType: "string", pattern: pattern.source });
const pin = (values) => ({ enum: values });
const obj = (properties) => ({ bsonType: "object", additionalProperties: false, required: Object.keys(properties), properties });
const grant = (state, claim) => ({
  _id: { bsonType: "string", maxLength: 1024, pattern: '^\\[".*"\\]$' },
  revision: { bsonType: "int", minimum: 1, maximum: MAX_INT },
  state,
  claim,
  keyId: str(PATTERNS.keyId),
  sealed: str(PATTERNS.sealed),
  updatedAt: { bsonType: "number", minimum: 0 },
});

// Storage refuses anything outside this whitelist, whatever code wrote it. There is no plaintext field.
export const MONGO_SCHEMA = {
  oneOf: [
    obj(grant(pin(STATES.filter((state) => state !== "REFRESHING")), pin([null]))),
    obj(grant(pin(["REFRESHING"]), str(PATTERNS.claim))),
  ],
};

// The client is injected and stays the host's: this module never imports the driver or opens a connection.
export async function openMongoCredentials({ client, dbName }) {
  const db = client.db(dbName, { timeoutMS: 10000 });
  const rules = { validator: { $jsonSchema: MONGO_SCHEMA }, validationLevel: "strict", validationAction: "error" };
  await db.createCollection(COLLECTION, rules).catch((error) => {
    if (error.code !== NAMESPACE_EXISTS) throw error;
    return db.command({ collMod: COLLECTION, ...rules });
  });
  let grants = db.collection(COLLECTION, DURABLE);
  const open = () => grants ?? fail("STORE_CLOSED", "the vault is closed");

  return {
    async get(k) {
      const doc = await open().findOne({ _id: k }, { projection: { _id: 0 } });
      return doc && { revision: doc.revision, state: doc.state, claim: doc.claim, keyId: doc.keyId, sealed: doc.sealed, updatedAt: doc.updatedAt };
    },
    // Writes the row only if the grant is still at expectedRevision (0: no grant yet). Returns whether it did.
    async put(k, expectedRevision, { revision, state, claim, keyId, sealed, updatedAt }) {
      const row = { revision, state, claim, keyId, sealed, updatedAt };
      if (expectedRevision !== 0) return (await open().updateOne({ _id: k, revision: expectedRevision }, { $set: row })).matchedCount === 1;
      try {
        await open().insertOne({ _id: k, ...row });
        return true;
      } catch (error) {
        if (error.code === DUPLICATE_KEY) return false;
        throw error;
      }
    },
    async keyUsage() {
      const rows = await open().aggregate([{ $group: { _id: "$keyId", n: { $sum: 1 } } }, { $sort: { _id: 1 } }]).toArray();
      return Object.fromEntries(rows.map((row) => [row._id, row.n]));
    },
    async close() {
      grants = null;
    },
  };
}
