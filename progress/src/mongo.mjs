import { randomBytes } from "node:crypto";
import {
  BLOCK_REASONS,
  ENVIRONMENTS,
  MAX_INT,
  MODES,
  OUTCOMES,
  PATTERNS,
  ProgressError,
  blockOf,
  commitOf,
  intentOf,
  newHead,
  openSnapshot,
  planBegin,
  planBlock,
  planCommit,
  planUnblock,
  scopeOf,
  sealSnapshot,
  stateOf,
  unblockOf,
  validId,
} from "./contract.mjs";

const TXN = { readConcern: { level: "snapshot" }, writeConcern: { w: "majority" }, readPreference: "primary" };
const DUPLICATE_KEY = 11000;
const NAMESPACE_EXISTS = 48;
const bare = { projection: { _id: 0, k: 0 } };

const str = (pattern) => ({ bsonType: "string", pattern: pattern.source });
const pin = (values) => ({ enum: values });
const orNull = (schema) => ({ anyOf: [{ bsonType: "null" }, schema] });
const obj = (properties) => ({ bsonType: "object", additionalProperties: false, required: Object.keys(properties), properties });
const int = { bsonType: "int", minimum: 0, maximum: MAX_INT };
const safeString = pattern => ({ ...str(pattern), pattern: "^(?!(?i:ci_|cs_|gh[pousr]_|github_pat_|sk-|eyJ[A-Za-z0-9_-]+[.]))" + pattern.source.slice(1) });
const id = safeString(PATTERNS.id);
const digest = str(PATTERNS.digest);
const generation = str(/^[0-9a-f]{32}$/);
const newRestoreId = () => randomBytes(16).toString("hex");
const key = { bsonType: "string", maxLength: 1024 };
const rowId = { bsonType: "objectId" };

// Storage refuses anything outside these whitelists, whatever code wrote it.
export const MONGO_SCHEMAS = {
  progress_meta: {
    oneOf: [
      obj({ _id: pin(["store"]), version: pin([1]), origin: pin(["FRESH"]), snapshotDigest: pin([null]), restoreId: pin([null]) }),
      obj({ _id: pin(["store"]), version: pin([1]), origin: pin(["RESTORED"]), snapshotDigest: digest, restoreId: generation }),
    ],
  },
  progress_heads: obj({
    _id: key,
    restoreId: orNull(generation),
    scope: obj({ workspaceId: id, integrationId: id, environment: pin(ENVIRONMENTS), accountId: id, stream: id }),
    revision: int,
    mode: pin(MODES),
    blockReason: orNull(pin(BLOCK_REASONS)),
    evidence: orNull(digest),
    pending: int,
    cursor: orNull(safeString(PATTERNS.cursor)),
    cycle: orNull(obj({ digest, offset: int, total: int })),
  }),
  progress_receipts: obj({
    _id: rowId,
    k: key,
    operationId: id,
    fingerprint: digest,
    kind: str(PATTERNS.kind),
    status: pin(["PENDING", ...OUTCOMES]),
    result: orNull(obj({ remoteId: orNull(id), code: orNull(str(PATTERNS.code)) })),
    intentRevision: int,
    outcomeRevision: orNull(int),
  }),
  progress_mappings: obj({ _id: rowId, k: key, localId: id, remoteId: id }),
};

const fail = (code, message) => {
  throw new ProgressError(code, message);
};

export async function openMongoProgressStore({ client, dbName }) {
  const db = client.db(dbName);
  for (const [name, schema] of Object.entries(MONGO_SCHEMAS)) {
    const rules = { validator: { $jsonSchema: schema }, validationLevel: "strict", validationAction: "error" };
    await db.createCollection(name, rules).catch((error) => {
      if (error.code !== NAMESPACE_EXISTS) throw error;
      return db.command({ collMod: name, ...rules });
    });
  }
  const [meta, heads, receipts, mappings] = Object.keys(MONGO_SCHEMAS).map((name) => db.collection(name));
  await receipts.createIndex({ k: 1, operationId: 1 }, { unique: true });
  await receipts.createIndex({ k: 1, status: 1, operationId: 1 });
  await mappings.createIndex({ k: 1, localId: 1 }, { unique: true });
  await mappings.createIndex({ k: 1, remoteId: 1 }, { unique: true });

  const tx = (work) => client.withSession((session) => session.withTransaction(() => work(session), TXN));

  async function loadHead(session, { scope, key }, create) {
    const current = await heads.findOne({ _id: key }, { session });
    const stored = await meta.findOne({ _id: "store" }, { session });
    if (current) {
      if (!stored || current.restoreId !== stored.restoreId) fail("STORE_INVALID", "restore generation mismatch");
      if (scopeOf(current.scope).key !== key) fail("STORE_INVALID", "the stored scope differs from its partition key");
      const count = await receipts.countDocuments({ k: key, status: "PENDING" }, { session });
      if (count !== current.pending) fail("STORE_INVALID", "pending count differs from receipts");
      return current;
    }
    for (const child of [receipts, mappings])
      if (await child.findOne({ k: key }, { session, projection: { _id: 1 } })) fail("STORE_INVALID", "orphaned records");
    if (!stored && await heads.findOne({}, { session, projection: { _id: 1 } })) fail("STORE_INVALID", "missing store metadata");
    const head = { _id: key, ...newHead(scope, stored?.origin ?? "FRESH", stored?.restoreId ?? null) };
    if (create) {
      if (!stored) await meta.insertOne({ _id: "store", version: 1, origin: "FRESH", snapshotDigest: null, restoreId: null }, { session });
      await heads.insertOne(head, { session });
    }
    return head;
  }

  // Competing first writes or a restore may win the unique meta/head insert.
  async function write(target, work) {
    for (let attempt = 0; ; attempt++)
      try {
        return await tx(async (session) => work(session, await loadHead(session, target, true)));
      } catch (error) {
        if (error.code !== DUPLICATE_KEY || error.keyPattern?._id !== 1 || attempt === 5) throw error;
      }
  }

  // Every write goes through this conditional update, so writers of one partition serialize on its head.
  async function swap(session, head, next) {
    const { matchedCount } = await heads.updateOne({ _id: head._id, revision: head.revision }, { $set: stateOf(next) }, { session });
    if (!matchedCount) fail("REVISION_CONFLICT", "the partition moved past the expected revision");
  }

  function partition(input) {
    const target = scopeOf(input);
    const k = target.key;

    const read = work => tx(async session => {
      await loadHead(session, target, false);
      return work(session);
    });

    async function transition(plan, change) {
      return write(target, async (session, current) => {
        const next = plan(current, change);
        await swap(session, current, next);
        return stateOf(next);
      });
    }

    return {
      async read() {
        return tx(async (session) => stateOf(await loadHead(session, target, false)));
      },
      async receipt(operationId) {
        const id = validId("operationId", operationId);
        return read(session => receipts.findOne({ k, operationId: id }, { ...bare, session }));
      },
      async pending() {
        return read(session => receipts.find({ k, status: "PENDING" }, { ...bare, session }).sort({ operationId: 1 }).toArray());
      },
      async mapping(localId) {
        const id = validId("localId", localId);
        return read(async session => (await mappings.findOne({ k, localId: id }, { session }))?.remoteId ?? null);
      },
      async begin(input) {
        const intent = intentOf(input);
        return write(target, async (session, current) => {
          const existing = await receipts.findOne({ k, operationId: intent.operationId }, { ...bare, session });
          const plan = planBegin(current, existing, intent);
          if (plan.created) {
            await swap(session, current, plan.head);
            await receipts.insertOne({ k, ...plan.receipt }, { session });
          }
          return { created: plan.created, revision: plan.head.revision, receipt: plan.receipt };
        });
      },
      async commit(input) {
        const change = commitOf(input);
        try {
          return await write(target, async (session, current) => {
            const next = planCommit(current, change);
            await swap(session, current, next);
            for (const { operationId, status, result } of change.outcomes) {
              const { matchedCount } = await receipts.updateOne(
                { k, operationId, status: "PENDING" },
                { $set: { status, result, outcomeRevision: next.revision } },
                { session },
              );
              if (!matchedCount) fail("NOT_PENDING", "an outcome names an operation that is not pending");
            }
            // The unique remote index rejects in-place swaps. Abort the whole commit on collision.
            for (const { localId, remoteId } of change.mappings)
              if (remoteId === null) await mappings.deleteOne({ k, localId }, { session });
              else await mappings.updateOne({ k, localId }, { $set: { remoteId } }, { upsert: true, session });
            return stateOf(next);
          });
        } catch (error) {
          if (error.code === DUPLICATE_KEY && error.keyPattern?.remoteId === 1) fail("MAPPING_CONFLICT", "the remote object is already mapped to another local object");
          throw error;
        }
      },
      block: async (input) => transition(planBlock, blockOf(input)),
      unblock: async (input) => transition(planUnblock, unblockOf(input)),
    };
  }

  return {
    scope: partition,
    async snapshot() {
      return tx(async (session) => {
        const all = (collection) => collection.find({}, { session }).toArray();
        const partitions = new Map();
        const stored = await meta.findOne({ _id: "store" }, { session });
        for (const head of await all(heads)) {
          if (!stored || head.restoreId !== stored.restoreId) fail("SNAPSHOT_INVALID", "restore generation mismatch");
          if (scopeOf(head.scope).key !== head._id) fail("SNAPSHOT_INVALID", "the stored scope differs from its partition key");
          partitions.set(head._id, { ...head, receipts: [], mappings: [] });
        }
        for (const [collection, field] of [[receipts, "receipts"], [mappings, "mappings"]]) {
          for (const row of await all(collection)) {
            const owner = partitions.get(row.k);
            if (!owner) fail("SNAPSHOT_INVALID", "a stored row has no partition");
            owner[field].push(row);
          }
        }
        const snapshot = sealSnapshot([...partitions.values()]);
        openSnapshot(snapshot, newRestoreId());
        return snapshot;
      });
    },
    async restore(snapshot) {
      const restoreId = newRestoreId();
      const rows = openSnapshot(snapshot, restoreId);
      const snapshotDigest = snapshot.digest;
      const notEmpty = () => fail("NOT_EMPTY", "restore needs an empty store");
      const tagged = (field) => rows.flatMap((row) => row[field].map((entry) => ({ k: row.key, ...entry })));
      try {
        await tx(async (session) => {
          for (const collection of [meta, heads, receipts, mappings])
            if (await collection.countDocuments({}, { session, limit: 1 })) notEmpty();
          await meta.insertOne({ _id: "store", version: 1, origin: "RESTORED", snapshotDigest, restoreId }, { session });
          const fill = (collection, docs) => docs.length && collection.insertMany(docs, { session });
          await fill(heads, rows.map((row) => ({ _id: row.key, ...row.head })));
          await fill(receipts, tagged("receipts"));
          await fill(mappings, tagged("mappings"));
        });
      } catch (error) {
        if (error.code === DUPLICATE_KEY) notEmpty();
        throw error;
      }
      return { partitions: rows.length, mode: "BLOCKED" };
    },
  };
}
