import { createConnector } from "./connector.mjs";
import { CHANNELS, FAULTS, LAYOUTS, MODES, NEIGHBORS, POLICY, resolveModel } from "./params.mjs";
import { createReceiver } from "./receiver.mjs";
import { stream } from "./rng.mjs";
import { faultPlan, horizonOf, makeOrg } from "./scenario.mjs";

const FATES = ["BEFORE_SEND", "AFTER_SEND", "AFTER_COMMIT"];
// Order of events that share a millisecond: a restart first, then customers (so a
// read at that millisecond sees them), then requests arriving, then commits.
const PRI = { RESTART: 0, SALE: 1, SEND: 2, COMMIT: 3 };

// The binding served longest ago goes first, then by name (progress/src/schedule.mjs).
export const fairest = (a, b) => a.row.lastTurn - b.row.lastTurn || (a.name < b.name ? -1 : 1);

// Time-ordered queue of everything that happens between two dispatches.
export function createQueue() {
  const heap = [];
  let n = 0;
  const before = (a, b) => a.t - b.t || a.pri - b.pri || a.n - b.n;
  return {
    push(t, pri, fn) {
      const item = { t, pri, n: n++, fn };
      let i = heap.push(item) - 1;
      while (i > 0) {
        const parent = (i - 1) >> 1;
        if (before(heap[parent], item) <= 0) break;
        heap[i] = heap[parent];
        i = parent;
      }
      heap[i] = item;
    },
    peek: () => (heap.length ? heap[0].t : Infinity),
    // Runs every event due at `t` or earlier, in order. Returns the time of the last one.
    runUntil(t) {
      let last_t = -1;
      while (heap.length && heap[0].t <= t) {
        const top = heap[0];
        last_t = top.t;
        const last = heap.pop();
        if (heap.length) {
          let i = 0;
          for (;;) {
            let child = 2 * i + 1;
            if (child >= heap.length) break;
            if (child + 1 < heap.length && before(heap[child + 1], heap[child]) < 0) child++;
            if (before(last, heap[child]) <= 0) break;
            heap[i] = heap[child];
            i = child;
          }
          heap[i] = last;
        }
        top.fn();
      }
      return last_t;
    },
  };
}

export function checkConfig({ seed, mode, fault = "CLEAN", layout = "shared", size, neighbor = "normal" }) {
  if (!Number.isSafeInteger(seed) || seed < 0 || seed > 0xffffffff) throw new Error(`BAD_SEED ${seed}`);
  if (!MODES.includes(mode)) throw new Error(`BAD_MODE ${mode}`);
  if (!FAULTS.includes(fault)) throw new Error(`BAD_FAULT ${fault}`);
  if (!LAYOUTS.includes(layout)) throw new Error(`BAD_LAYOUT ${layout}`);
  if (!NEIGHBORS.includes(neighbor)) throw new Error(`BAD_NEIGHBOR ${neighbor}`);
  if (layout !== "control" && !(Number.isSafeInteger(size) && size >= 1)) throw new Error(`BAD_SIZE ${size}`);
}

function buildOrg(spec, config, model, plan, emit, queue) {
  const sc = makeOrg({ ...spec, seed: config.seed, mode: config.mode }, model);
  const rx = [0, 1].map((c) => {
    const faulted = spec.id === "main" && c === plan.channel;
    const faults = faulted ? { storm: plan.storm, outage: plan.outage, quota: plan.quota } : {};
    return createReceiver({ org: spec.id, ch: c, sc, rng: stream(config.seed, `${spec.id}|${CHANNELS[c]}|rx`), model, faults, emit });
  });
  const rngs = [0, 1].map((c) => stream(config.seed, `${spec.id}|${CHANNELS[c]}|backoff`));
  const conn = createConnector({ sc, rx, rngs, model, emit });
  const bindings = [0, 1].map((c) => ({
    org: spec.id, c, conn, row: conn.rows[c], name: `${spec.id}|${CHANNELS[c]}`,
    svc: stream(config.seed, `${spec.id}|${CHANNELS[c]}|svc`), fate: stream(config.seed, `${spec.id}|${CHANNELS[c]}|fate`),
  }));
  // Customers buy at their own time, whatever the connector is doing.
  for (const a of sc.attempts) queue.push(a.t, PRI.SALE, () => rx[a.ch].purchase(a.t, a));
  emit({
    k: "INIT", t: 0, org: spec.id, mode: sc.mode, skus: sc.skus, horizonMs: sc.horizonMs, drifted: sc.drifted,
    stock0: sc.stock0, zeroMode: sc.zeroMode, listed0: sc.listed0, active0: sc.active0, restocks: sc.restocks,
  });
  return { id: spec.id, sc, rx, conn, bindings };
}

// Virtual-time simulation. No real clock, database or network. Same config,
// same trace. Returns the run for oracle.verifyRun and metrics.measure.
//
// A turn is three events on one timeline: the request arrives (the marketplace
// acts), the answer comes back, and the connector commits. The connector's state
// changes only at the commit. Bindings keep working in parallel meanwhile.
export function simulate(config) {
  checkConfig(config);
  const { seed, mode, fault = "CLEAN", layout = "shared", size, neighbor = "normal" } = config;
  const model = resolveModel(config.model);
  const trace = [];
  const emit = (event) => trace.push(event);
  const queue = createQueue();
  const plan = faultPlan(fault, seed, mode, model);
  const activity = { idle: 0, normal: 1, noisy: model.noisy }[neighbor];
  const horizon = horizonOf(mode, model);
  const specs = [];
  if (layout !== "control") specs.push({ id: "main", skus: size, activity });
  if (layout !== "main") specs.push({ id: "control", skus: model.controlSkus, activity: 1 });
  emit({ k: "RUN", t: 0, config: { seed, mode, fault, layout, size: size ?? null, neighbor }, model, horizonMs: horizon });
  const orgs = specs.map((spec) => buildOrg(spec, config, model, plan, emit, queue));
  const bindings = orgs.flatMap((o) => o.bindings);
  const free = new Array(model.workers).fill(0);
  const cap = horizon + model.maxExtraMs;
  let restartVersion = 0;
  let end = null;
  let t = 0;
  for (const at of plan.restarts) {
    queue.push(at, PRI.RESTART, () => {
      emit({ k: "RESTART", t: at });
      for (let j = 0; j < free.length; j++) free[j] = Math.max(free[j], at + model.restartDownMs);
      restartVersion++;
    });
  }
  for (;;) {
    const w = free.indexOf(Math.min(...free));
    t = free[w];
    if (t > cap) { t = cap; queue.runUntil(cap); break; }
    const version = restartVersion;
    queue.runUntil(t);
    if (version !== restartVersion) continue; // the pool went down: pick again
    // The run lasts the whole horizon, idle or not. After it, only the work still
    // owed (the drain) may run. Nothing new is started once the connector has
    // converged, but what is already on its way to a commit is let finish: the
    // run never ends before its latest commit.
    if (t >= horizon && orgs.every((o) => o.conn.converged())) {
      if (queue.peek() === Infinity) { end = t; break; }
      free[w] = Math.max(t + 1, queue.peek());
      continue;
    }
    const ready = [];
    for (const b of bindings) {
      if (b.row.leaseUntil > t || b.row.retryAt > t) continue;
      const work = b.conn.task(b.c, t);
      if (work) ready.push({ ...b, work });
    }
    if (ready.length === 0) {
      const wake = Math.min(...bindings.map((b) => b.conn.wakeAt(b.c)), queue.peek(), t < horizon ? horizon : Infinity);
      free[w] = Math.min(Math.max(t + 1, wake), cap + 1);
      continue;
    }
    const b = ready.reduce((x, y) => (fairest(x, y) <= 0 ? x : y));
    const { conn, c } = b;
    b.row.lastTurn = Math.max(t, b.row.lastTurn + 1);
    const service = Math.max(1, Math.round(model.requestMs * (0.5 + b.svc())));
    const tSend = t + Math.ceil(service / 2);
    const tReply = t + service;
    const tCommit = tReply + model.commitMs;
    let fate = "OK";
    const restart = plan.restarts.find((r) => r > t && r < tCommit);
    if (restart !== undefined) fate = restart <= tSend ? "BEFORE_SEND" : "AFTER_SEND";
    else if (tCommit >= t + POLICY.leaseMs) fate = "LEASE"; // the commit would land after the lease ran out
    else if (plan.killRate > 0 && b.fate() < plan.killRate) fate = FATES[Math.floor(b.fate() * FATES.length)];
    const turn = conn.begin(c, t, b.work);
    const kill = (at) => { conn.died(); emit({ k: "KILL", cause: restart === undefined ? "INJECTED" : "RESTART", t: at, org: b.org, ch: CHANNELS[c], fate }); };
    if (fate === "BEFORE_SEND") kill(t);
    else {
      queue.push(tSend, PRI.SEND, () => {
        conn.send(turn, tSend, fate === "AFTER_SEND" || fate === "LEASE");
        if (fate === "AFTER_SEND") kill(tSend);
      });
      if (fate === "OK" || fate === "AFTER_COMMIT") {
        queue.push(tCommit, PRI.COMMIT, () => {
          conn.commit(turn, tReply, tCommit, fate === "AFTER_COMMIT");
          if (fate === "AFTER_COMMIT") kill(tCommit);
        });
      } else if (fate === "LEASE") {
        queue.push(tCommit, PRI.COMMIT, () => conn.refused(turn, tCommit));
      }
    }
    const diedAt = fate === "AFTER_COMMIT" ? tCommit : fate === "AFTER_SEND" ? tSend : t;
    free[w] = fate === "OK" || fate === "LEASE" ? tCommit : (restart ?? diedAt) + model.workerRestartMs;
  }
  const scan = orgs.map((o) => o.rx.map((r) => r.snapshot())); // the independent full read of the whole set
  orgs.forEach((o, n) => {
    const claims = o.conn.claims();
    emit({ k: "CLAIMS", t, org: o.id, ledger: claims.ledger, meterUnits: claims.meterUnits, interventions: claims.interventions, converged: claims.converged, stats: claims.stats });
    o.rx.forEach((_, c) => emit({ k: "SCAN", t, org: o.id, ch: CHANNELS[c], qty: scan[n][c].qty, active: scan[n][c].active }));
  });
  emit({ k: "END", t, converged: end !== null, horizonMs: horizon });
  return {
    config: { ...config, seed, mode, fault, layout, size: size ?? null, neighbor, model: config.model ?? {} }, model, simEndMs: t, horizonMs: horizon, converged: end !== null, trace,
    orgs: orgs.map((o, n) => ({ id: o.id, sc: o.sc, claims: o.conn.claims(), scan: scan[n] })),
  };
}
