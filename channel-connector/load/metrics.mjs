import { BANNER, PARAM_LABEL } from "./params.mjs";

export const SCHEMA = "cmssy-load-run/1";

// Nearest rank: the smallest value with at least 95% of the sample at or below
// it. Integer arithmetic keeps the rank exact. Always reported with its count.
export function nearestRank(values, percent = 95) {
  const sorted = Float64Array.from(values).sort();
  const n = sorted.length;
  if (n === 0) return { n: 0, p95: null, max: null };
  return { n, p95: sorted[Math.floor((percent * n + 99) / 100) - 1], max: sorted[n - 1] };
}

function blocks(reqs) {
  const out = [];
  for (const ch of ["A", "B"]) {
    let open = null;
    for (const r of reqs) {
      if (r.ch !== ch || r.lost) continue; // an answer that never arrived proves nothing
      if (r.st === "SUCCESS") {
        if (open) out.push({ ...open, endMs: r.t, ms: r.t - open.startMs });
        open = null;
      } else if (!open) open = { ch, kind: r.st, startMs: r.t };
    }
    if (open) out.push({ ...open, endMs: null, ms: null });
  }
  return out;
}

const tally = (list, by) => list.reduce((acc, item) => ({ ...acc, [by(item)]: (acc[by(item)] ?? 0) + 1 }), {});

// All numbers derive from the trace, the scenario and the claims, so a replay
// of the exported events reproduces them. Simulation clock only.
export function measure(run, verdict, { samples = true } = {}) {
  const grouped = new Map();
  for (const e of run.trace) {
    if (e.org === undefined) continue;
    if (!grouped.has(e.org)) grouped.set(e.org, {});
    (grouped.get(e.org)[e.k] ??= []).push(e);
  }
  const orgs = {};
  for (const org of run.orgs) {
    const data = grouped.get(org.id) ?? {};
    const reqs = data.REQ ?? [];
    const soldAt = new Map((data.SALE ?? []).map((s) => [s.id, s.t]));
    const orderMs = (data.ALLOC ?? []).map((a) => a.t - soldAt.get(a.id));
    const found = verdict.episodes[org.id];
    const zeroMs = { QTY_ZERO: [], END_LISTING: [] };
    const zero = { QTY_ZERO: {}, END_LISTING: {} };
    for (const mode of Object.keys(zero)) {
      const of = found.filter((e) => e.mode === mode);
      zeroMs[mode] = of.filter((e) => e.outcome === "CONFIRMED").map((e) => e.ms);
      zero[mode] = { confirmed: zeroMs[mode].length, superseded: of.filter((e) => e.outcome === "SUPERSEDED").length, unconfirmed: of.filter((e) => e.outcome === "UNCONFIRMED").length };
    }
    const found2 = blocks(reqs);
    const commits = data.COMMIT ?? [];
    const pages = 2 * Math.ceil(org.sc.skus / run.model.pageSize);
    // A poll that returned nothing is still a poll: counted the same way in the
    // horizon and in the drain, by the requests themselves.
    const empty = (r) => r.op === "ORDERS" && r.st === "SUCCESS" && !r.lost && r.n === 0;
    const effects = new Set((data.EFFECT ?? []).map((e) => `${e.key}@${e.t}`));
    const part = (list) => ({ attempts: list.length, emptyPolls: list.filter(empty).length, polls: list.filter((r) => r.op === "ORDERS").length });
    orgs[org.id] = {
      skus: org.sc.skus, offers: 2 * org.sc.skus, drifted: org.sc.drifted,
      sales: soldAt.size, restocks: org.sc.restocks.length,
      p95: { zeroQtyMs: nearestRank(zeroMs.QTY_ZERO), zeroEndMs: nearestRank(zeroMs.END_LISTING), orderMs: nearestRank(orderMs), blockMs: nearestRank(found2.filter((b) => b.ms !== null).map((b) => b.ms)) },
      zero,
      blocks: { closed: found2.filter((b) => b.ms !== null).length, open: found2.filter((b) => b.ms === null).length },
      interventions: { total: org.claims.interventions.length, byReason: tally(org.claims.interventions, (i) => i.reason) },
      // Units for costing. Logical operations are unique per org; transport attempts
      // and control reads are separate counters.
      units: {
        logicalOps: org.claims.meterUnits,
        attempts: reqs.length,
        attemptsByOp: tally(reqs, (r) => r.op),
        attemptsByStatus: tally(reqs, (r) => (r.dup ? "DEDUPED" : r.st)),
        answersLost: reqs.filter((r) => r.lost).length,
        lostApplied: reqs.filter((r) => r.lost && effects.has(`${r.key}@${r.t}`)).length, // applied, no answer
        emptyPolls: reqs.filter(empty).length,
        horizon: part(reqs.filter((r) => r.t < run.horizonMs)),
        drain: part(reqs.filter((r) => r.t >= run.horizonMs)),
        kills: (data.KILL ?? []).length,
        commits: commits.length,
        rows: commits.reduce((sum, c) => sum + c.rows, 0),
        controlZeroReads: 2 * found.reduce((sum, e) => sum + e.reads, 0),
        controlScanPages: pages,
        controlScanOffers: 2 * org.sc.skus,
      },
      // FULL: simulated time at which the last page of both channels was read.
      fullPassReadMs: org.sc.mode === "FULL" && (data.IMPORT_DONE ?? []).length === 2
        ? Math.max(...data.IMPORT_DONE.map((e) => e.t)) : null,
      queue: { maxRank1: org.claims.stats.maxRank1, deferrals: org.claims.stats.deferrals, supersedes: org.claims.stats.supersedes, redelivered: org.claims.stats.redelivered, reviews: org.claims.stats.reviews, readbacks: org.claims.stats.readbacks },
      ...(samples ? { samples: { zeroMs, orderMs, blocks: found2, interventions: org.claims.interventions } } : {}),
    };
  }
  const { seed, mode, fault, layout, size, neighbor } = run.config;
  return {
    schema: SCHEMA, banner: BANNER,
    config: { seed, mode, fault, layout, size: size ?? null, neighbor, model: run.model, modelLabel: PARAM_LABEL },
    // The run lasts the whole horizon; whatever work was still owed after it is the drain.
    sim: { endMs: run.simEndMs, horizonMs: run.horizonMs, drainMs: Math.max(0, run.simEndMs - run.horizonMs), converged: run.converged },
    exposure: verdict.exposure,
    verdict: { ok: verdict.violations.length === 0, violations: verdict.violations },
    orgs,
  };
}
