import { simulate } from "./engine.mjs";
import { measure } from "./metrics.mjs";
import { NEGATIVE_CONTROLS, verifyRun } from "./oracle.mjs";
import { BANNER, CHANNELS, FAULTS, LAYOUTS, MODES } from "./params.mjs";

export function runCell(config, { samples = true } = {}) {
  const run = simulate(config);
  const verdict = verifyRun(run);
  return { run, verdict, record: measure(run, verdict, { samples }) };
}

const count = (value, name, min) => {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min) throw new Error(`BAD_${name} ${value}`);
  return value;
};

// Without a layout the control org runs once per mode, fault and seed: it does
// not depend on the size or on the neighbor. Counts and seeds are whole numbers
// (NaN, fractions and negatives are refused), and the seeds of one variant are distinct.
export function* cells({ modes = MODES, faults = FAULTS, layouts = LAYOUTS, sizes, seeds, seed0 = 1, neighbor = "normal", model }) {
  count(seeds, "SEEDS", 1);
  count(seed0, "SEED0", 0);
  if (seed0 + seeds - 1 > 0xffffffff) throw new Error("BAD_SEED range");
  for (const size of sizes ?? []) count(size, "SIZE", 1);
  if (!sizes?.length && layouts.some((layout) => layout !== "control")) throw new Error("BAD_SIZE none given");
  for (const mode of modes) for (const fault of faults) for (const layout of layouts) {
    for (const size of layout === "control" ? [null] : sizes) {
      for (let n = 0; n < seeds; n++) yield { seed: seed0 + n, mode, fault, layout, size, neighbor, ...(model ? { model } : {}) };
    }
  }
}

// A zero in the oracle means nothing unless it also sees planted faults. The run
// that carries them must itself be clean, expose every fault, and offer something
// to corrupt for each control: a control that cannot be planted throws.
const SELF = { controlSkus: 100, salesPerSkuDay: 8, stockMean: 1, killRate: 0.1, timeoutApplied: 0.5, stormRate: 0.5 };
export function selfCheck(config) {
  const { run, verdict } = runCell({ seed: 1, mode: "DELTA", fault: "ALL", layout: "shared", size: 200, neighbor: "normal", ...config, model: { ...SELF, ...config?.model } });
  const clean = verdict.violations.length === 0;
  return { clean, violations: verdict.violations, controls: Object.entries(NEGATIVE_CONTROLS).map(([name, { expect, plant }]) => {
    const codes = verifyRun(plant(run)).violations.map((v) => v.code);
    return { name, expect, found: codes, detected: expect.every((code) => codes.includes(code)) };
  }) };
}

// Events for a separate replay: everything needed to rebuild the run and its
// verdict without the generator. Order by simulation time, then emission.
const typed = (key, value) => (ArrayBuffer.isView(value) ? Array.from(value) : value);
export const exportEvents = (run, label) => run.trace
  .map((event, n) => ({ n, event }))
  .sort((a, b) => (a.event.t ?? 0) - (b.event.t ?? 0) || a.n - b.n)
  .map(({ n, event }) => JSON.stringify({ run: label, i: n, ...event }, typed))
  .join("\n") + "\n";

// The reverse: a run rebuilt from the exported lines alone. It carries the initial
// state of every org (INIT), the connector's final claims (CLAIMS), the final scan
// (SCAN) and the end (END), so oracle and metrics give the same answer as on the
// original run.
export function replayRun(text) {
  const lines = text.trim().split("\n").map((line) => JSON.parse(line)).sort((a, b) => a.t - b.t || a.i - b.i);
  const run = { trace: [], orgs: [] };
  const byOrg = new Map();
  const org = (id) => { if (!byOrg.has(id)) { byOrg.set(id, { id, sc: null, claims: null, scan: [null, null] }); run.orgs.push(byOrg.get(id)); } return byOrg.get(id); };
  for (const { run: _label, i: _index, ...event } of lines) {
    if (event.k === "RUN") Object.assign(run, { config: event.config, model: event.model, horizonMs: event.horizonMs });
    else if (event.k === "INIT") {
      const sc = { id: event.org, skus: event.skus, mode: event.mode, horizonMs: event.horizonMs, drifted: event.drifted, restocks: event.restocks,
        stock0: Int32Array.from(event.stock0), zeroMode: Uint8Array.from(event.zeroMode),
        listed0: event.listed0.map((a) => Int32Array.from(a)), active0: event.active0.map((a) => Uint8Array.from(a)) };
      org(event.org).sc = sc;
    } else if (event.k === "CLAIMS") org(event.org).claims = { ledger: Int32Array.from(event.ledger), meterUnits: event.meterUnits, interventions: event.interventions, converged: event.converged, stats: event.stats };
    else if (event.k === "SCAN") org(event.org).scan[CHANNELS.indexOf(event.ch)] = { qty: Int32Array.from(event.qty), active: Uint8Array.from(event.active) };
    else if (event.k === "END") Object.assign(run, { simEndMs: event.t, converged: event.converged });
    run.trace.push(event);
  }
  return run;
}

const median = (sorted) => sorted[Math.floor((sorted.length - 1) / 2)];

// Distribution-free interval for the median (order statistics, about 95%).
export function medianInterval(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const n = sorted.length;
  if (n === 0) return null;
  const span = 1.96 * Math.sqrt(n);
  const lo = Math.max(1, Math.floor((n - span) / 2));
  const hi = Math.min(n, Math.ceil(1 + (n + span) / 2));
  return { n, median: median(sorted), lo: sorted[lo - 1], hi: sorted[hi - 1], min: sorted[0], max: sorted[n - 1] };
}

const PROPOSAL = "proposal, not an SLO";
const TRACKED = {
  zeroQtyMs: (o) => o.p95.zeroQtyMs, zeroEndMs: (o) => o.p95.zeroEndMs,
  orderMs: (o) => o.p95.orderMs, blockMs: (o) => o.p95.blockMs,
};
const COST = {
  logicalOps: (o) => o.units.logicalOps, attempts: (o) => o.units.attempts, commits: (o) => o.units.commits,
  rows: (o) => o.units.rows, controlReads: (o) => o.units.controlZeroReads + o.units.controlScanPages,
  interventions: (o) => o.interventions.total, fullPassReadMs: (o) => o.fullPassReadMs,
  emptyPolls: (o) => o.units.emptyPolls, readbacks: (o) => o.queue.readbacks, answersLost: (o) => o.units.answersLost,
};

// Per variant and org: p95 of each seed, then the spread over seeds. Pooled
// percentiles over raw samples are left to the consumer of the records.
export function aggregate(records, { margin = 1.5 } = {}) {
  // A threshold is only meaningful over clean runs of one model, one seed once per variant.
  if (records.some((rec) => !rec.verdict.ok)) throw new Error("FAILED_RUN a failed run cannot enter a threshold");
  if (new Set(records.map((rec) => JSON.stringify(rec.config.model))).size > 1) throw new Error("MIXED_MODELS records come from different parameter sets");
  const seen = new Set();
  for (const { config: c } of records) {
    if (count(c.seed, "SEED", 0) > 0xffffffff) throw new Error("BAD_SEED range");
    const id = JSON.stringify([c.mode, c.fault ?? "CLEAN", c.layout ?? "shared", c.size, c.neighbor ?? "normal", c.seed]);
    if (seen.has(id)) throw new Error(`DUPLICATE_SEED ${c.seed} in ${c.mode} ${c.fault} ${c.layout} ${c.size}`);
    seen.add(id);
  }
  const groups = new Map();
  for (const rec of records) for (const [org, data] of Object.entries(rec.orgs)) {
    const { mode, fault, layout, size, neighbor } = rec.config;
    const key = JSON.stringify({ mode, fault, layout, size, neighbor, org });
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push({ seed: rec.config.seed, data, ok: rec.verdict.ok, exposure: rec.exposure, sim: rec.sim });
  }
  const rows = [...groups].map(([key, list]) => {
    const row = { ...JSON.parse(key), seeds: list.length, violations: list.filter((x) => !x.ok).length, p95: {}, cost: {} };
    // What the fault did, at the least exposed seed: a zero here would be a pass by nonexposure.
    row.exposureMin = Object.fromEntries(["storm", "outage", "quota", "kills", "restarts", "lostAnswers"].map((name) => [name, Math.min(...list.map((x) => x.exposure[name]))]));
    row.drainMs = medianInterval(list.map((x) => x.sim.drainMs));
    for (const [name, pick] of Object.entries(TRACKED)) {
      const per = list.map((x) => pick(x.data)).filter((s) => s.n > 0);
      const interval = medianInterval(per.map((s) => s.p95));
      row.p95[name] = interval && { ...interval, samplesPerSeed: medianInterval(per.map((s) => s.n)).median, proposal: Math.ceil(interval.hi * margin), proposalNote: PROPOSAL };
    }
    for (const [name, pick] of Object.entries(COST)) {
      const values = list.map((x) => pick(x.data)).filter((v) => v !== null && v !== undefined);
      row.cost[name] = medianInterval(values);
    }
    return row;
  });
  return { banner: BANNER, margin, rows, isolation: isolation(records, margin) };
}

// Control org alone against the same control org beside a neighbor. Same seed,
// same control catalog and traffic. Compared per seed, then over seeds.
function isolation(records, margin) {
  const alone = new Map();
  for (const rec of records) if (rec.config.layout === "control") alone.set(`${rec.config.mode}|${rec.config.fault}|${rec.config.seed}`, rec.orgs.control);
  const groups = new Map();
  for (const rec of records) {
    const base = rec.config.layout === "shared" && alone.get(`${rec.config.mode}|${rec.config.fault}|${rec.config.seed}`);
    if (!base) continue;
    const { mode, fault, size, neighbor } = rec.config;
    const key = JSON.stringify({ mode, fault, size, neighbor });
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push([base, rec.orgs.control]);
  }
  return [...groups].map(([key, pairs]) => {
    const out = { ...JSON.parse(key), seeds: pairs.length, ratio: {} };
    for (const [name, pick] of Object.entries(TRACKED)) {
      const ratios = pairs.map(([a, b]) => [pick(a), pick(b)]).filter(([a, b]) => a.n > 0 && b.n > 0 && a.p95 > 0).map(([a, b]) => b.p95 / a.p95);
      const interval = medianInterval(ratios);
      out.ratio[name] = interval && { ...interval, proposal: Math.ceil(interval.hi * margin * 100) / 100, proposalNote: PROPOSAL };
    }
    return out;
  });
}
