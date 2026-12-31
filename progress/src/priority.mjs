import { PATTERNS, ProgressError } from "./contract.mjs";
import { openSchedule } from "./schedule.mjs";

const EVENTS = ["ORDERS", "PAYMENTS", "REFUNDS"];
const SNAPSHOTS = ["LISTINGS", "INVENTORY"];
const STREAMS = [...EVENTS, ...SNAPSHOTS];
const txOptions = { readConcern: { level: "snapshot" }, writeConcern: { w: "majority" } };
const fail = code => { throw new ProgressError(code, code); };
const id = value => typeof value === "string" && PATTERNS.id.test(value);
function scope(fingerprint, stream, key) {
  if (typeof fingerprint !== "string" || !PATTERNS.digest.test(fingerprint) ||
      !STREAMS.includes(stream) || !id(key)) fail("INVALID_REFERENCE");
  return { fingerprint, stream, key };
}

// Persist references only. The authorized adapter resolves immutable payloads.
function reference(raw) {
  const { stream, id: key, listing, revision, zero } = raw ?? {};
  const snapshot = SNAPSHOTS.includes(stream);
  if (!id(key) || !STREAMS.includes(stream) ||
      Object.keys(raw).length !== (snapshot ? 5 : 2)) fail("INVALID_REFERENCE");
  if (!snapshot) return { stream, id: key };
  if (!id(listing) || !Number.isSafeInteger(revision) || revision < 1 ||
      typeof zero !== "boolean" || (zero && stream !== "INVENTORY")) fail("INVALID_SNAPSHOT");
  return { stream, id: key, listing, revision, zero };
}

export async function openPriorityQueue({ client, dbName, now = Date.now, random = Math.random, verifyResolution }) {
  const db = client.db(dbName);
  const schedule = await openSchedule({ db, now, random });
  const gates = db.collection("connector_schedule_v1");
  const jobs = db.collection("connector_work_v1");
  await jobs.createIndex({ fingerprint: 1, stream: 1, key: 1 }, { unique: true });
  await jobs.createIndex({ fingerprint: 1, stream: 1, state: 1, rank: 1, sequence: 1 });
  await jobs.createIndex({ fingerprint: 1, stream: 1, "item.listing": 1, "item.revision": -1 });
  const tx = work => client.withSession(session =>
    session.withTransaction(() => work(session), txOptions));

  async function enqueue(fingerprint, raw) {
    const item = reference(raw);
    const ref = scope(fingerprint, item.stream, item.id);
    return tx(async session => {
      // Serialize against claim, retirement and other inserts for this seller.
      const gate = await gates.findOneAndUpdate({ _id: fingerprint, retired: { $ne: true } },
        { $inc: { sequence: 1 } }, { returnDocument: "after", session });
      if (!gate) fail("INVALID_BINDING");
      const existing = await jobs.findOne(ref, { session });
      if (existing) {
        if (existing.item.listing !== item.listing || existing.item.revision !== item.revision ||
            existing.item.zero !== item.zero) fail("REFERENCE_CONFLICT");
        return false;
      }
      if (item.listing) {
        const same = { fingerprint, stream: item.stream, "item.listing": item.listing };
        const latest = await jobs.findOne(same, { sort: { "item.revision": -1 }, session });
        if (latest?.item.revision === item.revision) fail("REVISION_CONFLICT");
        if (latest && latest.item.revision > item.revision) return false;
        // Never erase a withdrawal with a later increase or replace a sent command.
        if (["READY", "WAITING"].includes(latest?.state) && (!latest.item.zero || item.zero))
          await jobs.updateOne({ _id: latest._id }, { $set: { state: "SUPERSEDED" } }, { session });
      }
      const rank = item.zero || item.stream === "ORDERS" ? 0 : 1;
      await jobs.insertOne({ ...ref, item, state: "READY", rank, sequence: gate.sequence }, { session });
      await gates.updateOne({ _id: fingerprint }, { $min: { dueAt: now() }, $inc: { revision: 1 } }, { session });
      return true;
    });
  }

  // The host checks a terminal receipt from the recovery journal. No manual
  // retry of a possibly applied write. A rejected operation needs a new id.
  async function resolve(fingerprint, stream, key) {
    const ref = scope(fingerprint, stream, key);
    const job = await jobs.findOne({ ...ref, state: { $in: ["RUNNING", "REVIEW"] } });
    if (!job || !verifyResolution) fail("PROOF_REQUIRED");
    const result = await verifyResolution({ fingerprint, item: { ...job.item } });
    if (result !== "APPLIED" && result !== "REJECTED") fail("PROOF_REQUIRED");
    return tx(async session => {
      const owned = await gates.updateOne({ _id: fingerprint, leaseUntil: { $lte: now() }, retired: { $ne: true } },
        { $min: { dueAt: now() }, $inc: { revision: 1 } }, { session });
      if (!owned.matchedCount) fail("WORK_BUSY");
      const change = await jobs.updateOne({ _id: job._id, state: job.state },
        { $set: { state: result === "APPLIED" ? "DONE" : "REJECTED", hold: false } }, { session });
      if (!change.modifiedCount) fail("WORK_CONFLICT");
      if (job.item.listing) await jobs.updateMany({ fingerprint, stream, "item.listing": job.item.listing, state: "WAITING" },
        { $set: { state: "READY" } }, { session });
    });
  }

  async function dispatch(row, input, check, deliver, live) {
    const { fingerprint, stream } = input;
    const lane = { fingerprint, stream };
    const fence = () => ({ _id: fingerprint, token: row.token, leaseUntil: { $gt: now() } });
    const job = await tx(async session => {
      const owned = await gates.updateOne(fence(), { $inc: { queueChecks: 1 } }, { session });
      if (!owned.matchedCount) fail("LEASE_LOST");
      const pending = await jobs.findOne({ ...lane, state: "READY" },
        { session, sort: { rank: 1, sequence: 1 } });
      if (!pending) return null;
      const listing = pending.item.listing;
      const blocked = listing && await jobs.findOne({ ...lane, "item.listing": listing,
        $or: [{ state: "RUNNING" }, { state: "REVIEW", hold: true }] }, { session });
      const state = blocked ? "WAITING" : "RUNNING";
      await jobs.updateOne({ _id: pending._id }, { $set: { state, claim: row.token } }, { session });
      return { ...pending, state };
    });
    try {
      live();
    } catch (error) {
      // Only this code path can prove the adapter was never called.
      if (job?.state === "RUNNING") await settle("READY", 0, false, true);
      throw error;
    }
    if (!job) return check(input);
    if (job.state === "WAITING") return { result: "INVALID_DATA", changed: false, backlog: 1 };

    async function settle(state, retryAfterMs = 0, hold = false, unsent = false) {
      await tx(async session => {
        const owned = unsent
          ? await gates.updateOne({ _id: fingerprint }, { $inc: { revision: 1 } }, { session })
          : await gates.updateOne(fence(), { $max: { retryAt: now() + retryAfterMs } }, { session });
        if (!owned.matchedCount) fail("LEASE_LOST");
        let next = state;
        if (state === "READY" && job.item.listing && !job.item.zero) {
          const newer = await jobs.findOne({ ...lane, "item.listing": job.item.listing,
            "item.revision": { $gt: job.item.revision } }, { session });
          if (newer) next = "SUPERSEDED";
        }
        const result = await jobs.updateOne({ _id: job._id, state: "RUNNING", claim: row.token },
          { $set: { state: next, hold }, $unset: { claim: "" } }, { session });
        if (!result.modifiedCount) fail("WORK_CONFLICT");
      });
    }

    let result, changed, retryAfterMs;
    try {
      if (now() >= row.leaseUntil) fail("LEASE_LOST");
      ({ result, changed, retryAfterMs = 0 } = await deliver({ fingerprint, item: { ...job.item } }));
      if (!["SUCCESS", "UNAVAILABLE", "RATE_LIMITED", "INVALID_DATA", "AUTH_FAILED", "FAILED"].includes(result) ||
          typeof changed !== "boolean" || (changed && result !== "SUCCESS") ||
          !Number.isSafeInteger(retryAfterMs) || retryAfterMs < 0 ||
          !Number.isSafeInteger(now() + retryAfterMs)) fail("INVALID_RESULT");
    } catch (error) {
      await settle("REVIEW", 0, true);
      throw error;
    }
    const retry = result === "UNAVAILABLE" || result === "RATE_LIMITED";
    await settle(result === "SUCCESS" ? "DONE" : retry ? "READY" : "REVIEW", retryAfterMs, !!job.item.listing || result !== "INVALID_DATA");
    // A delivery never substitutes for the reconciliation page.
    return { result, changed, backlog: 1, retryAfterMs };
  }

  function step({ workerFor, check, deliver }) {
    if (typeof deliver !== "function" || typeof check !== "function") fail("INVALID_HANDLER");
    return schedule.step({ workerFor, check, work: (row, input, live) => dispatch(row, input, check, deliver, live) });
  }

  return { ...schedule, enqueue, step, resolve,
    inspect: (fingerprint, stream, key) => jobs.findOne(scope(fingerprint, stream, key), { projection: { _id: 0, claim: 0 } }) };
}
