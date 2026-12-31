import { createRuntimeWorker } from "../../runtime/index.mjs";
import { isOutcomeUnknown } from "./config.mjs";

// Runtime v1 control for the reference connector. It adds no permission: a
// paused, unknown or stopped session runs nothing, and RUNNING still leaves
// every write to the checks inside connector.sync().
export const LIFECYCLE_STREAMS = Object.freeze(["LISTINGS"]);
const FAILURES = {
  FORBIDDEN: "AUTH_FAILED",
  STOCK_DENIED: "AUTH_FAILED",
  ACCESS_DENIED: "AUTH_FAILED",
  STALE_PLAN: "INVALID_DATA",
  UNAUTHENTICATED: "AUTH_FAILED",
  UNAUTHORIZED: "AUTH_FAILED",
  RATE_LIMITED: "RATE_LIMITED",
  UNAVAILABLE: "UNAVAILABLE",
  INVALID_INPUT: "INVALID_DATA",
  BAD_USER_INPUT: "INVALID_DATA",
};
const unknown = () => Object.assign(new Error("OUTCOME_UNKNOWN"), { code: "OUTCOME_UNKNOWN" });
const failed = (result) => ({ result, changed: false, backlog: null });

// session is { execute, fingerprint, workerId?, now?, leaseMs? } of createRuntimeWorker.
export function createLifecycle({ connector, ...session }) {
  if (connector.fingerprint !== undefined && connector.fingerprint !== session.fingerprint)
    throw Object.assign(new Error("FINGERPRINT_MISMATCH"), { code: "FINGERPRINT_MISMATCH" });
  const worker = createRuntimeWorker(session);
  const { now = () => performance.now(), leaseMs = 60_000 } = session;
  // One turn at a time: a second turn must not read back or report beside the first.
  let tail = Promise.resolve();
  const serial = (work) => {
    const next = tail.then(work);
    tail = next.catch(() => {});
    return next;
  };

  // A sample is a failure or a success. Anything unsettled is neither, so it throws and the runtime reports UNKNOWN.
  // gate() re-reads the session. It is asked before every claim and every write,
  // so a lost lease or a PAUSE ends the scan instead of finishing the batch.
  async function check(stream, gate) {
    if (!LIFECYCLE_STREAMS.includes(stream)) return failed("FAILED");
    if (connector.unresolved().length) throw unknown();
    let summary;
    let lost = null;
    const live = gate && (async () => {
      try {
        return await gate();
      } catch (error) {
        lost = error;
        throw error;
      }
    });
    try {
      summary = await connector.sync({ live, stopOnUnknown: true });
    } catch (error) {
      // The session is gone: nothing may be reported as a sample.
      if (lost) throw lost;
      // Even a clear refusal can belong to a read after an unsettled write.
      if (connector.unresolved().length || connector.inFlight()) throw unknown();
      if (!isOutcomeUnknown(error)) return failed(FAILURES[error.code] ?? "FAILED");
      return failed("UNAVAILABLE");
    }
    if (summary.needsOperator.length && connector.unresolved().length) throw unknown();
    const { announced, categories, schemas, commands } = summary;
    const inFlight = connector.inFlight();
    if (inFlight) {
      // PAUSE can park a claim before dispatch. The runtime drops this
      // interrupted sample and acknowledges the pause on its next turn.
      const paused = worker.state().view.command?.action === "PAUSE";
      const waiting = connector.waiting?.();
      if (waiting === "RECEIPT") return { result: "UNAVAILABLE", changed: false, backlog: inFlight };
      if (!paused || waiting !== "DISPATCH") throw unknown();
      return failed("FAILED");
    }
    // A refused command is still queued: it is a failed sample, never a change.
    const refused = commands.find(({ state }) => state === "REFUSED");
    if (refused) return failed(FAILURES[refused.reason] ?? "FAILED");
    return { result: "SUCCESS", changed: announced || categories || schemas > 0 || commands.length > 0, backlog: null };
  }

  // Readback only: ask Cmssy what the operator decided. Nothing is dispatched and UNKNOWN is not cleared.
  // Reads stop at the lease, less a quarter kept for the report. What was not read stays open.
  async function within(work, ms) {
    let timer;
    try {
      return await Promise.race([work, new Promise((resolve) => { timer = setTimeout(resolve, Math.ceil(ms), "UNKNOWN"); })]);
    } finally {
      clearTimeout(timer);
    }
  }

  // Timing out a transport does not cancel it. A late read holds this
  // slot until it returns, but loses permission to update the journal.
  let reading = false;
  async function readback(current) {
    if (reading) return null;
    reading = true;
    try {
      let open = 0;
      for (const commandId of await connector.pending()) {
        if (!current()) return null;
        const decided = await connector.refreshDecision(commandId, current).catch(() => "UNKNOWN");
        if (!["SUCCEEDED", "REJECTED", "NOT_CLAIMED"].includes(decided)) open += 1;
      }
      return open;
    } finally {
      reading = false;
    }
  }

  async function recover(startedAt) {
    const until = startedAt + leaseMs - leaseMs / 4;
    const left = until - now();
    let active = true;
    const current = () => active && now() < until && !worker.state().stopped;
    const result = left > 0 && await within(readback(current).catch(() => null), left);
    const open = Number.isSafeInteger(result) && current() ? result : 1;
    active = false;
    return worker.report({ observed: "UNKNOWN", inFlight: open, ack: open === 0, streams: [] });
  }

  return {
    claim: () => worker.claim(),
    turn: () => serial(async () => {
      const startedAt = now();
      const view = await worker.runOnce(check);
      return view.command?.action === "RECOVER" ? recover(startedAt) : view;
    }),
    status() {
      const { stopped, uncertain, view, intake } = worker.state();
      return {
        claimed: view !== null,
        stopped,
        desired: view?.desired ?? null,
        command: view?.command?.action ?? null,
        unknown: uncertain,
        intake,
        unresolved: connector.unresolved().length,
      };
    },
  };
}
