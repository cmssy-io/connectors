import { createHash } from "node:crypto";

// Withdrawal evidence contract v1, frozen. See WITHDRAWAL.md.
// The verifier runs on the server, outside the adapter. It never accepts a
// proof from its caller: every fact comes from a trusted read function.
export const WITHDRAWAL_EVIDENCE_CONTRACT = 1;
export const GUARANTEES = Object.freeze(["SOURCE_RECEIPT", "READBACK", "NONE"]);
export const WITHDRAWAL_READS = Object.freeze([
  "allocation", "command", "olderWrites", "receipt", "sourceCut", "saleReceipts",
]);
export const MAX_TIMEOUT_MS = 5000;
export const MAX_EVIDENCE_AGE_MS = 900_000;
export const MAX_ITEMS = 20_000;
// UNKNOWN may change on a later attempt. REJECTED is final for this target.
// Neither one releases the allocation.
export const WITHDRAWAL_REASONS = Object.freeze({
  UNKNOWN: Object.freeze([
    "KEY_ONLY_CLIENT", "NO_RECEIPT_SUPPORT", "LIVE_DISABLED", "READS_MISSING", "TIMEOUT",
    "ALLOCATION_UNAVAILABLE", "ALLOCATION_NOT_HELD", "COMMAND_UNAVAILABLE", "COMMAND_NOT_SETTLED",
    "OLDER_WRITES_UNAVAILABLE", "OLDER_WRITES_OPEN", "RECEIPT_UNAVAILABLE", "CUT_UNAVAILABLE",
    "CUT_OPEN", "CLOCK_UNTRUSTED", "EVIDENCE_LATE", "SALE_RECEIPTS_UNAVAILABLE", "SALE_RECEIPT_MISSING",
  ]),
  REJECTED: Object.freeze([
    "TARGET_INVALID", "SCOPE_INVALID", "ALLOCATION_MISMATCH", "COMMAND_MISMATCH",
    "OLDER_WRITES_MISMATCH", "RECEIPT_MISMATCH", "CUT_MISMATCH", "SALE_RECEIPT_MISMATCH",
  ]),
});

const COMMAND_STATUSES = ["PENDING", "CLAIMED", "UNKNOWN", "SUCCEEDED", "REJECTED"];
const TERMINAL = ["SUCCEEDED", "REJECTED"];
const INSTANT = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/;
// Whitespace and control characters. "a" and "a " must never be two IDs.
const UNPRINTED = /[\s\u0000-\u001f\u007f]/;
const LATE = Symbol("late");

const plain = (value) =>
  value !== null && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype;
const text = (max = 256) => (value) =>
  typeof value === "string" && value !== "" && value.length <= max && !UNPRINTED.test(value);
const id = text(128);
const canonicalSaleId = (value) => id(value) && value === value.normalize("NFC");
const version = text(256);
const hash = (value) => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const count = (value) => Number.isSafeInteger(value) && value >= 0;
const flag = (value) => typeof value === "boolean";
// Date.parse turns 31 November into 1 December. Only an instant that prints
// back exactly as it was written is a real one.
function instant(value) {
  if (typeof value !== "string" || !INSTANT.test(value)) return false;
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString() === value;
}
const oneOf = (list) => (value) => list.includes(value);
const optional = (ok) => (value) => value === undefined || value === null || ok(value);
// By index, not Array.every: every skips a hole, and a hole is a record nobody vouched for.
const list = (ok) => (value) => {
  if (!Array.isArray(value) || value.length > MAX_ITEMS) return false;
  for (let index = 0; index < value.length; index += 1) if (!ok(value[index])) return false;
  return true;
};

// Exact shape: an unknown field is as bad as a missing one, so a record can
// never smuggle a verdict in.
function shape(value, spec) {
  if (!plain(value) || !Object.keys(value).every((key) => Object.hasOwn(spec, key))) return null;
  for (const [key, ok] of Object.entries(spec)) if (!ok(value[key])) return null;
  return value;
}
const shaped = (spec) => (value) => shape(value, spec);

const TARGET = {
  workspaceId: id, planId: id, revision: count, epoch: count, accountId: id, listingId: id,
  bindingId: id, integrationId: id, assignmentRevision: count, salesIntegrationId: id,
  salesRevision: count, commandId: id, listingRevision: count, sourceVersion: version,
  stockRevision: hash, expectedQuantity: count, namespace: text(64), externalOfferId: text(256),
  appliedVersion: version, observedVersion: version, currentListingRevision: count, request: hash,
};
export const WITHDRAWAL_TARGET_FIELDS = Object.freeze(Object.keys(TARGET));
const SCOPE = {
  environment: oneOf(["SANDBOX", "PRODUCTION"]), marketplace: text(64), sellerId: text(256),
  guarantee: optional(oneOf(GUARANTEES)),
};
const SOURCE = { marketplace: text(64), environment: text(32), sellerId: text(256), namespace: text(64), externalOfferId: text(256) };
const ALLOCATION = {
  workspaceId: id, planId: id, revision: count, epoch: count, accountId: id, listingId: id,
  bindingId: id, assignmentRevision: count, salesIntegrationId: id, salesRevision: count,
  currentListingRevision: count, request: hash, stage: text(32),
};
const COMMAND = {
  commandId: id, operation: text(32), status: oneOf(COMMAND_STATUSES), workspaceId: id, accountId: id,
  listingId: id, bindingId: id, integrationId: id, assignmentRevision: count, listingRevision: count,
  request: hash, epoch: count, stockRevision: hash, sourceVersion: version, quantity: count,
  expectedQuantity: count, stockConflict: flag, claimedAt: instant,
};
const OLDER_WRITES = {
  accountId: id, listingId: id, bindingId: id, before: id, complete: flag,
  writes: list(shaped({ commandId: id, status: oneOf(COMMAND_STATUSES) })),
};
const RECEIPT = {
  ...SOURCE, receiptId: text(256), guarantee: text(32), commandId: id, quantity: count,
  observedQuantity: count, previousVersion: version, appliedVersion: version, observedVersion: version,
  noChange: flag, appliedAt: instant, readAt: instant,
};
const CUT = {
  ...SOURCE, cutId: text(256), closed: flag, version, quantity: count, cutoff: instant,
  salesThrough: instant, saleIds: list(canonicalSaleId),
};
const saleReceiptList = list(shaped({
  saleId: canonicalSaleId, receiptId: text(256), accountId: id, listingId: id, bindingId: id, soldAt: instant,
}));
const SALE_RECEIPTS = (value) => (saleReceiptList(value) ? value : null);

// Same digest as the server: object keys sorted, array order kept.
export function canonicalHash(input) {
  const sorted = (_key, value) =>
    !value || typeof value !== "object" || Array.isArray(value)
      ? value
      : Object.fromEntries(Object.keys(value).sort().map((key) => [key, value[key]]));
  return createHash("sha256").update(JSON.stringify(input, sorted)).digest("hex");
}

// The server holds IDs as objects with toJSON. The contract reads the wire form.
function wireOf(target) {
  try {
    return JSON.parse(JSON.stringify(target));
  } catch {
    return null;
  }
}

class Stop {
  constructor(status, reason) {
    this.status = status;
    this.reason = reason;
  }
}
const stop = (status, reason) => {
  throw new Stop(status, reason);
};
const unknownUnless = (condition, reason) => condition || stop("UNKNOWN", reason);
const rejectUnless = (condition, reason) => condition || stop("REJECTED", reason);
const same = (record, target, fields) => fields.every((field) => record[field] === target[field]);
const ms = (value) => Date.parse(value);
const limitOf = (timeoutMs) =>
  Number.isSafeInteger(timeoutMs) && timeoutMs > 0 ? Math.min(timeoutMs, MAX_TIMEOUT_MS) : MAX_TIMEOUT_MS;

// A CONFIRMED result exists only as an object this module created. A look-alike
// built from a payload, a job or an adapter answer yields no evidence.
const confirmed = new WeakMap();
function settle(status, reason, evidence) {
  const result = Object.freeze({
    contract: WITHDRAWAL_EVIDENCE_CONTRACT, status, reason, evidenceId: evidence?.evidenceId ?? null,
  });
  if (evidence) confirmed.set(result, evidence);
  return result;
}

export function confirmedEvidence(result) {
  const evidence = result !== null && typeof result === "object" ? confirmed.get(result) : undefined;
  if (!evidence) return null;
  return { ...evidence, cutoff: new Date(evidence.cutoff), salesThrough: new Date(evidence.salesThrough) };
}

function readClock(now) {
  try {
    const value = now();
    const time = value instanceof Date ? value.getTime() : NaN;
    return Number.isFinite(time) ? time : null;
  } catch {
    return null;
  }
}

async function inspect(target, scope, fetch, now) {
  const source = { ...scope, namespace: target.namespace, externalOfferId: target.externalOfferId };
  const sourceFields = Object.keys(SOURCE);

  const allocation = await fetch("allocation", "ALLOCATION", shaped(ALLOCATION));
  rejectUnless(same(allocation, target, Object.keys(ALLOCATION).filter((field) => field !== "stage")), "ALLOCATION_MISMATCH");
  unknownUnless(allocation.stage === "WAIT_PROOF", "ALLOCATION_NOT_HELD");

  const command = await fetch("command", "COMMAND", shaped(COMMAND));
  rejectUnless(
    same(command, target, ["commandId", "workspaceId", "accountId", "listingId", "bindingId", "integrationId",
      "assignmentRevision", "listingRevision", "request", "epoch", "stockRevision", "sourceVersion", "expectedQuantity"]) &&
      command.operation === "UPDATE_STOCK" && command.quantity === 0 && !command.stockConflict,
    "COMMAND_MISMATCH",
  );
  // A lost lease leaves the command UNKNOWN. Only a settled success counts.
  unknownUnless(command.status === "SUCCEEDED", "COMMAND_NOT_SETTLED");

  const older = await fetch("olderWrites", "OLDER_WRITES", shaped(OLDER_WRITES));
  const olderIds = new Set(older.writes.map((write) => write.commandId));
  rejectUnless(
    same(older, target, ["accountId", "listingId", "bindingId"]) && older.before === target.commandId &&
      olderIds.size === older.writes.length && !olderIds.has(target.commandId),
    "OLDER_WRITES_MISMATCH",
  );
  unknownUnless(older.complete && older.writes.every((write) => TERMINAL.includes(write.status)), "OLDER_WRITES_OPEN");

  const receipt = await fetch("receipt", "RECEIPT", shaped(RECEIPT));
  // An unchanged version proves a write only for an attested zero-to-zero no-op.
  const noChange = target.sourceVersion === target.appliedVersion;
  rejectUnless(
    same(receipt, source, sourceFields) && receipt.guarantee === scope.guarantee &&
      receipt.commandId === target.commandId && receipt.quantity === 0 && receipt.observedQuantity === 0 &&
      receipt.previousVersion === target.sourceVersion && receipt.appliedVersion === target.appliedVersion &&
      receipt.observedVersion === target.observedVersion && receipt.noChange === noChange &&
      (!noChange || target.expectedQuantity === 0) &&
      (target.observedVersion !== target.sourceVersion || target.expectedQuantity === 0) &&
      ms(receipt.appliedAt) >= ms(command.claimedAt) && ms(receipt.readAt) >= ms(receipt.appliedAt),
    "RECEIPT_MISMATCH",
  );

  const cut = await fetch("sourceCut", "CUT", shaped(CUT));
  // Sets, not Array.includes: a cut may list 20,000 sales.
  const cutSales = new Set(cut.saleIds);
  const cutoff = ms(cut.cutoff);
  rejectUnless(
    same(cut, source, sourceFields) && cut.version === target.observedVersion && cut.quantity === 0 &&
      cutSales.size === cut.saleIds.length && ms(cut.salesThrough) >= cutoff,
    "CUT_MISMATCH",
  );
  // A cut taken before the write landed cannot cover a receipt that came later.
  unknownUnless(cut.closed && cutoff >= ms(receipt.appliedAt), "CUT_OPEN");
  const at = readClock(now);
  // Every other instant is ordered below salesThrough. readAt is not.
  unknownUnless(at !== null && ms(cut.salesThrough) <= at && ms(receipt.readAt) <= at, "CLOCK_UNTRUSTED");
  // Age counts from the cutoff. Fresh sales do not renew an old cut.
  unknownUnless(at - cutoff <= MAX_EVIDENCE_AGE_MS, "EVIDENCE_LATE");

  const sales = await fetch("saleReceipts", "SALE_RECEIPTS", SALE_RECEIPTS, { saleIds: [...cut.saleIds] });
  const received = new Set(sales.map((sale) => sale.saleId));
  const saleReceiptIds = new Set(sales.map((sale) => sale.receiptId));
  // One receipt cannot vouch for two sales.
  rejectUnless(
    received.size === sales.length && saleReceiptIds.size === sales.length && sales.every((sale) =>
      cutSales.has(sale.saleId) && same(sale, target, ["accountId", "listingId", "bindingId"]) &&
      ms(sale.soldAt) <= cutoff),
    "SALE_RECEIPT_MISMATCH",
  );
  // Per record, never by count: every sale in the cut needs its own receipt.
  unknownUnless(cut.saleIds.every((saleId) => received.has(saleId)), "SALE_RECEIPT_MISSING");

  const targetHash = canonicalHash(target);
  return {
    targetHash,
    receiptId: receipt.receiptId,
    evidenceId: "wev1:" + canonicalHash({
      contract: WITHDRAWAL_EVIDENCE_CONTRACT, targetHash, environment: scope.environment,
      marketplace: scope.marketplace, sellerId: scope.sellerId, guarantee: scope.guarantee,
      receiptId: receipt.receiptId, cutId: cut.cutId, cutoff: cut.cutoff, salesThrough: cut.salesThrough,
      olderWrites: [...olderIds].sort(),
      sales: sales.map((sale) => sale.saleId + "\n" + sale.receiptId).sort(),
    }),
    olderWrites: "DRAINED",
    exposure: "WITHDRAWN",
    ...(noChange ? { noChange: true } : {}),
    cutoff,
    salesThrough: ms(cut.salesThrough),
  };
}

export async function verifyWithdrawal({ target, scope, reads, now = () => new Date(), signal, timeoutMs } = {}) {
  const wire = shape(wireOf(target), TARGET);
  if (!wire) return settle("REJECTED", "TARGET_INVALID");
  if (!shape(scope, SCOPE)) return settle("REJECTED", "SCOPE_INVALID");
  const { environment, marketplace, sellerId, guarantee } = scope;
  // No declared guarantee: an existing key-only client. It keeps working and never confirms.
  if (guarantee === undefined || guarantee === null) return settle("UNKNOWN", "KEY_ONLY_CLIENT");
  // Declared, but the provider issues nothing to verify against.
  if (guarantee === "NONE") return settle("UNKNOWN", "NO_RECEIPT_SUPPORT");
  if (environment !== "SANDBOX") return settle("UNKNOWN", "LIVE_DISABLED");
  if (!WITHDRAWAL_READS.every((name) => typeof reads?.[name] === "function")) return settle("UNKNOWN", "READS_MISSING");

  const controller = new AbortController();
  const abort = () => controller.abort();
  // A read that holds the thread keeps the timer from firing, so the deadline is
  // also read from the monotonic clock: before a read, on its answer and on the verdict.
  const deadline = performance.now() + limitOf(timeoutMs);
  const over = () => {
    if (!controller.signal.aborted && performance.now() >= deadline) abort();
    return controller.signal.aborted;
  };
  const late = new Promise((resolve) => controller.signal.addEventListener("abort", () => resolve(LATE), { once: true }));
  const timer = setTimeout(abort, limitOf(timeoutMs));
  if (signal?.aborted) abort();
  else signal?.addEventListener("abort", abort, { once: true });

  async function fetch(name, label, spec, options = {}) {
    if (over()) stop("UNKNOWN", "TIMEOUT");
    let value = null;
    try {
      const pending = Promise.resolve(reads[name](structuredClone(wire), { ...options, signal: controller.signal }));
      pending.catch(() => {});
      value = await Promise.race([late, pending]);
    } catch {
      value = null;
    }
    // An answer that arrives with or after the deadline is not an answer, whatever it says.
    if (value === LATE || over()) stop("UNKNOWN", "TIMEOUT");
    let record = null;
    try {
      record = spec(structuredClone(value));
    } catch {
      record = null;
    }
    return record ?? stop("UNKNOWN", label + "_UNAVAILABLE");
  }

  try {
    const evidence = await inspect(wire, { environment, marketplace, sellerId, guarantee }, fetch, now);
    // Complete records still confirm nothing after the deadline or an abort.
    return over() ? settle("UNKNOWN", "TIMEOUT") : settle("CONFIRMED", null, evidence);
  } catch (error) {
    if (error instanceof Stop) return settle(error.status, error.reason);
    throw error;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", abort);
  }
}

// The shape the Cmssy server calls: evidence or null. Null is the only answer
// for UNKNOWN and REJECTED, so a caller that predates this contract reads no success.
export function createWithdrawalVerifier({ scope, reads, now, timeoutMs } = {}) {
  return Object.freeze({
    timeoutMs: limitOf(timeoutMs),
    async verify(target, signal) {
      try {
        return confirmedEvidence(await verifyWithdrawal({ target, scope, reads, now, signal, timeoutMs }));
      } catch {
        return null;
      }
    },
  });
}
