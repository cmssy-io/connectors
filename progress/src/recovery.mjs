import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { claimOf, commitOf, intentOf, PATTERNS, ProgressError, scopeOf, validId } from "./contract.mjs";

function fail(code) {
  throw new ProgressError(code, code);
}

function prepare(effect, owner, ttlMs) {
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

async function observe(call, request, phase) {
  try {
    const reply = structuredClone(await call(request));
    const { status, receiptId, ...identity } = reply;
    if (!isDeepStrictEqual(identity, request) || !["SUCCEEDED", "REJECTED"].includes(status)) return null;
    return {
      operationId: request.operationId,
      status: status === "SUCCEEDED" ? "SUCCEEDED" : "FAILED",
      result: { remoteId: validId("receiptId", receiptId), code: phase },
    };
  } catch {
    // Includes lost replies, malformed responses and a receiver that has not indexed the write yet.
    return null;
  }
}

// One claim per attempt. Omitting dispatch makes this a readback-only recovery.
export async function runEffect({ store, owner, ttlMs, effect, approvalFingerprint, authorize, dispatch, readback }) {
  if (store.requireLease !== true) fail("LEASE_REQUIRED");
  if (typeof approvalFingerprint !== "string" || !PATTERNS.digest.test(approvalFingerprint)) fail("INVALID");
  const { request, intent, cursor } = prepare(effect, owner, ttlMs);
  const { scope, resource, operationId } = request;

  async function check(phase) {
    try {
      const current = await authorize(phase, request);
      if (current.allowed === true && current.approvalFingerprint === approvalFingerprint &&
          isDeepStrictEqual(current.scope, scope) && isDeepStrictEqual(current.resource, resource)) return;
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

    // A successful begin can reach the worker after takeover or revocation.
    await check(phase);
    const started = Date.now();
    const monotonic = performance.now();
    await store.renew(fence, ttlMs);
    const latest = await part.read();
    if (!existing && latest.mode !== "ACTIVE") fail("BLOCKED");
    if (latest.revision !== revision) fail("REVISION_CONFLICT");
    // A reply may be delayed past the lease even when the store renewed it.
    const now = Date.now();
    if (now < started || now - started >= ttlMs || performance.now() - monotonic >= ttlMs)
      fail("LEASE_EXPIRED");
    const outcome = await observe(existing ? readback : dispatch, request, phase);
    if (!outcome) return { status: "UNKNOWN" };
    await check("SETTLE");
    if (cursor !== undefined && head.mode === "BLOCKED" && outcome.status === "SUCCEEDED")
      outcome.result.code = "READBACK_DEFERRED";
    await part.commit({
      restoreId, expectedRevision: revision, outcomes: [outcome],
      cursor: outcome.status === "SUCCEEDED" && head.mode === "ACTIVE" ? cursor : undefined,
    });
    return await part.receipt(operationId);
  } finally {
    await store.release(fence);
  }
}
