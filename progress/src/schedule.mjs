import { randomUUID } from "node:crypto";
import { PATTERNS, ProgressError } from "./contract.mjs";

const ORDER_INTERVAL = 15_000;
const FULL_INTERVAL = 3_600_000;
const CLAIM_MS = 90_000;
const fail = code => { throw new ProgressError(code, code); };
function binding(value) {
  if (typeof value !== "string" || !PATTERNS.digest.test(value)) fail("INVALID_BINDING");
  return value;
}

// A wake requests a bounded read of the durable source. It is never the sale
// itself. The progress store still owns the cursor, external effects and leases.
export async function openSchedule({ db, now = Date.now, random = Math.random }) {
  const rows = db.collection("connector_schedule_v1", { writeConcern: { w: "majority" } });
  await rows.createIndex({ lastTurn: 1, _id: 1, dueAt: 1, retryAt: 1, leaseUntil: 1 });

  async function register(fingerprint) {
    const _id = binding(fingerprint);
    await rows.updateOne({ _id }, { $setOnInsert: {
      dueAt: now(), fullAt: 0, lastTurn: 0, leaseUntil: 0, retryAt: 0,
      failures: 0, revision: 0, seen: [], token: null,
    } }, { upsert: true });
  }

  // Only for permanently superseded approvals, never a temporary pause.
  async function retire(fingerprint) {
    await rows.updateOne({ _id: binding(fingerprint) },
      { $set: { retired: true, token: null, seen: [] } }, { upsert: true });
  }

  async function wake(_id, key) {
    const result = await rows.updateOne({ _id, retired: { $ne: true }, seen: { $ne: key } }, {
      $min: { dueAt: now() },
      $inc: { revision: 1 },
      $push: { seen: { $each: [key], $slice: -128 } },
    });
    return result.modifiedCount === 1;
  }

  async function webhook(fingerprint, raw, verify) {
    binding(fingerprint);
    // verify belongs to the host. It checks the signature, freshness, recipient
    // and current assignment before returning a bound event identity.
    let verified;
    try { verified = await verify(raw); } catch { return false; }
    if (verified?.fingerprint !== fingerprint || typeof verified.id !== "string" ||
        !PATTERNS.id.test(verified.id)) return false;
    return wake(fingerprint, "hook:" + verified.id);
  }

  async function manual(worker) {
    const view = await worker.poll();
    if (view.command?.action === "PAUSE") {
      // Control traffic is independent of provider cooldown. Re-poll in
      // runOnce so a concurrent change cannot cause a provider call.
      await worker.runOnce(null, { controlOnly: true });
      return false;
    }
    if (view.desired !== "RUNNING" || view.unknown || view.command?.action !== "SYNC_NOW") return false;
    return wake(binding(view.fingerprint), "sync:" + view.command.requestId);
  }

  async function finish(row, fields) {
    const time = now();
    const res = await rows.updateOne(
      { _id: row._id, token: row.token, leaseUntil: { $gt: time } },
      [{ $set: {
        ...fields, token: null, leaseUntil: 0,
        // A wake after the claim must survive, even when the previous due
        // time was already in the past. It must not bypass Retry-After.
        dueAt: { $cond: [{ $eq: ["$revision", row.revision] }, fields.dueAt, time] },
      } }],
    );
    if (!res.matchedCount) fail("LEASE_LOST");
  }

  function delay(attempt) {
    const cap = Math.min(300_000, 2_000 * 2 ** Math.min(8, attempt));
    return Math.ceil(cap * (0.5 + random() / 2));
  }

  async function step({ workerFor, check, work }) {
    const at = now();
    const row = await rows.findOneAndUpdate(
      { retired: { $ne: true }, dueAt: { $lte: at }, retryAt: { $lte: at }, leaseUntil: { $lte: at } },
      [{ $set: { token: randomUUID(), leaseUntil: at + CLAIM_MS,
        lastTurn: { $max: [at, { $add: ["$lastTurn", 1] }] },
      } }],
      { returnDocument: "after", sort: { lastTurn: 1, _id: 1 } },
    );
    if (!row) return null;
    const fingerprint = row._id;
    let full = at >= row.fullAt;
    let unknownBacklog = false;
    let backlog = false;
    let failed = false;
    let retryAt = 0;
    let expired = false;
    const probing = !!work && row.failures >= 3;
    let failedStream = null;
    let reconcile = !!work && !probing && row.turns >= 7;
    let halt = false;
    let resumeAfter = null;
    let checked = 0;
    let view;
    try {
      const worker = await workerFor(fingerprint);
      if (worker.state().view?.fingerprint !== fingerprint) fail("BINDING_MISMATCH");
      view = await worker.runOnce(async stream => {
        if (now() >= row.leaseUntil) fail("LEASE_LOST");
        full ||= !row.completedStreams?.includes(stream);
        const input = { fingerprint, stream, full, limit: 50 };
        const live = () => {
          const state = worker.state();
          if (state.stopped || state.uncertain || state.view?.fingerprint !== fingerprint ||
              now() >= row.leaseUntil) fail("LEASE_LOST");
        };
        reconcile ||= !!work && worker.state().view.command?.action === "SYNC_NOW";
        const sample = work && !reconcile ? await work(row, input, live) : await check(input);
        const { result, changed, backlog: remaining, retryAfterMs = 0, cursorExpired = false } = sample;
        if (!Number.isSafeInteger(retryAfterMs) || retryAfterMs < 0 ||
            !Number.isSafeInteger(now() + retryAfterMs)) fail("INVALID_RETRY");
        checked++;
        if (retryAfterMs) {
          halt = true;
          if (result === "SUCCESS") resumeAfter = stream;
          retryAt = Math.max(retryAt, now() + retryAfterMs);
        }
        expired ||= cursorExpired === true;
        failed ||= result !== "SUCCESS" && cursorExpired !== true;
        if (result === "UNAVAILABLE" || result === "RATE_LIMITED") failedStream = stream;
        backlog ||= remaining > 0;
        unknownBacklog ||= remaining === null;
        // A runtime ack can succeed just before the process dies. Make
        // provider deadlines and cursor invalidation durable first.
        if (retryAfterMs || cursorExpired || result === "RATE_LIMITED") {
          if (result === "RATE_LIMITED") retryAt = Math.max(retryAt, now() + delay(row.failures));
          const stored = await rows.updateOne(
            { _id: fingerprint, token: row.token, leaseUntil: { $gt: now() } },
            { $max: { retryAt }, ...(cursorExpired ? { $set: { fullAt: 0 } } : {}) },
          );
          if (!stored.matchedCount) fail("LEASE_LOST");
        }
        return { result, changed, backlog: remaining };
      }, { resumeAfter: row.resumeAfter, halt: () => halt, stopOnRateLimit: true, priority: !!work, probe: probing ? row.failedStream : null });
    } catch (error) {
      await finish(row, { dueAt: now(), retryAt: Math.max(retryAt, now() + delay(row.failures)), failures: row.failures + 1 });
      throw error;
    }
    const time = now();
    const complete = !view.unknown && view.desired === "RUNNING" && checked > 0 && checked === view.enabled.length;
    const retry = failed || (full && expired) || view.unknown;
    if (retry) retryAt = Math.max(retryAt, time + delay(row.failures));
    if (failedStream && work && row.failures >= 2) retryAt = Math.max(retryAt, time + 60_000);
    const caughtUp = complete && !failed && !expired && !backlog && !unknownBacklog;
    await finish(row, {
      dueAt: time + ((complete && (backlog || expired)) || (work && failedStream) ||
        ((halt || reconcile || probing) && checked > 0) ? 0 : ORDER_INTERVAL),
      turns: reconcile ? 0 : (row.turns ?? 0) + 1,
      failedStream, resumeAfter,
      fullAt: expired ? 0 : full && caughtUp ? time + FULL_INTERVAL : row.fullAt,
      ...(caughtUp ? { completedStreams: view.enabled } : {}),
      retryAt, failures: retry ? row.failures + 1 : 0,
    });
    return { fingerprint, checked, full, retryAt };
  }

  return { register, retire, webhook, manual, step, status: fingerprint =>
    rows.findOne({ _id: binding(fingerprint) }, { projection: { token: 0, seen: 0 } }) };
}
