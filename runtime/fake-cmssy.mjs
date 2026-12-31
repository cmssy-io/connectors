import { createHash } from "node:crypto";
import { ACTIONS, OBSERVED, RESULTS, STREAMS } from "./index.mjs";

const counter = (n) => Number.isInteger(n) && n >= 0 && n <= 2147483647;
const iso = (ms) => ms == null ? null : new Date(ms).toISOString();
const reject = (code) => {
  throw Object.assign(new Error(code), { code });
};

function present(stream, row, now) {
  const freshness = row?.failure ? "FAILED" : row?.success == null ? "MISSING" :
    now - row.success > 300_000 ? "STALE" : "FRESH";
  return {
    stream, freshness, lastCheckAt: iso(row?.check), lastSuccessAt: iso(row?.success),
    lastChangeAt: iso(row?.change), backlog: row?.backlog ?? null, failure: row?.failure ?? null,
  };
}

// Offline worker contract. The operator helpers simulate a single authorized
// manager. GraphQL authentication, revision checks and storage are out of scope.
export function createFakeCmssy({
  hostingMode = "SELF_HOSTED", authorized = STREAMS, workerStreams = authorized, now,
  workspaceId = "workspace-1", integrationId = "integration-1", accountId = "account-1",
}) {
  let bindingRevision = 1;
  let fingerprint;
  let access = true;
  let holder = null;
  let observed = null;
  let inFlight = 0;
  let delivered = false;
  const state = { version: 0, desired: "PAUSED", enabled: [], command: null, generation: 0, unknown: false };
  const requests = new Map();
  const freshness = new Map();
  const calls = [];

  const seal = () => {
    fingerprint = createHash("sha256")
      .update(JSON.stringify([workspaceId, integrationId, bindingRevision, "SANDBOX", accountId, hostingMode]))
      .digest("hex");
  };
  seal();
  const view = () => structuredClone({ fingerprint, ...state });
  const live = () => holder && now() < holder.expiresAt;
  const syncIssued = () => delivered && state.command?.action === "SYNC_NOW";
  const uncertain = () => state.unknown || inFlight > 0 || syncIssued();

  function quarantine() {
    state.unknown = true;
    state.desired = "PAUSED";
    if (state.command?.action !== "RECOVER") state.command = null;
  }

  function expire() {
    if (!live() && uncertain()) quarantine();
  }

  function authorize(input) {
    if (!access) reject("FORBIDDEN");
    if (input.fingerprint !== fingerprint) reject("STALE_APPROVAL");
    expire();
  }

  function authorizeWorker(input) {
    authorize(input);
    if (state.enabled.every((stream) => workerStreams.includes(stream))) return;
    if (state.command?.action !== "PAUSE" || state.unknown) reject("FORBIDDEN");
    if (input.observed !== undefined && (input.streams?.length !== 0 ||
      (input.observed !== "PAUSED" && !(input.observed === "DRAINING" && input.inFlight <= inFlight))))
      reject("FORBIDDEN");
  }

  function checkSession(input) {
    authorizeWorker(input);
    if (!live() || holder.workerId !== input.workerId || input.generation !== state.generation) reject("SESSION_LOST");
    if (!counter(input.sequence) || input.sequence <= holder.sequence) reject("SEQUENCE_REPLAYED");
  }

  function renew(input) {
    holder.sequence = input.sequence;
    holder.expiresAt = now() + 90_000;
    holder.heartbeat = now();
  }

  function deliver() {
    delivered = state.command !== null;
    return view();
  }

  function record({ stream, result, changed, backlog }) {
    const prior = freshness.get(stream);
    const success = result === "SUCCESS";
    freshness.set(stream, {
      check: now(), success: success ? now() : prior?.success, change: changed ? now() : prior?.change,
      failure: success ? null : result, backlog: success ? backlog : backlog ?? prior?.backlog,
    });
  }

  function validSample(row) {
    return row && Object.keys(row).length === 4 && state.enabled.includes(row.stream) &&
      RESULTS.includes(row.result) && typeof row.changed === "boolean" && (!row.changed || row.result === "SUCCESS") &&
      (row.backlog === null || (Number.isSafeInteger(row.backlog) && row.backlog >= 0));
  }

  const worker = {
    runtimeGeneration(input) {
      authorize(input);
      return state.generation;
    },
    claimRuntime({ input }) {
      authorizeWorker(input);
      if (live()) {
        if (holder.workerId !== input.workerId || input.expectedGeneration !== state.generation - 1) reject("SESSION_HELD");
        return deliver();
      }
      if (holder?.workerId === input.workerId || input.expectedGeneration !== state.generation) reject("STALE_GENERATION");
      state.generation += 1;
      holder = { workerId: input.workerId };
      observed = null;
      renew({ sequence: 0 });
      return deliver();
    },
    pollRuntime({ input }) {
      checkSession(input);
      renew(input);
      return deliver();
    },
    reportRuntime({ input }) {
      checkSession(input);
      const { observed: next, inFlight: count, ack, streams } = input;
      const { command, desired } = state;
      if (input.version !== state.version) reject("STALE_VERSION");
      if (command && !delivered) reject("COMMAND_NOT_DELIVERED");
      if (!Array.isArray(streams) || !streams.every(validSample) ||
        new Set(streams.map((row) => row.stream)).size !== streams.length) reject("INVALID_SAMPLE");
      if (!OBSERVED.includes(next) || !counter(count) || typeof ack !== "boolean" ||
        (state.unknown && next !== "UNKNOWN") || (next === "PAUSED" && (count > 0 || desired !== "PAUSED")) ||
        (next === "DRAINING" && (!count || desired !== "PAUSED")) ||
        (next === "RUNNING" && desired !== "RUNNING")) reject("INVALID_REPORT");
      if (ack) {
        if (!command || count || (command.action === "SYNC_NOW" && streams.length !== state.enabled.length) ||
          (command.action === "RECOVER" ? next !== "UNKNOWN" : next !== desired)) reject("ACK_REFUSED");
        state.command = null;
        delivered = false;
      }
      if (next === "UNKNOWN") quarantine();
      observed = next;
      inFlight = count;
      for (const row of streams) record(row);
      renew(input);
      return deliver();
    },
  };

  function runtime() {
    expire();
    const connected = Boolean(live());
    const status = state.unknown ? "UNKNOWN" : !connected ? (state.command ? "UNCONFIRMED" : "OFFLINE") :
      state.command?.action === "PAUSE" ? (observed === "DRAINING" ? "DRAINING" : "UNCONFIRMED") :
      state.command ? "PENDING" : observed ?? "UNCONFIRMED";
    return {
      ...view(), status, connected, observed, inFlight, heartbeat: iso(holder?.heartbeat),
      streams: state.enabled.map((stream) => present(stream, freshness.get(stream), now())),
    };
  }

  function request(input) {
    authorize(input);
    const { requestId, action, streams, expectedVersion } = input;
    const key = JSON.stringify([action, expectedVersion, streams]);
    if (requests.has(requestId)) return requests.get(requestId) === key ? runtime() : reject("IDEMPOTENCY_CONFLICT");
    if (expectedVersion !== state.version) reject("VERSION_CONFLICT");
    if (state.unknown && action !== "RECOVER") reject("UNKNOWN");
    if (state.command && (action !== "PAUSE" || state.command.action === "PAUSE")) reject("COMMAND_OUTSTANDING");
    if (!ACTIONS.includes(action) || (action === "RECOVER" && !state.unknown) ||
      (action === "SYNC_NOW" && state.desired !== "RUNNING")) reject("INVALID_ACTION");
    if (action === "RESUME") {
      if (state.desired !== "PAUSED" || inFlight) reject("INVALID_ACTION");
      if (!Array.isArray(streams) || !streams.length || new Set(streams).size !== streams.length ||
        streams.some((stream) => !authorized.includes(stream))) reject("INVALID_STREAMS");
      state.enabled = [...streams];
      for (const stream of freshness.keys()) if (!streams.includes(stream)) freshness.delete(stream);
      state.desired = "RUNNING";
    } else if (streams !== undefined) reject("INVALID_STREAMS");
    const interrupted = syncIssued();
    delivered = false;
    state.version += 1;
    state.command = { action, version: state.version, requestId };
    if (action === "PAUSE") {
      state.desired = "PAUSED";
      if (interrupted) quarantine();
    }
    requests.set(requestId, key);
    if (requests.size > 32) requests.delete(requests.keys().next().value);
    return runtime();
  }

  return {
    get fingerprint() {
      return fingerprint;
    },
    calls,
    async execute(query, variables) {
      const field = /integration \{ (\w+)\(/.exec(query)?.[1];
      calls.push({ field, variables: structuredClone(variables) });
      if (!Object.hasOwn(worker, field)) reject("FORBIDDEN_OPERATION");
      return { integration: { [field]: worker[field](variables) } };
    },
    operator: { runtime, request },
    revoke() {
      access = false;
    },
    rebind() {
      bindingRevision += 1;
      seal();
      Object.assign(state, { version: 0, generation: 0, desired: "PAUSED", enabled: [], command: null, unknown: uncertain() });
      holder = observed = null;
      delivered = false;
      inFlight = 0;
      requests.clear();
      freshness.clear();
    },
  };
}
