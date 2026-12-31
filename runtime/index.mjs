import { randomUUID } from "node:crypto";

export const STREAMS = Object.freeze(["PRODUCTS", "LISTINGS", "ORDERS", "PAYMENTS", "INVENTORY", "REFUNDS"]);
export const RESULTS = Object.freeze(["SUCCESS", "AUTH_FAILED", "RATE_LIMITED", "UNAVAILABLE", "INVALID_DATA", "FAILED"]);
export const OBSERVED = Object.freeze(["RUNNING", "DRAINING", "PAUSED", "UNKNOWN"]);
export const ACTIONS = Object.freeze(["PAUSE", "RESUME", "SYNC_NOW", "RECOVER"]);
export const LEASE_MS = 90_000;

const mutation = (field) =>
  `mutation Runtime($input: JSON!) { integration { ${field}(input: $input) } }`;
export const OPERATIONS = Object.freeze({
  runtimeGeneration:
    "query RuntimeGeneration($fingerprint: String!) { integration { runtimeGeneration(fingerprint: $fingerprint) } }",
  claimRuntime: mutation("claimRuntime"),
  pollRuntime: mutation("pollRuntime"),
  reportRuntime: mutation("reportRuntime"),
});

const HASH = /^[0-9a-f]{64}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const uuid = (id) => typeof id === "string" && (UUID.test(id) ||
  id === "00000000-0000-0000-0000-000000000000" || id === "ffffffff-ffff-ffff-ffff-ffffffffffff");
const INT_MAX = 2_147_483_647;
const count = (value) => Number.isSafeInteger(value) && value >= 0;
const counter = (value) => count(value) && value <= INT_MAX;
export const claimableGeneration = (value) => counter(value) && value < INT_MAX;
const exact = (value, keys) =>
  value !== null && typeof value === "object" && !Array.isArray(value) &&
  Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
const streamList = (value) => Array.isArray(value) && value.length <= STREAMS.length &&
  Object.keys(value).length === value.length;
const fail = (code) => Object.assign(new Error(code), { code });

function validCommand(command, view) {
  if (command === null) return true;
  return exact(command, ["action", "requestId", "version"]) && ACTIONS.includes(command.action) &&
    command.version === view.version && uuid(command.requestId) &&
    (command.action === "RECOVER") === view.unknown &&
    (command.action !== "PAUSE" || view.desired === "PAUSED") &&
    (command.action !== "RESUME" || view.desired === "RUNNING") &&
    (command.action !== "SYNC_NOW" || view.desired === "RUNNING");
}

function validView(view, fingerprint) {
  return exact(view, ["command", "desired", "enabled", "fingerprint", "generation", "unknown", "version"]) &&
    view.fingerprint === fingerprint && counter(view.version) && counter(view.generation) &&
    typeof view.unknown === "boolean" && streamList(view.enabled) &&
    (view.desired === "PAUSED" || (view.desired === "RUNNING" && !view.unknown && view.enabled.length > 0)) &&
    [...view.enabled].every((stream) => STREAMS.includes(stream)) &&
    new Set(view.enabled).size === view.enabled.length && validCommand(view.command, view) &&
    (view.version > 0 || (view.desired === "PAUSED" && view.command === null && !view.enabled.length));
}

function consistent(previous, next, report) {
  if (report && next.version !== previous.version) return false;
  if (!previous) return true;
  if (previous.version !== next.version) {
    if (next.unknown) return true;
    if (next.command?.action === "PAUSE") return true;
    if (previous.command || next.version !== previous.version + 1) return false;
    if (next.command?.action === "RESUME") return previous.desired === "PAUSED";
    return next.command?.action === "SYNC_NOW" && previous.desired === "RUNNING" &&
      previous.enabled.join() === next.enabled.join();
  }
  if (previous.enabled.join() !== next.enabled.join()) return false;
  if (next.unknown && !previous.unknown) return next.command === null;
  const command = report?.ack ? null : previous.command;
  return next.desired === previous.desired && next.command?.action === command?.action &&
    next.command?.requestId === command?.requestId;
}

const validSample = (sample, enabled) =>
  exact(sample, ["backlog", "changed", "result", "stream"]) && enabled.includes(sample.stream) &&
  RESULTS.includes(sample.result) && typeof sample.changed === "boolean" &&
  (!sample.changed || sample.result === "SUCCESS") && (sample.backlog === null || count(sample.backlog));

function ackable({ observed, inFlight, streams }, { command, desired, enabled }) {
  if (command === null || inFlight !== 0) return false;
  if (observed === "UNKNOWN") return command.action === "RECOVER";
  return observed === desired && (command.action !== "SYNC_NOW" || streams.length === enabled.length);
}

function validReport(report, view, uncertain) {
  if (!exact(report, ["ack", "inFlight", "observed", "streams"])) return false;
  const { observed, inFlight, ack, streams } = report;
  return OBSERVED.includes(observed) && counter(inFlight) && typeof ack === "boolean" &&
    streamList(streams) && [...streams].every((sample) => validSample(sample, view.enabled)) &&
    new Set(streams.map((sample) => sample.stream)).size === streams.length &&
    (observed !== "PAUSED" || inFlight === 0) &&
    (ack || observed !== "PAUSED" || view.desired === "PAUSED") &&
    (observed !== "DRAINING" || (inFlight > 0 && view.desired === "PAUSED")) &&
    (observed !== "RUNNING" || view.desired === "RUNNING") &&
    (!uncertain || observed === "UNKNOWN") && (!ack || ackable(report, view));
}

// A stopped boot never reclaims its own session.
export function createRuntimeWorker({
  execute, fingerprint, workerId = randomUUID(), now = () => performance.now(), leaseMs = 60_000, meterUsage = false,
}) {
  if (typeof meterUsage !== "boolean" || typeof execute !== "function" || typeof now !== "function" || typeof fingerprint !== "string" ||
    !HASH.test(fingerprint) || !uuid(workerId) ||
    !Number.isSafeInteger(leaseMs) || leaseMs < 1 || leaseMs > LEASE_MS) throw fail("INVALID_CONFIG");
  let view = null;
  let stopped = null;
  let busy = false;
  let uncertain = false;
  let sequence = 0;
  let renewedAt = 0;
  let outstanding = 0;

  function stop(code) {
    stopped ??= code;
    return fail(stopped);
  }

  function remaining() {
    const elapsed = now() - renewedAt;
    return elapsed >= 0 && elapsed < leaseMs ? leaseMs - elapsed : 0;
  }

  function budget() {
    const ms = remaining();
    if (stopped || !ms) throw stop("LEASE_EXPIRED");
    return ms;
  }

  function requireLive() {
    if (stopped) throw fail("STOPPED");
    if (!view) throw fail("NOT_CLAIMED");
    budget();
  }

  // Race the old deadline. A late reply cannot retroactively renew a lease.
  async function bounded(work) {
    const ms = budget();
    let timer;
    try {
      const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => reject(stop("LEASE_EXPIRED")), Math.ceil(ms));
      });
      return await Promise.race([work(), timeout]);
    } finally {
      clearTimeout(timer);
      budget();
    }
  }

  async function call(field, variables) {
    let data;
    try {
      data = structuredClone(await bounded(() => execute(OPERATIONS[field], variables)));
    } catch {
      throw stop("TRANSPORT_FAILED");
    }
    if (data !== null && typeof data === "object" && "errors" in data) throw stop("TRANSPORT_FAILED");
    if (!exact(data, ["integration"]) || !exact(data.integration, [field])) throw stop("RESPONSE_MISMATCH");
    return data.integration[field];
  }

  function accept(next, generation, startedAt, report) {
    budget();
    if (!validView(next, fingerprint) || next.generation !== generation ||
      next.version < (view?.version ?? 0) || (uncertain && !next.unknown) ||
      !consistent(view, next, report)) throw stop("RESPONSE_MISMATCH");
    Object.freeze(next.enabled);
    Object.freeze(next.command);
    view = Object.freeze(next);
    uncertain ||= view.unknown;
    renewedAt = startedAt;
    return view;
  }

  async function exclusive(work) {
    if (busy) throw fail("BUSY");
    busy = true;
    try {
      return await work();
    } finally {
      busy = false;
    }
  }

  function session() {
    if (sequence === INT_MAX) throw stop("SEQUENCE_EXHAUSTED");
    return { fingerprint, workerId, generation: view.generation, sequence: ++sequence };
  }

  async function poll() {
    requireLive();
    const startedAt = now();
    return accept(await call("pollRuntime", { input: session() }), view.generation, startedAt);
  }

  async function report(raw, usage) {
    requireLive();
    let row;
    try {
      row = structuredClone(raw);
    } catch {
      throw fail("INVALID_REPORT");
    }
    if (!validReport(row, view, uncertain)) throw fail("INVALID_REPORT");
    const { observed, inFlight, ack } = row;
    const streams = row.streams.map(({ stream, result, changed, backlog }) => ({ stream, result, changed, backlog }));
    if (observed === "UNKNOWN") uncertain = true;
    const startedAt = now();
    const input = { ...session(), version: view.version, observed, inFlight, ack, streams };
    if (usage?.length) input.usage = usage;
    const next = accept(await call("reportRuntime", { input }), view.generation, startedAt, row);
    outstanding = inFlight;
    return next;
  }

  async function pass(check, options) {
    const start = await poll();
    requireLive();
    const heartbeat = (observed, inFlight = 0) => report({ observed, inFlight, ack: false, streams: [] });
    if (uncertain) return heartbeat("UNKNOWN", outstanding);
    if (outstanding) return heartbeat(start.desired === "PAUSED" ? "DRAINING" : "RUNNING", outstanding);
    if (start.desired === "PAUSED")
      return report({ observed: "PAUSED", inFlight: 0, ack: start.command?.action === "PAUSE", streams: [] });

    if (options.controlOnly) return heartbeat("RUNNING");
    const streams = [];
    const usage = [];
    const probe = start.enabled.includes(options.probe) ? options.probe : null;
    const order = ["ORDERS", "INVENTORY", "PAYMENTS", "REFUNDS", "LISTINGS", "PRODUCTS"];
    const offset = order.indexOf(options.resumeAfter) + 1;
    const enabled = probe ? [probe] : options.priority
      ? [...order.slice(offset), ...order.slice(0, offset)].filter(stream => start.enabled.includes(stream))
      : start.enabled;
    for (const stream of enabled) {
      // Persist intent before dispatch so a crash leaves a durable quarantine fence.
      await heartbeat("RUNNING", 1);
      requireLive();
      if (uncertain) return heartbeat("UNKNOWN", outstanding);
      let result;
      const operationId = meterUsage ? randomUUID() : null;
      const started = meterUsage ? now() : 0;
      try {
        try {
          // gate() lets a long check re-read the session before each irreversible step.
          const gate = async () => {
            requireLive();
            const current = await poll();
            return current.desired === "RUNNING" && !uncertain && current.enabled.includes(stream);
          };
          result = await bounded(() => check(stream, gate));
        } finally {
          if (operationId) {
            const workerMs = Math.round(now() - started);
            if (counter(workerMs)) usage.push({ operationId, attempt: 1, stream, workerMs });
          }
        }
      } catch {
        uncertain = true;
        if (stopped) throw fail(stopped);
        return report({ observed: "UNKNOWN", inFlight: 1, ack: false, streams }, usage);
      }
      requireLive();
      const sample = sampleOf(stream, result);
      if (!sample) {
        uncertain = true;
        await report({ observed: "UNKNOWN", inFlight: 1, ack: false, streams }, usage);
        throw fail("INVALID_REPORT");
      }
      streams.push(sample);
      await poll();
      requireLive();
      if (uncertain) return heartbeat("UNKNOWN", outstanding);
      if (view.version !== start.version) {
        // A new sync requires its own pass. Only its predecessor's costs
        // travel here. PAUSE may already have removed the stream grants.
        if (view.command?.action === "SYNC_NOW" && usage.length)
          return report({ observed: "RUNNING", inFlight: 0, ack: false, streams: [] }, usage);
        return heartbeat(view.desired);
      }
      if (streams.length < start.enabled.length && (probe || options.halt?.() ||
          (options.stopOnRateLimit && sample.result === "RATE_LIMITED") ||
          (options.priority && sample.result === "UNAVAILABLE")))
        return report({ observed: "RUNNING", inFlight: 0, ack: false, streams }, usage);
    }
    return report({ observed: "RUNNING", inFlight: 0, ack: start.command !== null, streams }, usage);
  }

  return {
    workerId,
    claim: () => exclusive(async () => {
      if (stopped) throw fail("STOPPED");
      if (view) throw fail("ALREADY_CLAIMED");
      renewedAt = now();
      const expectedGeneration = await call("runtimeGeneration", { fingerprint });
      if (!claimableGeneration(expectedGeneration)) throw stop("RESPONSE_MISMATCH");
      const startedAt = now();
      const next = await call("claimRuntime", { input: { fingerprint, workerId, expectedGeneration } });
      return accept(next, expectedGeneration + 1, startedAt);
    }),
    poll: () => exclusive(poll),
    report: (row) => exclusive(() => report(row)),
    runOnce: (check, options = {}) => exclusive(() => pass(check, options)),
    state() {
      if (view && !stopped && !remaining()) stop("LEASE_EXPIRED");
      const open = view !== null && !stopped && !busy && view.desired === "RUNNING" && !uncertain;
      return { workerId, stopped, uncertain, view, intake: open ? [...view.enabled] : [] };
    },
  };
}

function sampleOf(stream, result) {
  try {
    if (!exact(result, ["backlog", "changed", "result"])) return null;
    const sample = { ...result, stream };
    return validSample(sample, [stream]) ? sample : null;
  } catch {
    return null;
  }
}

// check(stream) returns { result, changed, backlog }. A throw means unknown outcome.
export function runOnce(worker, check) {
  return worker.runOnce(check);
}
