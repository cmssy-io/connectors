import { createHash } from "node:crypto";

export const SNAPSHOT_FORMAT = "cmssy-progress-snapshot";
export const SNAPSHOT_VERSION = 1;
export const ENVIRONMENTS = ["SANDBOX", "PRODUCTION"];
export const MODES = ["ACTIVE", "BLOCKED"];
export const BLOCK_REASONS = ["RESTORED", "TRANSFER", "OPERATOR"];
export const OUTCOMES = ["SUCCEEDED", "FAILED"];
export const MAX_INT = 2147483647;
export const MAX_LEASE_TTL_MS = 3600000;
export const PATTERNS = {
  id: /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/,
  cursor: /^[A-Za-z0-9_.:=+\/-]{1,256}$/,
  digest: /^[a-f0-9]{64}$/,
  kind: /^[a-z][a-z0-9_.]{0,63}$/,
  code: /^[A-Z][A-Z0-9_]{0,63}$/,
};

for (const values of [ENVIRONMENTS, MODES, BLOCK_REASONS, OUTCOMES, PATTERNS]) Object.freeze(values);

export class ProgressError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "ProgressError";
    this.code = code;
  }
}

const fail = (code, message) => {
  throw new ProgressError(code, message);
};

const plain = (value) =>
  value !== null && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype &&
  Object.values(Object.getOwnPropertyDescriptors(value)).every(field => Object.hasOwn(field, "value"));
const text = (pattern) => (value) => typeof value === "string" && pattern.test(value);
const oneOf = (list) => (value) => list.includes(value);
const optional = (ok) => (value) => value === undefined || ok(value);
const nullable = (ok) => (value) => value === null || ok(value);
const listOf = (ok, max) => (value) =>
  Array.isArray(value) && value.length <= max && Array.from(value).every(ok);
const whitelisted = (value, spec) => Object.keys(value).every((key) => Object.hasOwn(spec, key));
const shape = (spec) => (value) =>
  plain(value) &&
  whitelisted(value, spec) &&
  Object.entries(spec).every(([key, ok]) => ok(value[key]));

// Messages name the field, never the value: rejected input may be a secret.
function check(name, value, spec, code = "INVALID") {
  if (!plain(value)) fail(code, `${name} must be a plain object`);
  if (!whitelisted(value, spec)) fail(code, `${name} has a field outside the whitelist`);
  for (const [key, ok] of Object.entries(spec))
    if (!ok(value[key])) fail(code, `${name}.${key} is missing or malformed`);
  return value;
}

const int = (value) => Number.isInteger(value) && !Object.is(value, -0) && value >= 0 && value <= MAX_INT;
const credential = /^(?:ci_|cs_|gh[pousr]_|github_pat_|sk-|eyJ[A-Za-z0-9_-]+\.)/i;
const safeText = (pattern) => (value) => text(pattern)(value) && !credential.test(value);
const id = safeText(PATTERNS.id);
const generation = text(/^[a-f0-9]{32}$/);
const restoreGuard = optional(nullable(generation));
const digest = text(PATTERNS.digest);
const kind = safeText(PATTERNS.kind);
const code = safeText(PATTERNS.code);
const cursor = safeText(PATTERNS.cursor);
const cycleShape = shape({ digest, offset: int, total: int });
const cycle = (value) => cycleShape(value) && value.offset <= value.total;

const ACCOUNT = { workspaceId: id, integrationId: id, environment: oneOf(ENVIRONMENTS), accountId: id };
const SCOPE = { ...ACCOUNT, stream: id };
const STREAM = { stream: id, expectedRevision: int };
const SELLER = { marketplace: id, environment: oneOf(ENVIRONMENTS), sellerId: id };
const EXPORT = { ...ACCOUNT, ...SELLER, destination: digest, restoreId: nullable(generation), streams: listOf(shape(STREAM), Infinity) };
const INTENT = { restoreId: restoreGuard, expectedRevision: optional(int), operationId: id, fingerprint: digest, kind };
const COMMIT = {
  restoreId: restoreGuard,
  expectedRevision: int,
  outcomes: optional(
    listOf(shape({ operationId: id, status: oneOf(OUTCOMES), result: optional(shape({ remoteId: optional(id), code: optional(code) })) }), 1000),
  ),
  mappings: optional(listOf(shape({ localId: id, remoteId: nullable(id) }), 1000)),
  cursor: optional(cursor),
  cycle: optional(nullable(cycle)),
};
const BLOCK = { restoreId: restoreGuard, expectedRevision: int, reason: oneOf(BLOCK_REASONS) };
const UNBLOCK = { restoreId: restoreGuard, expectedRevision: int, evidence: digest };
const RECEIPT = {
  operationId: id,
  fingerprint: digest,
  kind,
  status: oneOf(["PENDING", ...OUTCOMES]),
  result: nullable(shape({ remoteId: nullable(id), code: nullable(code) })),
  intentRevision: int,
  outcomeRevision: nullable(int),
};
const STATE = {
  restoreId: nullable(generation),
  revision: int,
  mode: oneOf(MODES),
  blockReason: nullable(oneOf(BLOCK_REASONS)),
  evidence: nullable(digest),
  pending: int,
  cursor: nullable(cursor),
  cycle: nullable(cycle),
};
const MAPPING = { localId: id, remoteId: id };
// One external object. No installation or stream in it: every installation of one seller meets on the same lease.
const RESOURCE = { ...SELLER, kind: id, resourceId: id };
const ttl = (value) => Number.isInteger(value) && value >= 1 && value <= MAX_LEASE_TTL_MS;
const CLAIM = { resource: shape(RESOURCE), owner: id, ttlMs: ttl };
const FENCE = { resource: shape(RESOURCE), owner: id, generation: (value) => int(value) && value >= 1, epoch: generation, expiresAt: Number.isSafeInteger };
const PARTITION = {
  scope: shape(SCOPE),
  ...STATE,
  receipts: listOf(shape(RECEIPT), Infinity),
  mappings: listOf(shape(MAPPING), Infinity),
};
const SNAPSHOT = {
  format: (value) => value === SNAPSHOT_FORMAT,
  version: (value) => value === SNAPSHOT_VERSION,
  digest,
  partitions: listOf(plain, Infinity),
};

const pick = (source, spec) => Object.fromEntries(Object.keys(spec).map((key) => [key, source[key]]));
const distinct = (values) => new Set(values).size === values.length;
const keyOf = (scope) => JSON.stringify(Object.values(scope));
const ordered = (rows, field) =>
  [...rows].sort((a, b) => (field(a) < field(b) ? -1 : field(a) > field(b) ? 1 : 0));

export const sellerKey = resource => keyOf(pick(resource, SELLER));
export const accountKey = scope => keyOf(pick(scope, ACCOUNT));
// A restored intent has lost its resource, so it stands for every resource of its environment.
export const unattributedKey = (environment) => JSON.stringify([environment]);
const resourceOf = (input) => {
  const resource = pick(input, RESOURCE);
  return { resource, key: keyOf(resource), blockers: [keyOf(resource), unattributedKey(resource.environment)] };
};

export const ttlOf = (value) => (ttl(value) ? value : fail("INVALID", "ttlMs is missing or malformed"));

export function claimOf(input) {
  const { resource, owner, ttlMs } = check("claim", input, CLAIM);
  return { ...resourceOf(resource), owner, ttlMs };
}

export function fenceOf(input) {
  const { resource, owner, generation, epoch } = check("fence", input, FENCE);
  return { ...resourceOf(resource), owner, generation, epoch };
}

// A lease of one environment never guards a partition of another.
export function guardOf(scope, input) {
  const fence = fenceOf(input);
  if (fence.resource.environment !== scope.environment) fail("INVALID", "fence and scope name different environments");
  return fence;
}

// Invariant: only the current generation of the current epoch writes, and only while the store clock says it is live.
export function checkLease(lease, fence, live) {
  if (!lease || lease.epoch !== fence.epoch || lease.generation !== fence.generation || lease.owner !== fence.owner)
    fail("LEASE_LOST", "the lease moved to another generation");
  if (!live) fail("LEASE_EXPIRED", "the lease expired, claim it again");
}

export const scopeOfKey = (key) => scopeOf(Object.fromEntries(Object.keys(SCOPE).map((name, at) => [name, JSON.parse(key)[at]]))).scope;
export const progressMoved = (head, next) => next.cursor !== head.cursor || JSON.stringify(next.cycle) !== JSON.stringify(head.cycle);

export const validId = (name, value) => (id(value) ? value : fail("INVALID", `${name} is missing or malformed`));

export function scopeOf(input) {
  const scope = pick(check("scope", input, SCOPE), SCOPE);
  return { scope, key: keyOf(scope) };
}

// Capture the host's approved roster before any async authorization. A stream
// list is a completeness check, never a request to silently omit other work.
export function accountExportOf(input) {
  const request = pick(check("export", input, EXPORT), EXPORT);
  request.streams = Array.from(request.streams, row => pick(row, STREAM));
  check("export", request, EXPORT);
  const account = pick(request, ACCOUNT);
  const seller = pick(request, SELLER);
  const expected = new Map(request.streams.map(({ stream, expectedRevision }) =>
    [scopeOf({ ...account, stream }).key, expectedRevision]));
  if (!expected.size || expected.size !== request.streams.length) fail("INVALID", "provide distinct streams");
  // The fifth component of a scope key is the stream. Include the separator
  // so an account prefix cannot also name a sibling account.
  const prefix = row => keyOf(row).slice(0, -1) + ",";
  return { request, expected, prefix: prefix(account), sellerPrefix: prefix(seller) };
}

export const intentOf = (input) => pick(check("intent", input, INTENT), INTENT);
export const blockOf = (input) => pick(check("block", input, BLOCK), BLOCK);
export const unblockOf = (input) => pick(check("unblock", input, UNBLOCK), UNBLOCK);

export function commitOf(input) {
  const { expectedRevision, outcomes = [], mappings = [], cursor, cycle } = check("commit", input, COMMIT);
  if (!outcomes.length && !mappings.length && cursor === undefined && cycle === undefined)
    fail("INVALID", "commit changes nothing");
  const remotes = mappings.map((row) => row.remoteId).filter((remoteId) => remoteId !== null);
  if (
    !distinct(outcomes.map((row) => row.operationId)) ||
    !distinct(mappings.map((row) => row.localId)) ||
    !distinct(remotes)
  )
    fail("INVALID", "commit repeats an operation or a mapping");
  return {
    restoreId: input.restoreId,
    expectedRevision,
    outcomes: outcomes.map(({ operationId, status, result = {} }) => ({
      operationId,
      status,
      result: { remoteId: result.remoteId ?? null, code: result.code ?? null },
    })),
    mappings: mappings.map((row) => pick(row, MAPPING)),
    cursor,
    cycle: cycle && pick(cycle, { digest, offset: int, total: int }),
  };
}

export const stateOf = (head) => pick(head, STATE);

export function newHead(scope, origin, restoreId = null) {
  const restored = origin === "RESTORED";
  return {
    scope,
    restoreId: restored ? restoreId : null,
    revision: 0,
    mode: restored ? "BLOCKED" : "ACTIVE",
    blockReason: restored ? "RESTORED" : null,
    evidence: null,
    pending: 0,
    cursor: null,
    cycle: null,
  };
}

function checkGeneration(head, restoreId) {
  if ((restoreId ?? null) !== head.restoreId) fail("RESTORE_CONFLICT", "read the current restore generation");
  if (head.revision >= MAX_INT - 1) fail("REVISION_LIMIT", "partition revision exhausted");
}

const expect = (head, expectedRevision, restoreId) => {
  checkGeneration(head, restoreId);
  if (head.revision !== expectedRevision)
    fail("REVISION_CONFLICT", "the partition moved past the expected revision");
};

// Invariant: an intent exists before any effect, and one operationId means one request.
export function planBegin(head, existing, intent) {
  if (head.mode === "BLOCKED") fail("BLOCKED", "dispatch is blocked until the partition is verified");
  if (intent.expectedRevision === undefined) checkGeneration(head, intent.restoreId);
  else expect(head, intent.expectedRevision, intent.restoreId);
  if (existing) {
    if (existing.fingerprint !== intent.fingerprint || existing.kind !== intent.kind)
      fail("FINGERPRINT_CONFLICT", "operationId was already used with different input");
    return { created: false, head, receipt: existing };
  }
  if (head.revision + head.pending + 3 >= MAX_INT) fail("REVISION_LIMIT", "reserve revisions for outstanding outcomes");
  const revision = head.revision + 1;
  return {
    created: true,
    head: { ...head, revision, pending: head.pending + 1 },
    receipt: { operationId: intent.operationId, kind: intent.kind, fingerprint: intent.fingerprint, status: "PENDING", result: null, intentRevision: revision, outcomeRevision: null },
  };
}

// Invariant: cursor and cycle never move while blocked or over unresolved work.
export function planCommit(head, change) {
  expect(head, change.expectedRevision, change.restoreId);
  const pending = head.pending - change.outcomes.length;
  if (pending < 0) fail("NOT_PENDING", "an outcome names an operation that is not pending");
  const cursor = change.cursor ?? head.cursor;
  const cycle = change.cycle === undefined ? head.cycle : change.cycle;
  const before = head.cycle;
  if (progressMoved(head, { cursor, cycle })) {
    if (head.mode === "BLOCKED") fail("BLOCKED", "progress is blocked until the partition is verified");
    if (pending) fail("UNRESOLVED", "progress cannot advance over unresolved operations");
    if (cycle && before && cycle.digest === before.digest && (cycle.total !== before.total || cycle.offset < before.offset))
      fail("CYCLE_REGRESSION", "a stock cycle cannot rewind or resize under the same digest");
  }
  return { ...head, revision: head.revision + 1, pending, cursor, cycle };
}

export function planBlock(head, { restoreId, expectedRevision, reason }) {
  expect(head, expectedRevision, restoreId);
  if (head.mode === "BLOCKED") fail("MODE_CONFLICT", "the partition is already blocked");
  return { ...head, revision: head.revision + 1, mode: "BLOCKED", blockReason: reason, evidence: null };
}

// Invariant: a blocked partition reopens only with evidence and nothing in flight.
export function planUnblock(head, { restoreId, expectedRevision, evidence }) {
  expect(head, expectedRevision, restoreId);
  if (head.mode !== "BLOCKED") fail("MODE_CONFLICT", "the partition is not blocked");
  if (head.pending) fail("UNRESOLVED", "reconcile pending operations before unblocking");
  return { ...head, revision: head.revision + 1, mode: "ACTIVE", blockReason: null, evidence };
}

export function violations(partition) {
  const { receipts, mappings, revision } = partition;
  const found = [];
  const claim = (holds, message) => holds || found.push(message);
  claim(partition.pending === receipts.filter((row) => row.status === "PENDING").length, "pending count differs from pending receipts");
  claim((partition.mode === "BLOCKED") === (partition.blockReason !== null), "block reason does not match the mode");
  claim(distinct(receipts.map((row) => row.operationId)), "operationId repeats");
  claim(distinct(mappings.map((row) => row.localId)), "localId repeats");
  claim(distinct(mappings.map((row) => row.remoteId)), "remoteId repeats");
  claim(partition.mode !== "BLOCKED" || partition.evidence === null, "blocked partition contains stale evidence");
  const starts = new Set(receipts.map(row => row.intentRevision));
  claim(starts.size === receipts.length, "intent revisions repeat");
  if (partition.cursor !== null || mappings.length || partition.cycle !== null) claim(starts.size < revision, "no commit for progress");
  const outcomes = new Map();
  for (const row of receipts) {
    if (row.outcomeRevision !== null) {
      const count = (outcomes.get(row.outcomeRevision) ?? 0) + 1;
      outcomes.set(row.outcomeRevision, count);
      claim(count <= 1000, "oversized batch");
    }
    claim(row.outcomeRevision === null || (row.outcomeRevision > row.intentRevision && !starts.has(row.outcomeRevision)), "impossible outcome revision");
    const open = row.status === "PENDING";
    claim(open === (row.result === null) && open === (row.outcomeRevision === null), "receipt outcome does not match its status");
    claim(row.intentRevision >= 1 && (row.outcomeRevision ?? row.intentRevision) >= row.intentRevision && (row.outcomeRevision ?? row.intentRevision) <= revision, "receipt revisions are out of order");
  }
  return found;
}

const canonical = (partition) => ({
  scope: pick(partition.scope, SCOPE),
  ...pick(partition, STATE),
  cycle: partition.cycle && pick(partition.cycle, { digest, offset: int, total: int }),
  receipts: ordered(partition.receipts, (row) => row.operationId).map((row) => ({
    ...pick(row, RECEIPT),
    result: row.result && pick(row.result, { remoteId: id, code }),
  })),
  mappings: ordered(partition.mappings, (row) => row.localId).map((row) => pick(row, MAPPING)),
});

const digestOf = (partitions) =>
  createHash("sha256").update(JSON.stringify([SNAPSHOT_FORMAT, SNAPSHOT_VERSION, partitions])).digest("hex");

export function sealSnapshot(partitions) {
  const rows = ordered(partitions.map(canonical), (row) => keyOf(row.scope));
  return { format: SNAPSHOT_FORMAT, version: SNAPSHOT_VERSION, digest: digestOf(rows), partitions: rows };
}

// A backup cannot prove what happened after it was taken, so every partition comes back blocked.
export function openSnapshot(snapshot, restoreId) {
  if (!generation(restoreId)) fail("INVALID", "missing restore generation");
  const invalid = (message) => fail("SNAPSHOT_INVALID", message);
  check("snapshot", snapshot, SNAPSHOT, "SNAPSHOT_INVALID");
  for (const partition of snapshot.partitions) {
    check("partition", partition, PARTITION, "SNAPSHOT_INVALID");
    if (partition.restoreId !== snapshot.partitions[0].restoreId) invalid("mixed generations");
    if (partition.revision + partition.pending + 1 >= MAX_INT) invalid("partition revision exhausted");
    if (violations(partition).length) invalid("a partition breaks a state invariant");
  }
  const sealed = sealSnapshot(snapshot.partitions);
  if (sealed.digest !== snapshot.digest) invalid("the snapshot digest does not match its content");
  if (!distinct(sealed.partitions.map((row) => keyOf(row.scope)))) invalid("a partition repeats");
  return sealed.partitions.map(({ receipts, mappings, ...head }) => ({
    key: keyOf(head.scope),
    head: { ...head, restoreId, mode: "BLOCKED", blockReason: "RESTORED", evidence: null },
    receipts,
    mappings,
  }));
}
