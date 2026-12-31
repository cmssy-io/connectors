import { createConnector } from "./connector.mjs";
import { resolveModel } from "./params.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { aggregate, cells, runCell } from "./matrix.mjs";
import { verifyRun } from "./oracle.mjs";

const base = { mode: "FULL", layout: "main", fault: "CLEAN", seed: 1, size: 1 };
const noisy = () => runCell({ ...base, mode: "DELTA", fault: "KILL", size: 80,
  model: { deltaHorizonMs: 1200000, salesPerSkuDay: 140, killRate: 0.2, stockMean: 1 } });

test("a commit beyond the drain deadline cannot rescue the run", () => {
  const { verdict } = runCell({ ...base,
    model: { driftRate: 0, fullHorizonMs: 600, maxExtraMs: 0, workers: 1 } });
  assert.ok(verdict.violations.some(v => v.code === "UNCONVERGED"));
});

test("killing an in-flight turn at restart is not independent KILL coverage", () => {
  const { verdict } = runCell({ ...base, fault: "ALL", seed: 3, size: 100,
    model: { killRate: 0, requestMs: 2000 } });
  assert.ok(verdict.violations.some(v => v.code === "FAULT_UNEXPOSED" && v.detail.includes("kills")));
});

test("a worker cannot issue another request while recovering from death after dispatch", () => {
  const model = { workers: 1, requestMs: 24000, workerRestartMs: 5000, fullHorizonMs: 120000,
    killRate: 0.5, salesPerSkuDay: 0, restocksPerSkuDay: 0, controlSkus: 10 };
  const { run } = runCell({ ...base, layout: "shared", fault: "KILL", size: 10, model });
  const killed = run.trace.filter(e => e.k === "KILL" && e.fate === "AFTER_SEND");
  assert.ok(killed.length);
  for (const e of killed) {
    const next = run.trace.find(r => r.k === "REQ" && r.t > e.t);
    if (next) assert.ok(next.t >= e.t + model.workerRestartMs, JSON.stringify([e, next]));
  }
});

test("the 32-bit generator cannot contribute the same samples under aliased seeds", () => {
  const { record } = runCell(base);
  assert.throws(() => aggregate([record, { ...record, config: { ...record.config, seed: 2 ** 32 + 1 } }]), /BAD_SEED/);
  assert.throws(() => [...cells({ sizes: [1], seeds: 2, seed0: 2 ** 32 - 1 })], /BAD_SEED/);
  assert.throws(() => runCell({ ...base, seed: 2 ** 32 }), /BAD_SEED/);
});

test("a recovery read is transport work, not an additional billable operation", () => {
  const { run, record, verdict } = noisy();
  assert.deepEqual(verdict.violations, []);
  const requests = run.trace.filter(e => e.k === "REQ");
  const distinct = new Set(requests.filter(e => e.op !== "READBACK").map(e => e.key));
  assert.ok(requests.some(r => r.op === "READBACK"));
  const events = run.trace.filter(e => e.k === "RESTOCK" || e.k === "ALLOC");
  assert.equal(record.orgs.main.units.logicalOps, distinct.size + events.length);
});

test("restock identity alone is insufficient to validate the credited quantity", () => {
  const { run } = runCell({ ...base, size: 100, mode: "DELTA",
    model: { deltaHorizonMs: 1200000, restocksPerSkuDay: 100 } });
  const credit = run.trace.find(e => e.k === "RESTOCK");
  assert.ok(credit);
  credit.qty += 7;
  assert.ok(verifyRun(run).violations.some(v => v.code === "RESTOCK"));
});

for (const restock of [false, true]) test("a sold-out event overtakes a positive write refused after dispatch, restock=" + restock, () => {
  const sc = { id: "main", mode: "DELTA", skus: 1, stock0: [2], zeroMode: [1],
    restocks: restock ? [{id:"restock",sku:0,t:12,qty:1}] : [] };
  const page = idx => ({ st: "SUCCESS", more: !idx, events: [{ sku: 0, t: 4 + idx * 6, id: "ord" + idx, qty: 1 }], asOf: 14, next: idx+1 });
  const rx = [{ write: () => ({st:"RATE_LIMITED",retryAfterMs:1000}) }, { readOrders: (_, cursor) => page(cursor) }];
  const q = createConnector({sc, rx, model: resolveModel({}), emit() {}, rngs: [() => 0.1, () => 0.1]});
  const receive = t => {
    const turn = q.begin(1, t, { kind:"ORDERS" });
    q.send(turn, t+1);
    q.commit(turn, t+2, t+3);
  };
  receive(4);
  q.rows[0].dueAt = 9000;
  const a = q.begin(0, 7, q.task(0, 7));
  assert.equal(a.work.job.qty, 1);
  q.send(a, 8);
  receive(21);
  q.commit(a, 25, 26);
  assert.equal(q.claims().ledger[0], Number(restock));
  const next = q.task(0, 2100);
  assert.deepEqual([next.job.rank, next.job.kind, next.job.qty], [0, "END", 0]);
});

test("replay defaults do not duplicate samples", () => {
  const config = { mode: "FULL", seed: 1, size: 10 };
  const { record } = runCell(config);
  const explicit = runCell({ ...config, fault:"CLEAN", layout:"shared", neighbor:"normal" });
  assert.throws(() => aggregate([record, explicit.record]), /DUPLICATE_SEED/);
});
