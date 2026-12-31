import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// Each mutant breaks one guard of the load harness in a throwaway copy. The
// load tests must turn red for it. The working tree is never edited. A pattern
// that no longer matches exactly once is STALE, never a pass.
const MUTANTS = [
  // connector: allocation, queue, backoff, uncertain writes
  ["connector", "order delivered twice is allocated twice", "if (applied.has(ev.id)) { stats.redelivered++; continue; }", ""],
  ["connector", "allocation beyond the stock", "const alloc = Math.min(ev.qty, ledger[ev.sku]);", "const alloc = ev.qty;"],
  ["connector", "withdrawal queued like any write", "const rank = zero ? 0 : 1;", "const rank = 1;"],
  ["connector", "a restock cancels a queued withdrawal", 'if (job?.zero) continue;', 'if (false) continue;'],
  ["connector", "bill readback", 'if (work.kind !== "READBACK") meter.add(key);', 'meter.add(key);'],
  ["connector", "forget withdrawal during dispatch", 'if (ledger[i] <= 0) withdrawals.add(k);', ''],
  ["connector", "retry stale state after refusal", 'row.inflight = null; plan(work.job.i);', 'row.inflight = null;'],
  ["connector", "pages ignore queue room", "const pageRoom = (c) => rank1 + model.pageSize * (1 + rows.filter((row, other) => other !== c && row.paging).length) <= model.queueCap;", "const pageRoom = () => true;"],
  ["connector", "pages ignore the pages in flight", "model.pageSize * (1 + rows.filter((row, other) => other !== c && row.paging).length)", "model.pageSize"],
  ["connector", "queue bound not enforced", "if (rank === 1 && rank1 >= model.queueCap) {", "if (false) {"],
  ["connector", "Retry-After ignored", 'let wait = res.st === "RATE_LIMITED" ? Math.max(res.retryAfterMs, backoff) : backoff;', "let wait = backoff;"],
  ["connector", "no minute from the third failure", "if (row.failures >= POLICY.breakerFailures) wait = Math.max(wait, POLICY.breakerMs);", ""],
  ["connector", "backoff counted from the dispatch, not the response", "row.retryAt = Math.max(row.retryAt, tReply + wait);", "row.retryAt = Math.max(row.retryAt, row.leaseUntil - POLICY.leaseMs + wait);"],
  ["connector", "uncertain write resent without a readback", 'job.state = "REVIEW";\n    held[job.c].add(job);', 'job.state = "READY";'],
  ["connector", "uncertain write resent under a new key", 'job.state = "REVIEW";\n    held[job.c].add(job);', 'job.state = "READY";\n    job.key += "#again";'],
  ["connector", "readback receipt ignored", "if (res.applied) settle(c, work.job, res);", "if (false) settle(c, work.job, res);"],
  ["connector", "meter counts every attempt", "meter.add(key);", "meter.add(`${key}#${tSend}`);"],
  ["connector", "idempotency key without the org", "key: `${id}|${CHANNELS[c]}|${i}|${rev}`", "key: `${CHANNELS[c]}|${i}|${rev}`"],
  ["connector", "write ack drops the sold counter", "soldAt[c][job.i] = result.soldAt;", "soldAt[c][job.i] = 0;"],
  // receiver
  ["receiver", "receiver ignores the idempotency key", 'if (applied.has(key)) return { st: "SUCCESS", dup: true, soldAt: applied.get(key) };', ""],
  ["receiver", "quota window never resets", "if (w !== window) { window = w; used = 0; }", "if (w !== window) { window = w; }"],
  // engine: timeline, parallelism, lease, end
  ["engine", "the commit lands at the request, not at its end", "queue.push(tCommit, PRI.COMMIT, () => {", "queue.push(tSend, PRI.COMMIT, () => {"],
  ["engine", "one worker, no parallelism across bindings", "const free = new Array(model.workers).fill(0);", "const free = new Array(1).fill(0);"],
  ["engine", "run ends while a commit is still on its way", "if (queue.peek() === Infinity) { end = t; break; }", "if (true) { end = t; break; }"],
  ["engine", "run ends when converged, whatever the horizon", "if (t >= horizon && orgs.every((o) => o.conn.converged())) {", "if (orgs.every((o) => o.conn.converged())) {"],
  ["engine", "a commit may land after the lease", 'else if (tCommit >= t + POLICY.leaseMs) fate = "LEASE";', 'else if (false) fate = "LEASE";'],
  ["engine", "a refused commit commits anyway", "queue.push(tCommit, PRI.COMMIT, () => conn.refused(turn, tCommit));", "queue.push(tCommit, PRI.COMMIT, () => conn.commit(turn, tReply, tCommit, false));"],
  ["engine", "restart does not kill the turn in flight", 'if (restart !== undefined) fate = restart <= tSend ? "BEFORE_SEND" : "AFTER_SEND";', 'if (false) fate = "OK";'],
  ["engine", "least recently served goes last", "a.row.lastTurn - b.row.lastTurn", "b.row.lastTurn - a.row.lastTurn"],
  ["engine", "seed not validated", "if (!Number.isSafeInteger(seed) || seed < 0 || seed > 0xffffffff) throw new Error(`BAD_SEED ${seed}`);", ""],
  // params
  ["params", "the pool is no longer scarce", "workers: 2, //", "workers: 4, //"],
  ["params", "the low quota is no longer low", "lowQuota: 2, //", "lowQuota: 30, //"],
  ["params", "breaker drifts from the source", "breakerMs: 60_000,", "breakerMs: 30_000,"],
  ["params", "a page may equal the overlap", "if (model.pageSize <= model.orderOverlap)", "if (false)"],
  ["params", "counts may be fractions", "if (INTEGERS.includes(key) && !Number.isInteger(value))", "if (false)"],
  // metrics
  ["metrics", "p95 rank rounded down", "Math.floor((percent * n + 99) / 100) - 1", "Math.floor((percent * n) / 100) - 1"],
  ["metrics", "the drain counted into the horizon", "horizon: part(reqs.filter((r) => r.t < run.horizonMs))", "horizon: part(reqs)"],
  ["metrics", "empty polls count lost answers", 'const empty = (r) => r.op === "ORDERS" && r.st === "SUCCESS" && !r.lost && r.n === 0;', 'const empty = (r) => r.op === "ORDERS" && r.st === "SUCCESS" && r.n === 0;'],
  // oracle
  ["oracle", "duplicate effect not checked", 'if (dups.length) bad("DUP_EFFECT"', 'if (false) bad("DUP_EFFECT"'],
  ["oracle", "same intent under a new key not checked", 'if (repeated.length) bad("DUP_INTENT"', 'if (false) bad("DUP_INTENT"'],
  ["oracle", "billing counted by key, not by intent", "const { count: writeIntents } = intents(writes, touch);", "const writeIntents = new Set(writes.map((r) => r.key)).size;"],
  ["oracle", "meter not compared", "if (claims.meterUnits !== logical.size + writeIntents)", "if (false)"],
  ["oracle", "double allocation not checked", 'if (doubled.length) bad("DOUBLE_ALLOC"', 'if (false) bad("DOUBLE_ALLOC"'],
  ["oracle", "other org's record not checked", 'if (!e.key.startsWith(prefix) || e.org !== org.id || !inRange(e.sku)) bad("CROSS_ORG", `effect ${e.key}`);', ""],
  ["oracle", "missing allocation not reported", 'if (missing.length) bad("ALLOC_MISSING"', 'if (false) bad("ALLOC_MISSING"'],
  ["oracle", "the reported shortage is taken as truth", "const give = Math.min(asked, stock[e.sku]);", "const give = e.alloc;"],
  ["oracle", "interventions not tied to the short orders", 'if (off.length || clones) bad("INTERVENTIONS"', 'if (false) bad("INTERVENTIONS"'],
  ["oracle", "unit conservation not checked", 'if (unbalanced.length) bad("CONSERVATION"', 'if (false) bad("CONSERVATION"'],
  ["oracle", "final scan not compared", 'if (drift) bad("STATE_MISMATCH"', 'if (false) bad("STATE_MISMATCH"'],
  ["oracle", "lost answer not checked", 'if (unflagged.length) bad("LOST_FLAG"', 'if (false) bad("LOST_FLAG"'],
  ["oracle", "commit after the lease not checked", 'if (late.length) bad("LEASE_COMMIT"', 'if (false) bad("LEASE_COMMIT"'],
  ["oracle", "fault exposure not guarded", "if (guard.missing.length) violations.push(", "if (false) violations.push("],
  ["oracle", "unconfirmed withdrawal not reported", 'if (open.length) bad("ZERO_UNCONFIRMED"', 'if (false) bad("ZERO_UNCONFIRMED"'],
  ["oracle", "confirmation inferred beyond the end", "const limit = endMs + (model.finalObserveMs ?? MODEL.finalObserveMs);", "const limit = Infinity;"],
  ["oracle", "a read costs nothing", "ms: k * cadence + cost, reads: k", "ms: k * cadence, reads: k"],
  ["oracle", "an oversale leaves negative stock", "truth = Math.max(0, truth + e.d);", "truth += e.d;"],
  // matrix and command line
  ["matrix", "a failed run enters a threshold", 'if (records.some((rec) => !rec.verdict.ok)) throw new Error("FAILED_RUN a failed run cannot enter a threshold");', ""],
  ["matrix", "mixed models enter a threshold", 'if (new Set(records.map((rec) => JSON.stringify(rec.config.model))).size > 1) throw new Error("MIXED_MODELS records come from different parameter sets");', ""],
  ["matrix", "a seed may repeat", "if (seen.has(id)) throw new Error(`DUPLICATE_SEED ${c.seed} in ${c.mode} ${c.fault} ${c.layout} ${c.size}`);", ""],
  ["matrix", "seed count not validated", 'count(seeds, "SEEDS", 1);', ""],
  ["../scripts/load", "a repeated parameter is accepted", "if (match[1] in model) throw new Error(`DUPLICATE_PARAM ${match[1]}`);", ""],
  ["../scripts/load", "a repeated list item is accepted", "if (new Set(picked).size !== picked.length) throw new Error(`DUPLICATE_${name} ${text}`);", ""],
];

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const repo = join(root, "..");
const work = fs.mkdtempSync(join(os.tmpdir(), "load-mutants-"));
const count = (output, label) => Number(output.match(new RegExp(`^ℹ ${label} (\\d+)$`, "m"))?.[1] ?? -1);
const only = process.argv[2] ? new RegExp(process.argv[2], "i") : null;

function run(label, file, from, to) {
  const dir = fs.mkdtempSync(join(work, "m-"));
  fs.cpSync(join(root, "load"), join(dir, "channel-connector/load"), { recursive: true });
  fs.cpSync(join(root, "scripts"), join(dir, "channel-connector/scripts"), { recursive: true });
  fs.cpSync(join(root, "package.json"), join(dir, "channel-connector/package.json"));
  fs.cpSync(join(repo, "runtime"), join(dir, "runtime"), { recursive: true, filter: (path) => !path.includes("node_modules") });
  fs.cpSync(join(repo, "progress/src"), join(dir, "progress/src"), { recursive: true });
  if (file !== undefined) {
    const target = join(dir, "channel-connector/load", `${file}.mjs`);
    const source = fs.readFileSync(target, "utf8");
    if (source.split(from).length !== 2) return { label, verdict: "STALE", detail: "pattern must match exactly once" };
    fs.writeFileSync(target, source.replace(from, () => to));
  }
  const { stdout, stderr, status, signal, error } = spawnSync(process.execPath,
    ["--test", "--test-concurrency=1", "--test-reporter=spec", "--test-timeout=120000", "load/load.test.mjs", "load/load-boundaries.test.mjs"],
    { cwd: join(dir, "channel-connector"), encoding: "utf8", timeout: 60_000, maxBuffer: 8 * 1024 * 1024 });
  const pass = count(stdout, "pass");
  const failed = count(stdout, "fail");
  // A run that crashed before reporting counts is not a kill.
  if (error || signal || status !== (failed ? 1 : 0) || pass < 0 || failed < 0 ||
    (file !== undefined && pass + failed !== baseline.pass) || /\b(?:SyntaxError|ReferenceError|ERR_TEST_FAILURE|test timed out)\b/.test(stdout)) return { label, verdict: "CRASHED", detail: stderr.slice(-300) };
  const names = [...stdout.matchAll(/^✖ (.+?) \(\d/gm)].map((match) => match[1]);
  return { label, verdict: failed > 0 && pass > 0 ? "KILLED" : failed ? "CRASHED" : "SURVIVED", detail: `${failed} red: ${names[0] ?? ""}`, pass, failed };
}

const baseline = run("baseline");
if (baseline.verdict !== "SURVIVED") {
  console.error("The unmutated copy is not green; mutation results would mean nothing.", baseline);
  process.exit(2);
}
console.log(`baseline green: ${baseline.pass} tests`);
const chosen = MUTANTS.filter(([, label]) => !only || only.test(label));
if (!chosen.length) {
  fs.rmSync(work, { recursive: true, force: true });
  throw new Error("No matching mutant");
}
const results = chosen.map(([file, label, from, to]) => {
  const result = run(label, file, from, to);
  console.log(`${result.verdict.padEnd(8)} ${result.label} - ${result.detail}`);
  return result;
});
fs.rmSync(work, { recursive: true, force: true });
const killed = results.filter((result) => result.verdict === "KILLED").length;
console.log(`${killed}/${results.length} mutants killed`);
process.exit(killed === results.length ? 0 : 1);
