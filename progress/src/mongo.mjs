import { createHash, randomBytes } from "node:crypto";
import {
  BLOCK_REASONS,
  ENVIRONMENTS,
  MAX_INT,
  MODES,
  OUTCOMES,
  PATTERNS,
  ProgressError,
  accountExportOf,
  accountKey,
  sellerKey,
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

const TXN = { readConcern: { level: "snapshot" }, writeConcern: { w: "majority" }, readPreference: "primary" };
const DURABLE = { writeConcern: { w: "majority" } };
const DUPLICATE_KEY = 11000;
const NAMESPACE_EXISTS = 48;
const DOCUMENT_INVALID = 121;
// $$NOW is the clock of the server that runs the statement; never a value a worker passed in.
const LIVE = { $expr: { $gt: ["$expiresAt", "$$NOW"] } };
const holder = (fence) => ({ _id: fence.key, epoch: fence.epoch, generation: fence.generation, owner: fence.owner });
const toFence = ({ resource, owner, generation, epoch, expiresAt }) => ({ resource, owner, generation, epoch, expiresAt: expiresAt.getTime() });
const bare = { projection: { _id: 0, k: 0 } };

const str = (pattern) => ({ bsonType: "string", pattern: pattern.source });
const pin = (values) => ({ enum: values });
const orNull = (schema) => ({ anyOf: [{ bsonType: "null" }, schema] });
const obj = (properties, optional = {}) => ({
  bsonType: "object", additionalProperties: false, required: Object.keys(properties), properties: { ...properties, ...optional },
});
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
  }, { transferred: pin([true]) }),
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
  // Leases stay out of the snapshot on purpose: a restore starts every lease again under a new epoch.
  progress_leases: obj({
    _id: key,
    resource: obj({ marketplace: id, environment: pin(ENVIRONMENTS), sellerId: id, kind: id, resourceId: id }),
    epoch: generation,
    generation: { ...int, minimum: 1 },
    owner: orNull(id),
    expiresAt: orNull({ bsonType: "date" }),
    writes: { bsonType: "long", minimum: 0 },
  }),
  // Database-local admission records are never copied into a restored destination.
  progress_transfers: {
    oneOf: [
      obj({ _id: key, nonce: generation, binding: pin([null]), peer: pin([null]) }),
      obj({ _id: key, nonce: generation, binding: digest, peer: key }),
    ],
  },
  progress_lease_intents: obj({ _id: rowId, k: key, operationId: id, r: key, generation: int }),
};

const fail = (code, message) => {
  throw new ProgressError(code, message);
};

// Both sides have a unique index on (k, operationId). Never join by operationId alone.
const joinOperation = (from, filter = {}) => ({
  $lookup: {
    from,
    let: { k: "$k", op: "$operationId" },
    pipeline: [
      { $match: { ...filter, $expr: { $and: [{ $eq: ["$k", "$$k"] }, { $eq: ["$operationId", "$$op"] }] } } },
      { $project: { _id: 1 } },
    ],
    as: "matching",
  },
});
const inheritedBy = (fence) => ({ r: { $in: fence.blockers }, generation: { $lt: fence.generation } });

export async function openMongoProgressStore({ client, dbName, requireLease = false }) {
  if (typeof requireLease !== "boolean") fail("INVALID", "requireLease is malformed");
  const unfenced = () => requireLease && fail("LEASE_REQUIRED", "this store accepts writes only under a lease");
  const db = client.db(dbName);
  for (const [name, schema] of Object.entries(MONGO_SCHEMAS)) {
    const rules = { validator: { $jsonSchema: schema }, validationLevel: "strict", validationAction: "error" };
    await db.createCollection(name, rules).catch((error) => {
      if (error.code !== NAMESPACE_EXISTS) throw error;
      return db.command({ collMod: name, ...rules });
    });
  }
  const [meta, heads, receipts, mappings, leases, transfers, intents] = Object.keys(MONGO_SCHEMAS).map((name) => db.collection(name));
  await receipts.createIndex({ k: 1, operationId: 1 }, { unique: true });
  await receipts.createIndex({ k: 1, status: 1, operationId: 1 });
  await mappings.createIndex({ k: 1, localId: 1 }, { unique: true });
  await mappings.createIndex({ k: 1, remoteId: 1 }, { unique: true });
  await intents.createIndex({ k: 1, operationId: 1 }, { unique: true });
  await intents.createIndex({ r: 1, generation: 1 });
  await transfers.createIndex({ peer: 1 }, { unique: true, partialFilterExpression: { peer: { $type: "string" } } });

  class FirstAdmissionRace extends Error {}
  async function tx(work) {
    for (let attempt = 0; ; attempt++) {
      try {
        return await client.withSession(session => session.withTransaction(() => work(session), TXN));
      } catch (error) {
        if (!(error instanceof FirstAdmissionRace) || attempt === 2) throw error;
      }
    }
  }

  // A read alone cannot conflict with a concurrent cutover under snapshot isolation.
  // New streams and leases touch this record. Existing writers already touch their heads and leases.
  async function admit(session, key, binding = null, peer = null) {
    let previous;
    try {
      previous = await transfers.findOneAndUpdate(
        { _id: key },
        { $set: { nonce: newRestoreId(), binding, peer } },
        { session, upsert: true, returnDocument: "before" },
      );
    } catch (error) {
      if (error.code === DUPLICATE_KEY && error.keyPattern?.peer)
        fail("TRANSFER_CONFLICT", "account or seller already transferred");
      if (error.code === DUPLICATE_KEY) throw new FirstAdmissionRace();
      throw error;
    }
    if (!binding && await transfers.findOne({ peer: { $eq: key, $type: "string" } }, { session }))
      fail("TRANSFER_CONFLICT", "incomplete transfer record");
    if (previous && previous.binding !== null && (previous.binding !== binding || previous.peer !== peer))
      fail("TRANSFER_CONFLICT", "source reserved for another transfer");
    return previous?.binding != null;
  }

  async function sealTransfer(session, selection, snapshotDigest) {
    const { request } = selection;
    const seller = sellerKey(request), account = accountKey(request);
    const binding = createHash("sha256")
      .update(JSON.stringify([seller, account, request.restoreId, request.destination, snapshotDigest]))
      .digest("hex");
    const replay = await admit(session, seller, binding, account);
    if (await admit(session, account, binding, seller) !== replay)
      fail("TRANSFER_CONFLICT", "incomplete transfer record");
    const partitions = await readHeads(session, selection);
    for (const head of partitions.values())
      if (Boolean(head.transferred) !== replay) fail("TRANSFER_CONFLICT", "inconsistent transfer state");
    if (replay) return;
    // Force a write conflict with a writer that started before the export, including a lease
    // holder whose transaction outlives its lease. Do this once, off the per-operation path.
    await heads.updateMany({ _id: { $in: [...partitions.keys()] } }, { $set: { transferred: true } }, { session });
    await leases.updateMany(
      { _id: selection.seller, owner: { $ne: null } },
      { $set: { owner: null, expiresAt: null } },
      { session },
    );
  }

  async function requireAttribution(session, filter = {}) {
    const missing = await receipts.aggregate([
      { $match: { status: "PENDING", ...filter } },
      joinOperation(intents.collectionName),
      { $match: { "matching.0": { $exists: false } } },
      { $limit: 1 },
    ], { session }).toArray();
    if (missing.length) fail("INTENT_CONFLICT", "reconcile pending operations without a resource offline before starting a managed worker");
  }

  if (requireLease) {
    await receipts.createIndex({ status: 1, k: 1, operationId: 1 }, { partialFilterExpression: { status: "PENDING" } });
    await tx(requireAttribution);
  }

  // A refused fence is told apart only after the fact: gone to another generation, or merely expired.
  const refuse = async (fence, session) => checkLease(await leases.findOne({ _id: fence.key }, { session }), fence, false);

  // The lease document is written, not just read: a takeover and a guarded write then conflict and one of them retries.
  async function hold(session, fence) {
    const { matchedCount } = await leases.updateOne({ ...holder(fence), ...LIVE }, { $inc: { writes: 1 } }, { session });
    if (!matchedCount) await refuse(fence, session);
  }

  const inheritedRows = (fence) => [
    { $match: inheritedBy(fence) },
    joinOperation(receipts.collectionName, { status: "PENDING" }),
  ];

  async function loadHead(session, { scope, key }, create) {
    const current = await heads.findOne({ _id: key }, { session });
    const stored = await meta.findOne({ _id: "store" }, { session });
    if (current) {
      if (create && current.transferred) fail("TRANSFER_CONFLICT", "account has been transferred");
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
      await admit(session, accountKey(scope));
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

  function partition(input, fence) {
    const target = scopeOf(input);
    const k = target.key;
    const guard = fence === undefined ? null : guardOf(target.scope, fence);

    const change = (work) => {
      if (!guard) unfenced();
      return write(target, async (session, current) => {
        const keys = [accountKey(target.scope)];
        if (guard) keys.push(sellerKey(guard.resource));
        // Name the partial index predicate explicitly so a write never scans unrelated accounts.
        if (await transfers.findOne({
          $or: [{ _id: { $in: keys }, binding: { $ne: null } }, { peer: { $in: keys, $type: "string" } }],
        }, { session, projection: { _id: 1 } })) fail("TRANSFER_CONFLICT", "source has been transferred");
        if (guard) await hold(session, guard);
        return work(session, current);
      });
    };

    // Invariant: what an earlier holder left unresolved on the resource is settled before anything new is dispatched or passed.
    async function inherited(session) {
      if (!guard) return;
      let stale = false;
      for await (const entry of intents.aggregate(inheritedRows(guard), { session })) {
        if (entry.matching.length) fail("INTENT_CONFLICT", "an earlier holder left an unresolved operation on this resource");
        stale = true;
      }
      // Only stale rows remained, settled by a pre-ledger writer. Clean them in the same snapshot.
      if (stale) await intents.deleteMany(inheritedBy(guard), { session });
    }

    const read = work => tx(async session => {
      await loadHead(session, target, false);
      return work(session);
    });

    async function transition(plan, input) {
      return change(async (session, current) => {
        const next = plan(current, input);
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
        return change(async (session, current) => {
          const existing = await receipts.findOne({ k, operationId: intent.operationId }, { ...bare, session });
          const plan = planBegin(current, existing, intent);
          if (guard && existing?.status === "PENDING" &&
              !await intents.findOne({ k, operationId: intent.operationId, r: guard.key }, { session }))
            fail("INTENT_CONFLICT", "a pending operation belongs to a different resource");
          await inherited(session);
          if (plan.created) {
            await swap(session, current, plan.head);
            await receipts.insertOne({ k, ...plan.receipt }, { session });
            if (guard) await intents.insertOne({ k, operationId: intent.operationId, r: guard.key, generation: guard.generation }, { session });
          }
          return { created: plan.created, revision: plan.head.revision, receipt: plan.receipt };
        });
      },
      async commit(input) {
        const commit = commitOf(input);
        try {
          return await change(async (session, current) => {
            const next = planCommit(current, commit);
            await swap(session, current, next);
            for (const { operationId, status, result } of commit.outcomes) {
              const { matchedCount } = await receipts.updateOne(
                { k, operationId, status: "PENDING" },
                { $set: { status, result, outcomeRevision: next.revision } },
                { session },
              );
              if (!matchedCount) fail("NOT_PENDING", "an outcome names an operation that is not pending");
            }
            if (commit.outcomes.length) {
              const filter = { k, operationId: { $in: commit.outcomes.map((row) => row.operationId) } };
              if (guard) filter.r = { $in: guard.blockers };
              const { deletedCount } = await intents.deleteMany(filter, { session });
              if (guard && deletedCount !== commit.outcomes.length)
                fail("INTENT_CONFLICT", "an outcome belongs to a different resource");
            }
            if (progressMoved(current, next)) await inherited(session);
            // The unique remote index rejects in-place swaps. Abort the whole commit on collision.
            for (const { localId, remoteId } of commit.mappings)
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

  // Lease ownership spans installations. Test only for existence, never
  // include a different installation's pending operations in the export.
  async function checkSeller(session, { seller, expected, request }) {
    const options = { session, projection: { _id: 1 } };
    if (await leases.findOne({ _id: seller, ...LIVE }, options))
      fail("LEASE_HELD", "stop seller workers before transfer");
    const keys = [...expected.keys()];
    await requireAttribution(session, { k: { $in: keys } });
    const shared = [seller, unattributedKey(request.environment)];
    const unresolved = await intents.aggregate([
      { $match: { $or: [
        { r: { $in: shared }, k: { $nin: keys } },
        { k: { $in: keys }, r: { $nin: shared } },
      ] } },
      joinOperation(receipts.collectionName, { status: { $in: OUTCOMES } }),
      { $match: { "matching.0": { $exists: false } } },
      { $project: { _id: 1 } },
      { $limit: 1 },
    ], { session }).toArray();
    if (unresolved.length)
      fail("INTENT_CONFLICT", "reconcile unresolved effects before transfer");
  }

  async function readHeads(session, selection) {
    const partitions = new Map();
    const stored = await meta.findOne({ _id: "store" }, { session });
    const filter = selection ? { _id: selection.prefix } : {};
    const rows = await heads.find(filter, { session }).toArray();
    const incomplete = () => fail("SCOPE_CONFLICT", "account stream roster changed");
    if (selection && rows.length !== selection.expected.size) incomplete();
    for (const head of rows) {
      if (!stored || head.restoreId !== stored.restoreId) fail("SNAPSHOT_INVALID", "restore generation mismatch");
      if (scopeOf(head.scope).key !== head._id) fail("SNAPSHOT_INVALID", "the stored scope differs from its partition key");
      if (selection) {
        if (!selection.expected.has(head._id)) incomplete();
        if (head.restoreId !== selection.request.restoreId) fail("RESTORE_CONFLICT", "restore generation changed");
        if (head.revision !== selection.expected.get(head._id)) fail("REVISION_CONFLICT", "stream revision changed");
        if (head.mode !== "BLOCKED" || head.blockReason !== "TRANSFER") fail("MODE_CONFLICT", "stop all streams for transfer");
      }
      partitions.set(head._id, { ...head, receipts: [], mappings: [] });
    }
    if (selection) await checkSeller(session, selection);
    return partitions;
  }

  function snapshot(selection) {
    return tx(async session => {
      const partitions = await readHeads(session, selection);
      const filter = selection ? { k: selection.prefix } : {};
      for (const [collection, field] of [[receipts, "receipts"], [mappings, "mappings"]]) {
        for (const row of await collection.find(filter, { session }).toArray()) {
          const owner = partitions.get(row.k);
          if (!owner) fail("SNAPSHOT_INVALID", "a stored row has no partition");
          owner[field].push(row);
        }
      }
      const result = sealSnapshot([...partitions.values()]);
      openSnapshot(result, newRestoreId());
      return result;
    });
  }

  return {
    requireLease,
    scope: partition,
    async claim(input) {
      const { resource, key, owner, ttlMs } = claimOf(input);
      // The document outlives release and expiry, so the generation only ever counts up.
      const take = (session, filter, upsert) => leases.findOneAndUpdate(
        filter,
        [{ $set: {
          resource: { $literal: resource },
          epoch: { $ifNull: ["$epoch", newRestoreId()] },
          generation: { $add: ["$generation", 1] },
          owner: { $literal: owner },
          expiresAt: { $add: ["$$NOW", ttlMs] },
          writes: { $ifNull: ["$writes", { $toLong: 0 }] },
        } }],
        { upsert, returnDocument: "after", session },
      );
      try {
        return await tx(async session => {
          await admit(session, sellerKey(resource));
          const expired = await take(session, { _id: key, $expr: { $not: [LIVE.$expr] } }, false);
          return toFence(expired ?? await take(session, { _id: key, generation: 0 }, true));
        });
      } catch (error) {
        if (error.code === DUPLICATE_KEY) fail("LEASE_HELD", "the resource is leased until it is released or expires");
        if (error.code === DOCUMENT_INVALID) fail("LEASE_LIMIT", "lease generations exhausted");
        throw error;
      }
    },
    async renew(input, ttlMs) {
      const fence = fenceOf(input);
      const ttl = ttlOf(ttlMs);
      return tx(async session => {
        await admit(session, sellerKey(fence.resource));
        const lease = await leases.findOneAndUpdate({ ...holder(fence), ...LIVE }, [{ $set: { expiresAt: { $add: ["$$NOW", ttl] } } }], { returnDocument: "after", session });
        return lease ? toFence(lease) : refuse(fence, session);
      });
    },
    async release(input) {
      const fence = fenceOf(input);
      const { matchedCount } = await leases.updateOne(holder(fence), { $set: { owner: null, expiresAt: null } }, DURABLE);
      if (!matchedCount) await refuse(fence);
    },
    async unresolved(input) {
      const fence = fenceOf(input);
      return tx(async (session) => {
        if (!(await leases.findOne({ ...holder(fence), ...LIVE }, { session }))) await refuse(fence, session);
        const rows = await intents.aggregate([
          ...inheritedRows(fence),
          { $match: { "matching.0": { $exists: true } } },
          { $sort: { k: 1, operationId: 1 } },
        ], { session }).toArray();
        return rows.map(({ k, operationId, r, generation }) => ({
          scope: scopeOfKey(k), operationId, generation: r === fence.key ? generation : null,
        }));
      });
    },
    async snapshot() {
      if (arguments.length) fail("INVALID", "use exportAccount for a scoped transfer");
      return snapshot();
    },
    async exportAccount(input, authorize) {
      if (!requireLease) fail("LEASE_REQUIRED", "reopen with required leases before transfer");
      const { request, expected, prefix, sellerPrefix } = accountExportOf(input);
      const anchored = prefix => new RegExp("^" + prefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
      const selection = { request, expected, prefix: anchored(prefix), seller: anchored(sellerPrefix) };
      const check = async phase => {
        try {
          if (typeof authorize === "function" && await authorize(phase, structuredClone(request)) === true) return;
        } catch {
          // A policy service error may contain credentials.
        }
        fail("UNAUTHORIZED", "account export not authorized");
      };
      // Never run policy callbacks inside a retryable database transaction.
      await check("INSPECT");
      const result = await snapshot(selection);
      await check("RELEASE");
      // A blocked writer can still settle an outstanding intent.
      await tx(session => sealTransfer(session, selection, result.digest));
      return result;
    },
    async restore(snapshot) {
      unfenced();
      const restoreId = newRestoreId();
      const rows = openSnapshot(snapshot, restoreId);
      const snapshotDigest = snapshot.digest;
      const notEmpty = () => fail("NOT_EMPTY", "restore needs an empty store");
      const tagged = (field) => rows.flatMap((row) => row[field].map((entry) => ({ k: row.key, ...entry })));
      try {
        await tx(async (session) => {
          for (const collection of [meta, heads, receipts, mappings])
            if (await collection.countDocuments({}, { session, limit: 1 })) notEmpty();
          if (await intents.countDocuments({}, { session, limit: 1 })) notEmpty();
          await meta.insertOne({ _id: "store", version: 1, origin: "RESTORED", snapshotDigest, restoreId }, { session });
          // No lease survives a restore: the next claim starts a new epoch, so no earlier fence can match it.
          await leases.deleteMany({}, { session });
          const fill = (collection, docs) => docs.length && collection.insertMany(docs, { session });
          await fill(heads, rows.map((row) => ({ _id: row.key, ...row.head })));
          await fill(receipts, tagged("receipts"));
          await fill(mappings, tagged("mappings"));
          await fill(intents, rows.flatMap((row) => row.receipts.filter((entry) => entry.status === "PENDING").map((entry) => (
            { k: row.key, operationId: entry.operationId, r: unattributedKey(row.head.scope.environment), generation: 0 }
          ))));
        });
      } catch (error) {
        if (error.code === DUPLICATE_KEY) notEmpty();
        throw error;
      }
      return { partitions: rows.length, mode: "BLOCKED" };
    },
  };
}
