import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { createConnector } from "./connector.mjs";
import { checkConfig, createQueue, fairest, simulate } from "./engine.mjs";
import { aggregate, cells, exportEvents, medianInterval, replayRun, runCell, selfCheck } from "./matrix.mjs";
import { measure, nearestRank } from "./metrics.mjs";
import { episodes, NEGATIVE_CONTROLS, verifyRun } from "./oracle.mjs";
import { MODEL, POLICY, resolveModel } from "./params.mjs";
import { createReceiver } from "./receiver.mjs";
import { makeOrg } from "./scenario.mjs";

const base = { seed: 1, mode: "DELTA", fault: "CLEAN", layout: "shared", size: 300, neighbor: "normal" };
const small = { controlSkus: 150, salesPerSkuDay: 3 };
const cell = (over = {}, model = {}) => runCell({ ...base, ...over, model: { ...small, ...model } });
const clean = ({ verdict }) => assert.deepEqual(verdict.violations, []);
const main = ({ record }) => record.orgs.main;
const kind = (run, k, test = () => true) => run.trace.filter((e) => e.k === k && test(e));
const mainA = (e) => e.org === "main" && e.ch === "A";
const noSeed = (record) => { const copy = structuredClone(record); delete copy.config.seed; return copy; };
const cli = fileURLToPath(new URL("../scripts/load.mjs", import.meta.url));
const runCli = (...args) => spawnSync(process.execPath, [cli, ...args], { encoding: "utf8" });

// The names of the planted faults are fixed here, not read back from the code under test.
const PLANTED = [
  "DUP_EFFECT", "DOUBLE_ALLOC", "CROSS_ORG", "ALLOC_MISSING", "STATE_MISMATCH", "STATE_MISMATCH_SHORT", "CONSERVATION", "METER",
  "ZERO_UNCONFIRMED", "CONFIRM_BEYOND_END", "DUP_INTENT", "NEW_KEY_RETRY", "ALLOC_WRONG", "INTERVENTION_WRONG", "LOST_FLAG", "LEASE_COMMIT", "FAULT_UNEXPOSED",
];

// A connector driven by hand against a stub marketplace: begin, send and commit are separate moments.
function rig({ stock = 2, orders = [], restocks = [], write, readback } = {}) {
  const model = resolveModel({ driftRate: 0 });
  const sc = makeOrg({ id: "u", seed: 1, skus: 60, mode: "DELTA" }, model);
  sc.stock0[7] = stock;
  sc.restocks = restocks;
  const log = [];
  const side = () => ({
    orderCount: () => orders.length,
    readOrders: () => ({ st: "SUCCESS", events: orders, next: orders.length, more: false, asOf: 100 }),
    write: write ?? (() => ({ st: "SUCCESS", soldAt: 0 })),
    readback: readback ?? (() => ({ st: "SUCCESS", applied: false })),
  });
  const conn = createConnector({ sc, rx: [side(), side()], rngs: [() => 0.5, () => 0.5], model, emit: (e) => log.push(e) });
  const step = (c, t, work, lostAnswer = false) => {
    const turn = conn.begin(c, t, work);
    conn.send(turn, t + 1, lostAnswer);
    return turn;
  };
  const turn = (c, t, work) => { const x = step(c, t, work); conn.commit(x, t + 2, t + 3); return x; };
  return { conn, log, step, turn, sc };
}

test("p95 is the nearest rank, with its count", () => {
  assert.deepEqual(nearestRank([]), { n: 0, p95: null, max: null });
  assert.deepEqual(nearestRank([7]), { n: 1, p95: 7, max: 7 });
  assert.equal(nearestRank(Array.from({ length: 20 }, (_, i) => 20 - i)).p95, 19);
  assert.equal(nearestRank(Array.from({ length: 21 }, (_, i) => i + 1)).p95, 20);
  assert.equal(nearestRank(Array.from({ length: 100 }, (_, i) => i + 1)).p95, 95);
  assert.deepEqual(nearestRank([10, 9, 8, 1000]), { n: 4, p95: 1000, max: 1000 });
});

test("the median interval is distribution free and bounded by the sample", () => {
  const values = Array.from({ length: 30 }, (_, i) => i + 1);
  assert.deepEqual(medianInterval(values), { n: 30, median: 15, lo: 9, hi: 22, min: 1, max: 30 });
  assert.equal(medianInterval([]), null);
  assert.deepEqual(medianInterval([5]), { n: 1, median: 5, lo: 5, hi: 5, min: 5, max: 5 });
});

test("the same seed gives the same outcome, another seed another one, seed field aside", () => {
  const a = cell().record;
  assert.deepEqual(noSeed(cell().record), noSeed(a));
  assert.notDeepEqual(noSeed(cell({ seed: 2 }).record), noSeed(a));
  assert.equal(a.sim.converged, true);
});

test("invalid seeds, counts and parameters are refused, never turned into NaN", () => {
  for (const seed of [Number.NaN, -1, 1.5, "1", undefined]) assert.throws(() => checkConfig({ ...base, seed }), /BAD_SEED/);
  assert.throws(() => checkConfig({ ...base, size: Number.NaN }), /BAD_SIZE/);
  assert.throws(() => checkConfig({ ...base, size: 0 }), /BAD_SIZE/);
  assert.throws(() => checkConfig({ ...base, mode: "WEEKLY" }), /BAD_MODE/);
  assert.throws(() => simulate({ ...base, seed: Number.NaN }), /BAD_SEED/);
  for (const seeds of [Number.NaN, 0, -3, 2.5, "3"]) assert.throws(() => [...cells({ sizes: [10], seeds })], /BAD_SEEDS/);
  assert.throws(() => [...cells({ sizes: [10], seeds: 2, seed0: Number.NaN })], /BAD_SEED0/);
  assert.throws(() => [...cells({ sizes: [10, Number.NaN], seeds: 2 })], /BAD_SIZE/);
  assert.throws(() => [...cells({ sizes: [], seeds: 2 })], /BAD_SIZE/);
  assert.equal([...cells({ sizes: [10], seeds: 3, seed0: 5, modes: ["DELTA"], faults: ["CLEAN"], layouts: ["main"] })].map((c) => c.seed).join(), "5,6,7");
  assert.throws(() => resolveModel({ pageSize: 3, orderOverlap: 3 }), /pageSize must exceed orderOverlap/);
  assert.throws(() => resolveModel({ orderOverlap: 50 }), /pageSize must exceed orderOverlap/);
  assert.throws(() => resolveModel({ workers: Number.NaN }), /BAD_PARAM/);
  assert.throws(() => resolveModel({ workers: 1.5 }), /BAD_PARAM/);
  assert.throws(() => resolveModel({ quota: 0 }), /BAD_PARAM/);
  assert.throws(() => resolveModel({ nothing: 1 }), /UNKNOWN_PARAM/);
});

test("the command line refuses what is not a whole number, a duplicate or a bad pair", () => {
  for (const args of [["--seeds", "abc"], ["--seeds", "1.5"], ["--seeds", "0"], ["--seeds", ""], ["--seed0=-1"], ["--seed0", "NaN"], ["--sizes", "10,abc"],
    ["--sizes", "10,10"], ["--sizes", "0"], ["--modes", "DELTA,DELTA"], ["--param", "workers=abc"], ["--param", "workers=NaN"], ["--param", "workers"],
    ["--param", "workers=2", "--param", "workers=3"]]) {
    const result = runCli(...args, "--dry-run");
    assert.notEqual(result.status, 0, `${args} was accepted`);
    assert.match(result.stderr, /BAD_|DUPLICATE_/);
  }
});

test("the matrix refuses what would not be a threshold: failed runs, mixed models, repeated seeds", () => {
  const good = cell().record;
  assert.ok(aggregate([good, cell({ seed: 2 }).record]).rows.length > 0);
  assert.throws(() => aggregate([good, { ...cell({ seed: 2 }).record, verdict: { ok: false, violations: [{ code: "X" }] } }]), /FAILED_RUN/);
  assert.throws(() => aggregate([good, cell({ seed: 2 }, { controlSkus: 120 }).record]), /MIXED_MODELS/);
  assert.throws(() => aggregate([good, cell().record]), /DUPLICATE_SEED 1/);
  assert.doesNotThrow(() => aggregate([good, cell({ size: 200, seed: 1 }).record]), "the same seed in another variant is not a repeat");
});

test("the queue runs events in time order, a tie by priority and then by arrival", () => {
  const queue = createQueue();
  const out = [];
  for (const [t, pri, name] of [[5, 3, "e"], [1, 1, "a"], [5, 1, "c"], [5, 1, "d"], [3, 0, "b"], [9, 0, "f"]]) queue.push(t, pri, () => out.push(name));
  assert.equal(queue.peek(), 1);
  queue.runUntil(5);
  assert.deepEqual(out, ["a", "b", "c", "d", "e"]);
  assert.equal(queue.peek(), 9);
});

test("the effects of a turn stay out of the connector until its commit", () => {
  const sale = { id: "u:o0", t: 1, sku: 7, qty: 2 };
  const { conn, step, sc } = rig({ stock: 2, orders: [sale] });
  const turn = step(0, 10, { kind: "ORDERS" });
  assert.equal(conn.claims().ledger[7], 2, "sent, not committed: the ledger has not moved");
  assert.equal(conn.task(1, 12).kind, "ORDERS", "another binding sees no withdrawal yet");
  conn.commit(turn, 15, 20);
  assert.equal(conn.claims().ledger[7], 0);
  const next = conn.task(1, 21);
  assert.deepEqual([next.kind, next.job.i, next.job.rank], ["WRITE", 7, 0], "the withdrawal exists only after the commit");
  assert.ok(sc.stock0[7] === 2);
});

test("every request is answered, committed and dispatched in order, and bindings still overlap", () => {
  const { run } = cell({ mode: "FULL" }, { workers: 2 });
  const reqs = new Map(kind(run, "REQ").map((r) => [r.turn, r]));
  const commits = new Map(kind(run, "COMMIT").map((c) => [c.turn, c]));
  assert.ok(commits.size > 100);
  // Everything lands on the timeline where it happened, in the order it happened.
  const stamps = run.trace.filter((e) => !["END", "CLAIMS", "SCAN"].includes(e.k)).map((e) => e.t);
  assert.deepEqual(stamps, [...stamps].sort((a, b) => a - b), "events are emitted in simulation time order");
  for (const [turn, commit] of commits) assert.ok(reqs.get(turn).t < commit.t, "the commit follows the request");
  // Same binding: the next request starts after the previous commit.
  const byBinding = new Map();
  for (const r of reqs.values()) { const k = `${r.org}|${r.ch}`; if (!byBinding.has(k)) byBinding.set(k, []); byBinding.get(k).push(r); }
  for (const list of byBinding.values()) {
    list.sort((a, b) => a.t - b.t);
    for (let n = 1; n < list.length; n++) {
      const before = commits.get(list[n - 1].turn);
      if (before && !before.keepLease) assert.ok(list[n].t >= before.t, `${list[n].key} dispatched before commit of ${list[n - 1].key}`);
    }
  }
  // What a commit created is not worked on before it.
  const enqueued = new Map(kind(run, "JOB", (j) => j.op === "ENQUEUE").map((j) => [j.key, j.t]));
  for (const r of kind(run, "REQ", (x) => x.op === "WRITE")) assert.ok(r.t >= enqueued.get(r.key), `${r.key} sent before it was queued`);
  const commitTimes = new Set([...commits.values()].map((c) => c.t));
  for (const a of kind(run, "ALLOC")) assert.ok(commitTimes.has(a.t), "an allocation is stamped with its commit");
  // Parallel across bindings: one starts while another is between request and commit.
  const spans = [...commits].map(([turn, c]) => [reqs.get(turn).t, c.t, `${c.org}|${c.ch}`]).sort((a, b) => a[0] - b[0]);
  assert.ok(spans.some((s, n) => n > 0 && spans.slice(0, n).some((p) => p[2] !== s[2] && p[1] > s[0])), "bindings overlap in time");
});

test("the run does not end before its latest commit, nor before the horizon", () => {
  const { run, record } = cell({}, { workers: 4, requestMs: 4_000, deltaHorizonMs: 300_000, salesPerSkuDay: 30 });
  const last = Math.max(...kind(run, "COMMIT").map((c) => c.t));
  assert.ok(run.simEndMs >= last, `ended at ${run.simEndMs}, last commit at ${last}`);
  assert.ok(run.simEndMs >= 300_000);
  assert.equal(kind(run, "REQ", (r) => !r.lost && !kind(run, "COMMIT").some(() => false)).length > 0, true);
  clean({ verdict: verifyRun(run) });
  assert.equal(record.sim.horizonMs, 300_000);
});

test("an idle day is still a whole day of polls, empty ones counted, the drain apart", () => {
  const idle = cell({ layout: "main", size: 100, neighbor: "idle" });
  clean(idle);
  const day = 86_400_000;
  assert.equal(idle.record.sim.horizonMs, day);
  assert.ok(idle.run.simEndMs >= day);
  const units = main(idle).units;
  assert.equal(main(idle).sales + main(idle).restocks, 0);
  assert.ok(units.attemptsByOp.ORDERS > 2 * 5_000, `${units.attemptsByOp.ORDERS} polls in a day`);
  assert.equal(units.emptyPolls, units.attemptsByOp.ORDERS, "with no traffic every poll is empty");
  const busy = cell({}, { killRate: 0.3 }).record;
  assert.equal(busy.orgs.main.units.horizon.attempts + busy.orgs.main.units.drain.attempts, busy.orgs.main.units.attempts);
  assert.equal(busy.orgs.main.units.horizon.emptyPolls + busy.orgs.main.units.drain.emptyPolls, busy.orgs.main.units.emptyPolls);
  assert.equal(busy.sim.drainMs, busy.sim.endMs - busy.sim.horizonMs);
  // A run that does end late: what happens after the horizon is the drain, and only that.
  const late = cell({ mode: "FULL", fault: "ALL" });
  clean(late);
  const owed = main(late).units;
  assert.ok(late.record.sim.drainMs > 0 && owed.drain.attempts > 0, "this seed leaves work after the horizon");
  assert.equal(owed.drain.attempts, kind(late.run, "REQ", (r) => r.org === "main" && r.t >= late.record.sim.horizonMs).length);
  assert.equal(owed.horizon.attempts + owed.drain.attempts, owed.attempts);
  // Counted from the requests themselves: successful, answered, and nothing in them.
  const killed = cell({ fault: "KILL" }, { killRate: 0.3 });
  const independent = kind(killed.run, "REQ", (r) => r.org === "main" && r.op === "ORDERS" && r.st === "SUCCESS" && !r.lost && r.n === 0).length;
  assert.ok(main(killed).units.answersLost > 0);
  assert.equal(main(killed).units.emptyPolls, independent);
});

test("clean full and delta runs hold every invariant and measure real work", () => {
  const delta = cell();
  clean(delta);
  assert.ok(main(delta).p95.zeroQtyMs.n > 5 && main(delta).p95.zeroEndMs.n > 5, "both withdrawal kinds are measured apart");
  assert.ok(main(delta).p95.orderMs.n > 50);
  assert.ok(main(delta).units.attemptsByOp.ORDERS > 1000, "empty reads are counted");
  assert.equal(main(delta).fullPassReadMs, null);
  const full = cell({ mode: "FULL" });
  clean(full);
  assert.ok(main(full).drifted > 0 && main(full).units.attemptsByOp.WRITE > 0, "import finds and fixes drift");
  assert.equal(main(full).units.attemptsByOp.PAGE, 2 * Math.ceil(300 / MODEL.pageSize));
  assert.ok(main(full).fullPassReadMs > 0);
});

test("every fault leaves the invariants intact, a signature, and a record of its exposure", () => {
  const status = (result, name) => main(result).units.attemptsByStatus[name] ?? 0;
  const storm = cell({ fault: "RATE_LIMIT" });
  clean(storm);
  assert.ok(status(storm, "RATE_LIMITED") > 0 && main(storm).blocks.closed > 0 && storm.record.exposure.storm > 0);
  const outage = cell({ fault: "OUTAGE" });
  clean(outage);
  assert.ok(status(outage, "UNAVAILABLE") > 0 && main(outage).blocks.closed > 0 && main(outage).blocks.open === 0 && outage.record.exposure.outage > 0);
  const quota = cell({ fault: "QUOTA" });
  clean(quota);
  assert.ok(status(quota, "RATE_LIMITED") > 0 && main(quota).blocks.open === 0 && quota.record.exposure.quota > 0, "the window resets and work resumes");
  const kill = cell({ fault: "KILL" });
  clean(kill);
  assert.ok(main(kill).units.kills > 0 && main(kill).units.answersLost > 0 && kill.record.exposure.kills > 0);
  const restart = cell({ fault: "RESTART" });
  clean(restart);
  assert.equal(kind(restart.run, "RESTART").length, MODEL.restarts);
  assert.equal(restart.record.exposure.restarts, MODEL.restarts);
  let straddled = 0;
  for (const seed of [1, 2, 3]) {
    const straddle = cell({ fault: "RESTART", mode: "FULL", seed }, { requestMs: 60_000, workers: 4 });
    clean(straddle);
    assert.ok(kind(straddle.run, "KILL").length > 0, "a restart in mid-request kills the turn");
    straddled += main(straddle).units.answersLost;
  }
  assert.ok(straddled > 0, "a restart after the request went out loses the answer and the commit");
  for (const mode of ["FULL", "DELTA"]) {
    const all = cell({ fault: "ALL", mode });
    clean(all);
    for (const name of ["storm", "outage", "quota", "kills", "restarts"]) assert.ok(all.record.exposure[name] > 0, `${mode}: ${name} was never exposed`);
    assert.deepEqual(all.record.exposure.missing, []);
  }
});

test("a fault that touches nothing fails the run, unless it does not apply to the layout", () => {
  const dead = cell({ fault: "RATE_LIMIT" }, { stormRate: 0 });
  assert.deepEqual(dead.verdict.violations.map((v) => v.code), ["FAULT_UNEXPOSED"]);
  assert.equal(dead.record.exposure.storm, 0);
  assert.deepEqual(dead.record.exposure.missing, ["storm"]);
  assert.deepEqual(cell({ fault: "OUTAGE", mode: "FULL" }, { faultFraction: 0 }).verdict.violations.map((v) => v.code), ["FAULT_UNEXPOSED"]);
  const elsewhere = cell({ fault: "OUTAGE", layout: "control", size: null });
  clean(elsewhere);
  assert.deepEqual(elsewhere.record.exposure.required, [], "the outage targets the main org, which is not there");
  assert.deepEqual(cell({ fault: "KILL", layout: "control", size: null }, { killRate: 0 }).verdict.violations.map((v) => v.code), ["FAULT_UNEXPOSED"]);
});

test("the pool is scarce by default and a low quota is exhausted in a delta day", () => {
  assert.ok(MODEL.workers < 4, "fewer workers than bindings");
  assert.ok(MODEL.lowQuota < 4, "below the polls a minute: a quiet delta day cannot hide behind it");
  const quota = cell({ fault: "QUOTA" });
  clean(quota);
  assert.ok(quota.record.exposure.quota > 20, `${quota.record.exposure.quota} refusals by quota in a delta day`);
  assert.ok(main(quota).blocks.closed > 0);
  const scarce = cell({ mode: "FULL" }, { workers: 1 });
  clean(scarce);
});

test("a lost answer is read back, never sent again blind, and the loss is recorded", () => {
  let lost = 0;
  for (const seed of [1, 2, 3]) {
    const result = cell({ seed, fault: "KILL" }, { killRate: 0.3 });
    clean(result);
    const reqs = kind(result.run, "REQ", (r) => r.org === "main");
    const effects = new Set(kind(result.run, "EFFECT").map((e) => `${e.key}@${e.t}`));
    const applied = reqs.filter((r) => r.lost && effects.has(`${r.key}@${r.t}`));
    lost += applied.length;
    assert.equal(main(result).units.lostApplied, applied.length, "applied, no answer: counted");
    assert.equal(main(result).units.answersLost, reqs.filter((r) => r.lost).length);
    for (const r of reqs.filter((x) => x.op === "WRITE")) {
      const later = reqs.filter((x) => x.op === "WRITE" && x.key === r.key && x.t > r.t).sort((a, b) => a.t - b.t)[0];
      if (!r.lost || !later) continue;
      assert.ok(reqs.some((x) => x.op === "READBACK" && x.key === `readback|${r.key}` && x.st === "SUCCESS" && x.t > r.t && x.t < later.t), `${r.key} sent again without a readback`);
    }
    assert.ok(main(result).queue.readbacks > 0);
  }
  assert.ok(lost > 0, "the check was exercised");
  const swallowed = cell({ fault: "OUTAGE" }, { timeoutApplied: 1 });
  clean(swallowed);
  const answer = kind(swallowed.run, "REQ", (r) => mainA(r) && r.op === "WRITE" && r.lost);
  assert.ok(answer.length > 0 && answer.every((r) => r.st === "UNAVAILABLE"), "an applied request with no answer carries lost:true");
  assert.equal(main(swallowed).units.lostApplied, answer.length);
});

test("an uncertain write is held, then settled by its receipt either way", () => {
  const swallow = { st: "UNAVAILABLE", lost: true, cause: "outage" };
  // The sale came through channel A (0); channel B (1) still lists the stock and must be withdrawn.
  const sale = [{ id: "u:o0", t: 1, sku: 7, qty: 2 }];
  const { conn, turn, log } = rig({ stock: 2, orders: sale, write: () => swallow, readback: () => ({ st: "SUCCESS", applied: true, soldAt: 0 }) });
  turn(0, 10, { kind: "ORDERS" });
  const write = conn.task(1, 20);
  assert.equal(write.kind, "WRITE");
  turn(1, 20, write);
  const next = conn.task(1, 400_000);
  assert.deepEqual([next.kind, next.job.key], ["READBACK", write.job.key], "no blind resend: the receipt is read first");
  turn(1, 400_000, next);
  const after = conn.task(1, 500_000);
  assert.ok(after === null || after.kind !== "WRITE" || after.job.key !== write.job.key, "applied: the job is done, nothing is sent again");
  assert.ok(log.some((e) => e.k === "JOB" && e.op === "DONE" && e.key === write.job.key));
  const again = rig({ stock: 2, orders: sale, write: () => swallow, readback: () => ({ st: "SUCCESS", applied: false }) });
  again.turn(0, 10, { kind: "ORDERS" });
  const first = again.conn.task(1, 20);
  again.turn(1, 20, first);
  again.turn(1, 400_000, again.conn.task(1, 400_000));
  const resend = again.conn.task(1, 500_000);
  assert.deepEqual([resend.kind, resend.job.key], ["WRITE", first.job.key], "not applied: the same key goes out once more");
});

test("a lost answer followed by the same intent under a new key fails, billing included", () => {
  const { run } = selfRun();
  const check = NEGATIVE_CONTROLS.DUP_INTENT;
  const codes = verifyRun(check.plant(run)).violations.map((v) => v.code);
  assert.ok(codes.includes("DUP_INTENT"), `${codes}`);
  assert.ok(codes.includes("METER"), "the extra key is billed once more than the operations that happened");
  const retried = verifyRun(NEGATIVE_CONTROLS.NEW_KEY_RETRY.plant(run)).violations.map((v) => v.code);
  assert.deepEqual(retried, ["METER"], "a new key for a refused request adds a billed operation without any second effect");
  // Not a false alarm: a legitimate second write after a sale is another intent.
  assert.deepEqual(verifyRun(run).violations, []);
});

test("a retry or a readback is not a new operation", () => {
  const result = cell({ fault: "ALL" }, { killRate: 0.1 });
  clean(result);
  const keys = new Set(kind(result.run, "REQ", (e) => e.org === "main").map((e) => e.key));
  assert.ok(main(result).units.attempts > keys.size, "retries happened");
  assert.ok(main(result).units.logicalOps < main(result).units.attempts + main(result).sales + main(result).restocks);
  const quiet = cell();
  assert.ok(main(result).units.logicalOps - main(quiet).units.logicalOps < 0.2 * main(quiet).units.logicalOps,
    "the same traffic costs about the same logical operations with or without faults");
});

test("the marketplace applies a repeated key once and answers it again", () => {
  const model = resolveModel({});
  const sc = makeOrg({ id: "u", seed: 1, skus: 10, mode: "DELTA" }, model);
  const log = [];
  const market = createReceiver({ org: "u", ch: 0, sc, rng: () => 0.5, model, emit: (e) => log.push(e) });
  const first = market.write(10, "u|A|3|1", 3, "QTY", 9);
  const again = market.write(20, "u|A|3|1", 3, "QTY", 9);
  assert.deepEqual([first.dup, again.dup, again.soldAt], [undefined, true, first.soldAt]);
  assert.equal(log.filter((e) => e.k === "EFFECT").length, 1);
  assert.equal(market.readback(30, "u|A|3|1").applied, true);
  assert.equal(market.readback(30, "u|A|3|2").applied, false);
});

test("an event delivered twice is allocated once", () => {
  const result = cell({}, { orderOverlap: 5 });
  clean(result);
  assert.ok(main(result).queue.redelivered > 0);
});

test("a restock never cancels a queued withdrawal; the restock follows it", () => {
  const sale = { id: "u:o0", t: 1, sku: 7, qty: 2 };
  const { conn, turn, log } = rig({ stock: 2, orders: [sale], restocks: [{ id: "u:r0", t: 5, sku: 7, qty: 3 }] });
  turn(0, 10, { kind: "ORDERS" });
  assert.equal(conn.claims().ledger[7], 3, "the sale and the restock are both in the ledger");
  // The sale came through channel A, which is already empty. Channel B still lists the stock.
  const next = conn.task(1, 20);
  assert.deepEqual([next.kind, next.job.rank, next.job.zero, next.job.i], ["WRITE", 0, true, 7], "the withdrawal is still queued, and first");
  assert.deepEqual([conn.task(0, 20).job.rank, conn.task(0, 20).job.qty], [1, 3], "channel A needs the restock only");
  turn(1, 20, next);
  conn.rows[1].dueAt = 1e9; // no poll in the way
  const after = conn.task(1, 21);
  assert.deepEqual([after.kind, after.job.rank, after.job.zero, after.job.qty], ["WRITE", 1, false, 3], "then the restock is written");
  assert.ok(!log.some((e) => e.k === "JOB" && e.op === "SUPERSEDED" && e.zero));
  // Over a whole busy run no withdrawal is ever superseded.
  const busy = cell({ fault: "QUOTA" }, { lowQuota: 1, salesPerSkuDay: 8, restocksPerSkuDay: 2, stockMean: 1 });
  clean(busy);
  assert.ok(kind(busy.run, "JOB", (j) => j.op === "ENQUEUE" && j.zero).length > 20);
  assert.deepEqual(kind(busy.run, "JOB", (j) => j.op === "SUPERSEDED" && j.zero), []);
});

test("from the third failure in a row a binding waits a minute from the response", () => {
  const result = cell({ fault: "OUTAGE" }, { timeoutApplied: 0 });
  clean(result);
  const commits = new Map(kind(result.run, "COMMIT").map((c) => [c.turn, c]));
  const list = kind(result.run, "REQ", (r) => mainA(r) && !r.lost).sort((a, b) => a.t - b.t);
  let streak = 0;
  let checked = 0;
  let early = 0;
  for (let n = 0; n < list.length - 1; n++) {
    const failed = list[n].st !== "SUCCESS";
    streak = failed ? streak + 1 : 0;
    if (!failed) continue;
    const gap = list[n + 1].t - (commits.get(list[n].turn).t - result.run.model.commitMs); // from the response
    if (streak >= 3) { checked++; assert.ok(gap >= POLICY.breakerMs, `failure ${streak} waited only ${gap} ms`); } else if (gap < POLICY.breakerMs) early++;
  }
  assert.ok(checked > 3, `${checked} third-or-later failures`);
  assert.ok(early > 0, "the first failures do not wait that long, so the minute is the breaker's");
});

test("a commit that would land after the lease is refused, and the write it carried is read back", () => {
  // Requests of 50-150 s against a 90 s lease: about half of the commits come too late.
  const result = cell({ size: 60 }, { controlSkus: 40, salesPerSkuDay: 1, workers: 8, requestMs: 100_000, deltaHorizonMs: 2 * 3_600_000, maxExtraMs: 60 * 3_600_000 });
  clean(result);
  const refused = kind(result.run, "COMMIT_REFUSED");
  assert.ok(refused.length > 100, `${refused.length} refused commits`);
  const reqs = new Map(kind(result.run, "REQ").map((r) => [r.turn, r]));
  for (const r of refused) {
    assert.equal(reqs.get(r.turn).lost, true, "a reply that is never committed is a lost one");
    assert.ok(!kind(result.run, "COMMIT", (c) => c.turn === r.turn).length, "nothing was committed for it");
  }
  for (const c of kind(result.run, "COMMIT")) assert.ok(c.t < c.claimEnd, `${c.turn} committed after its lease`);
  assert.ok(main(result).queue.reviews > 0 && main(result).queue.readbacks > 0, "writes of refused commits were held and read back");
  assert.equal(main(result).units.answersLost, kind(result.run, "REQ", (r) => r.org === "main" && r.lost).length);
});

test("the write queue stays within its bound and still converges", () => {
  const full = cell({ mode: "FULL" }, { driftRate: 0.6, queueCap: 10, pageSize: 10, salesPerSkuDay: 0, restocksPerSkuDay: 0 });
  clean(full);
  assert.ok(main(full).queue.maxRank1 <= 10 && main(full).queue.maxRank1 > 0);
  assert.equal(main(full).queue.deferrals, 0, "pages wait for room instead of overflowing it");
  const choked = cell({ fault: "QUOTA" }, { lowQuota: 1, salesPerSkuDay: 8, queueCap: 5, pageSize: 5 });
  clean(choked);
  assert.ok(main(choked).queue.maxRank1 <= 5 && main(choked).queue.deferrals > 0, "sale-driven writes beyond the bound are deferred");
  assert.throws(() => resolveModel({ queueCap: 10 }), /BAD_PARAM/);
});

test("an order beyond the stock is short, and the person is called for that order and no other", () => {
  const result = cell({ fault: "QUOTA" }, { lowQuota: 1, salesPerSkuDay: 8 });
  clean(result);
  assert.ok(main(result).interventions.total > 0);
  assert.deepEqual(Object.keys(main(result).interventions.byReason), ["OVERSOLD_ORDER"]);
  const short = kind(result.run, "ALLOC", (a) => a.org === "main" && a.short > 0).map((a) => a.id).sort();
  assert.deepEqual(result.run.orgs[0].claims.interventions.map((i) => i.id).sort(), short);
  // The oracle does not take the connector's word for it.
  const hidden = verifyRun(NEGATIVE_CONTROLS.ALLOC_WRONG.plant(result.run));
  assert.deepEqual(hidden.violations.map((v) => v.code), ["ALLOC_WRONG"], "a hidden shortage is found from the sale and the stock alone");
});

test("a short SKU is held to the final state like every other", () => {
  const { run } = selfRun();
  assert.ok(kind(run, "ALLOC", (a) => a.short > 0).length > 0);
  assert.deepEqual(verifyRun(run).violations, []);
  assert.ok(verifyRun(NEGATIVE_CONTROLS.STATE_MISMATCH_SHORT.plant(run)).violations.some((v) => v.code === "STATE_MISMATCH"));
});

test("a refused request is not repeated before Retry-After", () => {
  const { run } = cell({ fault: "QUOTA" }, { lowQuota: 2 });
  const reqs = kind(run, "REQ", (e) => mainA(e));
  const refused = reqs.map((r, n) => [r, reqs[n + 1]]).filter(([r, next]) => r.st === "RATE_LIMITED" && next);
  assert.ok(refused.length > 10);
  for (const [r, next] of refused) assert.ok(next.t >= r.t + r.ra, `${next.t} before ${r.t + r.ra}`);
});

test("a withdrawal goes ahead of queued ordinary writes", () => {
  const model = resolveModel({ driftRate: 0 });
  const sc = makeOrg({ id: "u", seed: 1, skus: 60, mode: "FULL" }, model);
  const side = () => ({ orderCount: () => 1, readPage: () => ({ st: "SUCCESS", from: 0, qty: new Int32Array(50).fill(99), active: new Uint8Array(50).fill(1), sold: new Int32Array(50), done: false }),
    readOrders: () => ({ st: "SUCCESS", events: [{ id: "u:o0", t: 0, sku: 7, qty: sc.stock0[7] }], next: 1, more: false, asOf: 5 }) });
  const conn = createConnector({ sc, rx: [side(), side()], rngs: [Math.random, Math.random], model, emit() {} });
  const go = (t, work) => { const turn = conn.begin(0, t, work); conn.send(turn, t + 1, false); conn.commit(turn, t + 2, t + 3); };
  go(0, { kind: "PAGE" });
  conn.rows[0].dueAt = 1e9;
  assert.equal(conn.task(0, 0).job.rank, 1, "fifty ordinary writes wait");
  conn.rows[0].dueAt = 0;
  go(20, { kind: "ORDERS" });
  const next = conn.task(0, 40);
  assert.deepEqual([next.kind, next.job.i, next.job.rank, next.job.qty], ["WRITE", 7, 0, 0]);
});

test("the binding served longest ago goes first", () => {
  const rows = [{ row: { lastTurn: 30 }, name: "a" }, { row: { lastTurn: 10 }, name: "z" }, { row: { lastTurn: 10 }, name: "b" }];
  assert.deepEqual(rows.sort(fairest).map((b) => b.name), ["b", "z", "a"]);
});

test("the control org is the same alone and beside a neighbor, and a neighbor fault stays out", () => {
  const alone = cell({ layout: "control", size: null, fault: "OUTAGE" });
  const shared = cell({ fault: "OUTAGE", neighbor: "noisy" });
  clean(alone);
  clean(shared);
  const control = (r) => r.run.orgs.find((o) => o.id === "control").sc;
  assert.deepEqual(control(alone).attempts, control(shared).attempts);
  const refused = shared.record.orgs.control.units.attemptsByStatus;
  assert.equal((refused.UNAVAILABLE ?? 0) + (refused.RATE_LIMITED ?? 0), 0);
  assert.ok(shared.record.orgs.control.p95.orderMs.n > 0 && shared.record.orgs.main.sales > alone.record.orgs.control.sales);
  const summary = aggregate([alone.record, shared.record]);
  assert.equal(summary.isolation.length, 1);
  assert.ok(summary.isolation[0].ratio.orderMs.median > 0);
});

test("with a scarce worker pool the neighbor costs the control org time, and the small org is not starved", () => {
  const scarce = { workers: 1, requestMs: 3_000, driftRate: 0.3 };
  const alone = cell({ mode: "FULL", layout: "control", size: null, neighbor: "noisy" }, scarce);
  const shared = cell({ mode: "FULL", size: 600, neighbor: "noisy" }, scarce);
  clean(alone);
  clean(shared);
  const pass = (r, org) => r.record.orgs[org].fullPassReadMs;
  assert.ok(pass(shared, "control") > pass(alone, "control"), "sharing the pool slows the control org");
  assert.ok(pass(shared, "control") < pass(shared, "main"), "least recently served first lets the small org finish first");
});

test("the final observation window is bounded, and a read costs time", () => {
  const sc = { skus: 1, stock0: [1], zeroMode: [0], listed0: [[1], [1]], active0: [[1], [1]], restocks: [] };
  const sales = [{ sku: 0, t: 1_000, qty: 1 }];
  const off = (t) => [{ t, ch: "A", sku: 0, off: true }, { t, ch: "B", sku: 0, off: true }];
  const model = { controlReadMs: 1_000, controlReadCostMs: 200, finalObserveMs: 5_000 };
  const one = (avail, over = {}, restocks = []) => episodes({ ...sc, restocks }, sales, avail, { ...model, ...over }, 10_000)[0];
  assert.deepEqual(one(off(1_500)), { sku: 0, mode: "QTY_ZERO", tStart: 1_000, outcome: "CONFIRMED", ms: 1_200, reads: 1 }, "first read after the closing, plus its cost");
  assert.equal(one(off(15_001)).outcome, "UNCONFIRMED", "closed after the window: not inferred");
  assert.equal(one(off(14_900)).outcome, "UNCONFIRMED", "the read starts in time but its answer comes after the window");
  assert.equal(one(off(14_900), { controlReadCostMs: 0 }).outcome, "CONFIRMED");
  assert.equal(one(off(1_500), {}, [{ sku: 0, t: 1_800, qty: 2 }]).outcome, "SUPERSEDED", "restocked before the next read saw it");
  assert.equal(one([], {}, [{ sku: 0, t: 3_000, qty: 2 }]).outcome, "SUPERSEDED");
  assert.equal(one([]).outcome, "UNCONFIRMED");
  // Oversold by two, then restocked by one: the ledger holds 1, so the offer opens again and the next sale-out is a second episode.
  const oversold = episodes({ ...sc, restocks: [{ sku: 0, t: 2_000, qty: 1 }] }, [{ sku: 0, t: 1_000, qty: 3 }, { sku: 0, t: 5_000, qty: 4 }], off(1_500), model, 10_000);
  assert.deepEqual(oversold.map((e) => e.outcome), ["SUPERSEDED", "CONFIRMED"]);
});

test("the exported events rebuild the run: initial state, queue transitions, claims, scan, peak", () => {
  const { run, record } = cell({ fault: "ALL" }, { killRate: 0.1 });
  const text = exportEvents(run, "x");
  const lines = text.trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(lines.length, run.trace.length);
  const times = lines.map((e) => e.t);
  assert.deepEqual(times, [...times].sort((a, b) => a - b));
  assert.ok(lines.every((e) => e.run === "x" && Number.isInteger(e.i)));
  for (const name of ["RUN", "INIT", "JOB", "REQ", "COMMIT", "CLAIMS", "SCAN", "END"]) assert.ok(lines.some((e) => e.k === name), `${name} is exported`);
  const init = lines.find((e) => e.k === "INIT" && e.org === "main");
  assert.equal(init.stock0.length, 300);
  assert.ok(Array.isArray(init.listed0[1]) && Array.isArray(init.restocks));
  const claims = lines.find((e) => e.k === "CLAIMS" && e.org === "main");
  assert.equal(claims.ledger.length, 300);
  assert.equal(claims.stats.maxRank1, record.orgs.main.queue.maxRank1, "the peak is in the export");
  assert.equal(lines.filter((e) => e.k === "SCAN").length, 4);
  assert.ok(lines.some((e) => e.k === "JOB" && e.op === "ENQUEUE" && Number.isInteger(e.rank1)), "queue depth after each transition");
  // Replay without the generator: same verdict, same record.
  const replayed = replayRun(text);
  const verdict = verifyRun(replayed);
  assert.deepEqual(verdict.violations, []);
  assert.deepEqual(JSON.parse(JSON.stringify(measure(replayed, verdict))), JSON.parse(JSON.stringify(record)));
  // And it is a real replay: corrupt the exported final scan and the oracle sees it.
  const tampered = lines.map((line) => {
    if (line.k !== "SCAN" || line.org !== "main" || line.ch !== "A") return JSON.stringify(line);
    const sku = line.qty.findIndex((q, i) => q > 0 && line.active[i]);
    return JSON.stringify({ ...line, qty: line.qty.map((q, i) => (i === sku ? q + 7 : q)) });
  }).join("\n");
  assert.notEqual(tampered, text.trim());
  assert.ok(verifyRun(replayRun(tampered)).violations.some((v) => v.code === "STATE_MISMATCH"));
});

test("planted faults are all detected by name, and the unplanted run is clean", () => {
  const check = selfCheck();
  assert.equal(check.clean, true);
  assert.deepEqual(check.controls.map((c) => c.name), PLANTED);
  assert.deepEqual(Object.keys(NEGATIVE_CONTROLS), PLANTED);
  assert.deepEqual(check.controls.filter((c) => !c.detected), []);
  for (const control of check.controls) assert.ok(control.found.includes(control.expect[0]), `${control.name} must raise ${control.expect}`);
  assert.deepEqual(verifyRun(selfRun().run).violations, []);
});

test("a control that cannot be planted throws instead of passing", () => {
  const { run } = cell({ layout: "main" });
  assert.throws(() => NEGATIVE_CONTROLS.LOST_FLAG.plant(run), /NOT_PLANTABLE/);
  assert.throws(() => NEGATIVE_CONTROLS.FAULT_UNEXPOSED.plant(run), /NOT_PLANTABLE/);
});

test("an unconverged run is a violation, not a measurement", () => {
  const { verdict } = cell({}, { maxExtraMs: 0, deltaHorizonMs: 3_600_000, requestMs: 300_000, workers: 1 });
  assert.ok(verdict.violations.some((v) => v.code === "UNCONVERGED"));
});

test("the matrix has 30 seeds per variant and the control org runs once per seed", () => {
  const all = [...cells({ sizes: [5000, 10000, 20000], seeds: 30 })];
  assert.equal(all.length, 2 * 7 * (3 * 2 + 1) * 30);
  assert.equal(new Set(all.filter((c) => c.layout === "control" && c.mode === "FULL" && c.fault === "CLEAN").map((c) => c.seed)).size, 30);
});

test("the mirrored scheduling policy still matches the progress source", () => {
  const read = (path) => fs.readFileSync(fileURLToPath(new URL(path, import.meta.url)), "utf8");
  const schedule = read("../../progress/src/schedule.mjs");
  const priority = read("../../progress/src/priority.mjs");
  const number = (text, name) => Number(text.match(new RegExp(`const ${name} = ([\\d_]+)`))[1].replaceAll("_", ""));
  assert.equal(number(schedule, "ORDER_INTERVAL"), POLICY.orderIntervalMs);
  assert.equal(number(schedule, "FULL_INTERVAL"), POLICY.fullIntervalMs);
  assert.equal(number(schedule, "CLAIM_MS"), POLICY.leaseMs);
  assert.match(schedule, /Math\.min\(300_000, 2_000 \* 2 \*\* Math\.min\(8, attempt\)\)/);
  assert.match(schedule, /limit: 50/);
  assert.match(schedule, /sort: \{ lastTurn: 1, _id: 1 \}/);
  assert.match(priority, /item\.zero \|\| item\.stream === "ORDERS" \? 0 : 1/);
  assert.match(priority, /sort: \{ rank: 1, sequence: 1 \}/);
  // The third failure in a row waits a minute from the response (breaker).
  assert.match(schedule, new RegExp(`failedStream && work && row\\.failures >= ${POLICY.breakerFailures}\\) retryAt = Math\\.max\\(retryAt, time \\+ ${String(POLICY.breakerMs).replace(/(\d)(?=(\d{3})$)/, "$1_")}\\)`));
  // A restock never cancels a queued withdrawal, and a withdrawal is never superseded when it is retried.
  assert.match(priority, /\(!latest\.item\.zero \|\| item\.zero\)/);
  assert.match(priority, /state === "READY" && job\.item\.listing && !job\.item\.zero/);
  // A delivery needs a live lease, and a possibly applied write is held for review, not resent.
  assert.match(priority, /if \(now\(\) >= row\.leaseUntil\) fail\("LEASE_LOST"\)/);
  assert.match(priority, /await settle\("REVIEW", 0, true\)/);
});

test("the command line refuses a large matrix without opt-in and stays offline", () => {
  assert.match(runCli("--matrix").stderr, /LARGE_MATRIX/);
  assert.match(runCli("--matrix", "--allow-large", "--seeds", "5", "--dry-run").stderr, /at least 30 seeds/);
  assert.match(runCli("--matrix", "--dry-run").stdout, /MATRIX: 2940 runs/);
  assert.match(runCli("--matrix", "--dry-run").stdout, /SYNTHETIC placeholders/);
  const smoke = runCli("--modes", "DELTA", "--faults", "CLEAN", "--layouts", "shared", "--seeds", "1");
  assert.equal(smoke.status, 0, smoke.stderr);
  assert.match(smoke.stdout, /negative controls: 17\/17 detected/);
  assert.match(smoke.stdout, /drain 0 ms/);
});

let planted;
function selfRun() {
  planted ??= runCell({ seed: 1, mode: "DELTA", fault: "ALL", layout: "shared", size: 200, neighbor: "normal",
    model: { controlSkus: 100, salesPerSkuDay: 8, stockMean: 1, killRate: 0.1, timeoutApplied: 0.5, stormRate: 0.5 } });
  return planted;
}
