import { stream } from "./rng.mjs";

const DAY = 86_400_000;
export const horizonOf = (mode, model) => (mode === "FULL" ? model.fullHorizonMs : model.deltaHorizonMs);

// One org from a seed: catalog, customer purchase attempts and source restocks.
// An attempt succeeds only if the channel then lists enough stock, so the
// realized order stream depends on how fast the connector keeps channels honest.
export function makeOrg({ id, seed, skus, mode, activity = 1 }, model) {
  const r = stream(seed, `${id}:scenario`);
  const horizonMs = horizonOf(mode, model);
  const stock0 = new Int32Array(skus);
  const zeroMode = new Uint8Array(skus); // 0 = quantity 0, 1 = end the listing
  for (let i = 0; i < skus; i++) {
    stock0[i] = 1 + Math.min(model.stockMax - 1, Math.floor(-Math.log(1 - r()) * model.stockMean));
    zeroMode[i] = r() < 0.5 ? 0 : 1;
  }
  const listed0 = [Int32Array.from(stock0), Int32Array.from(stock0)];
  const active0 = [new Uint8Array(skus).fill(1), new Uint8Array(skus).fill(1)];
  let drifted = 0;
  if (mode === "FULL") {
    for (let c = 0; c < 2; c++) {
      for (let i = 0; i < skus; i++) {
        if (r() >= model.driftRate) continue;
        const kind = Math.floor(r() * 4);
        drifted++;
        if (kind === 0) listed0[c][i] = 0; // stale zero
        else if (kind === 1) listed0[c][i] = stock0[i] + 1 + Math.floor(r() * 3); // overstated
        else if (kind === 2) listed0[c][i] = Math.max(0, stock0[i] - 1); // understated
        else active0[c][i] = 0; // listing ended
      }
    }
  }
  const hot = Math.max(1, Math.floor(skus * model.hotFraction));
  const pick = () => (r() < model.hotShare ? Math.floor(r() * hot) : Math.floor(r() * skus));
  const count = (rate) => Math.round(skus * rate * activity * horizonMs / DAY);
  const attempts = Array.from({ length: count(model.salesPerSkuDay) }, () => ({
    t: Math.floor(r() * horizonMs), sku: pick(), ch: r() < 0.5 ? 0 : 1,
    qty: r() < 0.8 ? 1 : r() < 0.75 ? 2 : 3,
  })).sort((a, b) => a.t - b.t);
  attempts.forEach((a, n) => { a.id = `${id}:o${n}`; });
  const restocks = Array.from({ length: count(model.restocksPerSkuDay) }, () => ({
    t: Math.floor(r() * horizonMs), sku: pick(), qty: 1 + Math.floor(r() * 8),
  })).sort((a, b) => a.t - b.t);
  restocks.forEach((a, n) => { a.id = `${id}:r${n}`; });
  const trafficEndMs = Math.max(0, attempts.at(-1)?.t ?? 0, restocks.at(-1)?.t ?? 0);
  return { id, skus, mode, horizonMs, stock0, zeroMode, listed0, active0, drifted, attempts, restocks, trafficEndMs };
}

// Faults hit the main org's channel A only. Process faults (kill, restart) are
// global. Times come from the run seed alone, so every layout sees the same plan.
export function faultPlan(fault, seed, mode, model) {
  const r = stream(seed, "faults");
  const horizon = horizonOf(mode, model);
  const length = Math.floor(horizon * model.faultFraction);
  const all = fault === "ALL";
  const first = Math.floor(r() * model.faultStartMs[mode]);
  // Under ALL the three provider faults run one after another: an outage that
  // overlapped the storm or the quota would hide them (a refusal has one cause).
  const span = (slot) => { const start = first + (all ? slot * length : 0); return { start, end: start + length }; };
  const plan = { channel: 0, restarts: [], killRate: 0 };
  if (all || fault === "RATE_LIMIT") plan.storm = { ...span(0), rate: model.stormRate };
  if (all || fault === "OUTAGE") plan.outage = span(1);
  if (all || fault === "QUOTA") plan.quota = { ...span(2), low: model.lowQuota };
  if (all || fault === "KILL") plan.killRate = model.killRate;
  if (all || fault === "RESTART") {
    plan.restarts = Array.from({ length: model.restarts }, () => 10_000 + Math.floor(r() * model.faultStartMs[mode])).sort((a, b) => a - b);
  }
  return plan;
}
