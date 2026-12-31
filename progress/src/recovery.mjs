import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { claimOf, commitOf, intentOf, PATTERNS, ProgressError, scopeOf, validId } from "./contract.mjs";

function fail(code) {
  throw new ProgressError(code, code);
}

function prepare(effect, owner, ttlMs) {
  if (!effect || typeof effect !== "object") fail("INVALID");
  const { scope } = scopeOf(effect.scope);
  const { resource } = claimOf({ resource: effect.resource, owner, ttlMs });
  if (scope.environment !== resource.environment) fail("INVALID");
  const { operationId, kind, fingerprint } = intentOf({
    operationId: effect.operationId, kind: effect.kind, fingerprint: effect.fingerprint,
  });
  const cursor = effect.cursor;
  if (cursor !== undefined) commitOf({ expectedRevision: 0, cursor });
  const request = Object.freeze({ scope: Object.freeze(scope), resource: Object.freeze(resource), operationId, kind, fingerprint });
  // Bind the durable receipt to the exact target and checkpoint even after the lease ledger is cleared.
  const digest = createHash("sha256").update(JSON.stringify(["effect-v1", request, cursor])).digest("hex");
  return { request, intent: { operationId, kind, fingerprint: digest }, cursor };
}

async function observe(call, request, source) {
  try {
    const reply = structuredClone(await call(request));
    const { status, receiptId, ...identity } = reply;
    if (!isDeepStrictEqual(identity, request) || !["SUCCEEDED", "REJECTED"].includes(status)) return null;
    return {
      operationId: request.operationId,
      status: status === "SUCCEEDED" ? "SUCCEEDED" : "FAILED",
      result: { remoteId: validId("receiptId", receiptId), code: source },
    };
  } catch {
    // Includes lost replies, malformed responses and a receiver that has not indexed the write yet.
    return null;
  }
}

async function retireUnsent(part, restoreId, operationId) {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const { revision } = await part.read();
      await part.commit({
        restoreId, expectedRevision: revision,
        outcomes: [{ operationId, status: "FAILED", result: { code: "NOT_DISPATCHED" } }],
      });
      return;
    } catch (error) {
      // Do not turn a failed cleanup into permission to retry a write.
      if (error?.code !== "REVISION_CONFLICT") return;
    }
  }
}

// One claim per attempt. Omitting dispatch makes this a readback-only recovery.
export const runEffect = ({ store, owner, ttlMs, effect, approvalFingerprint, authorize, dispatch, readback }) =>
  run({ store, owner, ttlMs, effect, approvalFingerprint, authorize, dispatch, readback });

// The operator gate is not an option of runEffect, so a worker cannot ask for it.
async function run({ store, owner, ttlMs, effect, approvalFingerprint, authorize, dispatch, readback }, operator, prepared) {
  if (store.requireLease !== true) fail("LEASE_REQUIRED");
  if (typeof approvalFingerprint !== "string" || !PATTERNS.digest.test(approvalFingerprint)) fail("INVALID");
  const { request, intent, cursor } = prepared ?? prepare(effect, owner, ttlMs);
  const { scope, resource, operationId } = request;

  async function check(phase) {
    try {
      const current = await authorize(phase, request);
      if (current.allowed === true && current.approvalFingerprint === approvalFingerprint &&
          isDeepStrictEqual(current.scope, scope) && isDeepStrictEqual(current.resource, resource) &&
          (!operator || await operator(phase, request) === true)) return;
    } catch {
      // Authentication errors can carry credentials.
    }
    fail("UNAUTHORIZED");
  }

  await check("INSPECT");
  const fence = await store.claim({ resource, owner, ttlMs });
  try {
    const part = store.scope(scope, fence);
    const head = await part.read();
    const { restoreId } = head;
    const existing = await part.receipt(operationId);
    if (existing && (existing.fingerprint !== intent.fingerprint || existing.kind !== intent.kind))
      fail("FINGERPRINT_CONFLICT");
    if (existing && existing.status !== "PENDING") return existing;

    let revision = head.revision;
    const phase = existing ? "READBACK" : "DISPATCH";
    if (existing) {
      const inherited = await store.unresolved(fence);
      if (!inherited.some(row => row.generation !== null && row.operationId === operationId && isDeepStrictEqual(row.scope, scope)))
        fail("INTENT_CONFLICT");
      if (typeof readback !== "function") return { status: "UNKNOWN" };
    } else {
      if (typeof dispatch !== "function") fail("NOT_PENDING");
      // Each cursor is a checkpoint for the whole partition, including other resources.
      if (cursor !== undefined && head.pending) fail("INTENT_CONFLICT");
      await check("DISPATCH");
      const begun = await part.begin({ ...intent, restoreId, expectedRevision: revision });
      if (!begun.created) fail("INTENT_CONFLICT");
      revision = begun.revision;
    }

    try {
      const started = Date.now();
      const monotonic = performance.now();
      await store.renew(fence, ttlMs);
      // Recheck authority after renewal, then check for blocks during authorization.
      await check(phase);
      const latest = await part.read();
      if (!existing && latest.mode !== "ACTIVE") fail("BLOCKED");
      if (latest.revision !== revision) fail("REVISION_CONFLICT");
      const now = Date.now();
      if (now < started || now - started >= ttlMs || performance.now() - monotonic >= ttlMs)
        fail("LEASE_EXPIRED");
    } catch (error) {
      // Only this invocation knows its fresh intent has never crossed dispatch.
      // No cursor or remote receipt. If the lease has passed, leave it pending.
      if (!existing) await retireUnsent(part, restoreId, operationId);
      throw error;
    }
    const outcome = await observe(existing ? readback : dispatch, request, operator ? "OPERATOR" : phase);
    if (!outcome) return { status: "UNKNOWN" };
    await check("SETTLE");
    if (cursor !== undefined && head.mode === "BLOCKED" && outcome.status === "SUCCEEDED")
      outcome.result.code += "_DEFERRED";
    await part.commit({
      restoreId, expectedRevision: revision, outcomes: [outcome],
      cursor: outcome.status === "SUCCEEDED" && head.mode === "ACTIVE" ? cursor : undefined,
    });
    return await part.receipt(operationId);
  } finally {
    await store.release(fence);
  }
}

const RESOLVE = "effect.resolve";
const auditOf = (request, cursor, { status, receiptId, actor, evidenceDigest }) =>
  createHash("sha256").update(JSON.stringify(["resolution-v1", request, cursor ?? null, status, receiptId, actor, evidenceDigest])).digest("hex");

// What a resolved receipt stores in result.remoteId. An auditor recomputes it from the external audit entry.
export function resolutionDigest({ effect, status, receiptId, actor, evidenceDigest }) {
  const { request, cursor } = prepare(effect, validId("actor", actor), 1);
  if (!["SUCCEEDED", "REJECTED"].includes(status) || typeof evidenceDigest !== "string" || !PATTERNS.digest.test(evidenceDigest))
    fail("INVALID");
  return auditOf(request, cursor, { status, receiptId: validId("receiptId", receiptId), actor, evidenceDigest });
}

// Settles a PENDING intent from an external audit entry. It reads, it never sends.
export async function resolveEffect({ store, owner, ttlMs, effect, approvalFingerprint, authorize, actor, evidenceDigest, authorizeOperator, evidence }) {
  validId("actor", actor);
  const prepared = prepare(effect, owner, ttlMs);
  const { request, intent, cursor } = prepared;
  // A zero digest or one of the request's own fingerprints points at no evidence.
  if (typeof evidenceDigest !== "string" || !PATTERNS.digest.test(evidenceDigest) || /^0+$/.test(evidenceDigest) ||
      [request.fingerprint, intent.fingerprint, approvalFingerprint].includes(evidenceDigest) || typeof evidence !== "function")
    fail("INVALID");

  // Checked after the integration's own authority at every phase. It adds a condition and replaces none.
  async function operator(phase, target) {
    const { allowed, operation, actor: grantee, evidenceDigest: approved, ...granted } = await authorizeOperator(phase, target);
    return allowed === true && operation === RESOLVE && grantee === actor && approved === evidenceDigest &&
      isDeepStrictEqual(granted, target);
  }

  async function readback(target) {
    const { actor: recorder, evidenceDigest: recorded, ...reply } = structuredClone(await evidence(target));
    if (recorder !== actor || recorded !== evidenceDigest) return null;
    const receiptId = validId("receiptId", reply.receiptId);
    return { ...reply, receiptId: auditOf(target, cursor, { status: reply.status, receiptId, actor, evidenceDigest }) };
  }

  return run({ store, owner, ttlMs, approvalFingerprint, authorize, readback }, operator, prepared);
}
