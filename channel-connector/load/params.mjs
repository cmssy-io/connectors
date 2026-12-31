import { LEASE_MS, RESULTS } from "../../runtime/index.mjs";

export const BANNER = "SYNTHETIC / offline model / unconfirmed. Not a price list, SLO or guarantee.";
export const CHANNELS = Object.freeze(["A", "B"]);
export const MODES = Object.freeze(["FULL", "DELTA"]);
export const FAULTS = Object.freeze(["CLEAN", "RATE_LIMIT", "OUTAGE", "QUOTA", "KILL", "RESTART", "ALL"]);
export const LAYOUTS = Object.freeze(["main", "control", "shared"]);
export const NEIGHBORS = Object.freeze(["idle", "normal", "noisy"]);
export const OUTCOMES = RESULTS;

// Scheduling policy mirrored from progress/src/schedule.mjs and priority.mjs,
// which need MongoDB and cannot run here. load.test.mjs fails if the source drifts.
export const POLICY = Object.freeze({
  orderIntervalMs: 15_000, // ORDER_INTERVAL
  fullIntervalMs: 3_600_000, // FULL_INTERVAL, unused: DELTA runs no scheduled full pass
  leaseMs: LEASE_MS, // CLAIM_MS = runtime LEASE_MS
  backoffBaseMs: 2_000,
  backoffCapMs: 300_000,
  backoffMaxExp: 8,
  pageSize: 50, // `limit: 50` in schedule.mjs
  breakerFailures: 2, // `row.failures >= 2`: the third failed turn in a row ...
  breakerMs: 60_000, // ... waits at least this long, counted from the response
});

export const PARAM_LABEL = "SYNTHETIC placeholders chosen by the harness author. Not a fact about any marketplace, vendor or hosting plan.";

// MODEL PARAMETERS. ALL SYNTHETIC. Every value below is a placeholder chosen by
// the author of this harness. None is a fact about any marketplace, vendor or
// hosting plan. Override per run with --param key=value; the record stores what
// was used.
export const MODEL = Object.freeze({
  // capacity
  workers: 2, // shared worker pool, deliberately scarce: 4 bindings compete for 2 workers
  requestMs: 250, // mean service time of one API request, jittered 0.5x-1.5x
  commitMs: 5, // one durable journal commit
  pageSize: POLICY.pageSize, // offers or events per read page
  queueCap: 1000, // bounded rank-1 write queue per org; zero-writes bypass it
  // provider limits, per org and channel
  quota: 600, // accepted requests per window
  windowMs: 60_000,
  lowQuota: 2, // quota while a QUOTA fault is active: below the 4 polls a minute, so it is exhausted in DELTA too
  orderOverlap: 3, // at-least-once feed: events re-sent on the next page
  // independent reader
  controlReadMs: 1_000, // cadence of the independent availability read
  controlReadCostMs: 200, // time one independent read takes; counted into the zeroing time
  finalObserveMs: 5_000, // bounded window after the end of the run in which reads still count
  // traffic
  salesPerSkuDay: 0.3,
  restocksPerSkuDay: 0.1,
  hotFraction: 0.05, // share of SKUs that is hot
  hotShare: 0.5, // share of traffic that lands on the hot SKUs
  stockMean: 2,
  stockMax: 20,
  driftRate: 0.02, // FULL: offers that differ from the source at the start
  noisy: 4, // activity multiplier of a noisy neighbor
  controlSkus: 2_000, // catalog of the control org
  // horizons
  fullHorizonMs: 7_200_000,
  deltaHorizonMs: 86_400_000,
  maxExtraMs: 21_600_000, // after the last event; unconverged beyond it
  // faults
  faultFraction: 0.1, // fault length as a share of the horizon
  faultStartMs: { FULL: 300_000, DELTA: 43_200_000 }, // latest start
  stormRate: 0.2, // share of requests refused during a 429 storm
  timeoutApplied: 0.3, // outage: request applied but the answer is lost
  killRate: 0.03, // share of turns killed
  restarts: 3, // whole-process restarts
  restartDownMs: 30_000,
  workerRestartMs: 5_000,
});

const INTEGERS = ["workers", "pageSize", "queueCap", "orderOverlap", "stockMax", "controlSkus", "restarts", "windowMs", "controlReadMs", "quota", "lowQuota"];

export function resolveModel(overrides = {}) {
  const model = { ...MODEL, ...overrides };
  for (const [key, value] of Object.entries(model)) {
    if (!(key in MODEL)) throw new Error(`UNKNOWN_PARAM ${key}`);
    if (typeof MODEL[key] === "number" && !(Number.isFinite(value) && value >= 0)) throw new Error(`BAD_PARAM ${key}`);
    if (INTEGERS.includes(key) && !Number.isInteger(value)) throw new Error(`BAD_PARAM ${key} must be an integer`);
  }
  if (model.queueCap < model.pageSize || model.workers < 1 || model.pageSize < 1) throw new Error("BAD_PARAM capacity");
  // A feed that re-sends as much as one page never moves on.
  if (model.pageSize <= model.orderOverlap) throw new Error("BAD_PARAM pageSize must exceed orderOverlap");
  if (model.windowMs < 1 || model.controlReadMs < 1 || model.quota < 1) throw new Error("BAD_PARAM window, read cadence or quota");
  return model;
}
