import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { classify, parseTap, selectMutants } from "./cutover-verdict.mjs";

// Offline: each mutant breaks one cutover guard in a throwaway copy and only the test aimed at it runs.
// A mutant counts as KILLED only when that focused run has the baseline test count and every failure is an
// assertion (see cutover-verdict.mjs). A crash, a load error or a stray test is reported, never counted as a kill.
// Run all:    node --experimental-sqlite --test --test-concurrency=1 scripts/cutover-mutants.mjs
// Run a few (test key or label fragment; an unknown word fails):  CUTOVER_MUTANTS=reboot,drift node --experimental-sqlite --test --test-concurrency=1 scripts/cutover-mutants.mjs
const FILE = "scripts/cutover.mjs";
const TEST = "test/sqlite-cutover.test.mjs";
const T = {
  cutover: "^cutover drains", reboot: "^reboot gate", send: "^send gate", stale: "^a stale fence", replay: "^replay:", dirty: "^a dirty cursor",
  prior: "^a prior unknown", readback: "^failed readback", bind: "^evidence binding", late: "^a write that lands", seller: "^seller, workspace",
  scope: "^scope identity", refs: "^credential references", handoff: "^handoff refuses", rebuild: "^machine reconstruction", flight: "^in-flight work",
  exclusive: "^exclusive transfer", ambiguous: "^ambiguous transfers", preblock: "^pre-existing blocks", drift: "^drift:", activation: "^activation failure",
  rollback: "^rollback restores", destination: "^destination:", partial: "^partial boot", enable: "^enable:", cloudrefresh: "^cloud refresh", logcodes: "^the log carries",
};
// [label, test, from, to]: `from` must match exactly once.
const MUTANTS = [
  ["agent disable persisted", T.cutover, "  machine.setAgent(true);\n", ""],
  ["drain in-flight work", T.flight, "    while (this.inflight.size) await Promise.allSettled([...this.inflight]);\n", ""],
  ["close admission before the drain", T.flight, "  for (const w of [machine.worker, machine.refresh, cloud.writer, cloud.refresh]) w.closeAdmission(); // before the drain: no late send\n", ""],
  ["owner releases its lease", T.cutover, "    await this.store.release(this.fence);\n    await this.store.close();\n    this.running = false;", "    await this.store.close();\n    this.running = false;"],
  ["refresh unresolved refusal", T.handoff, 'if (this.unresolved) throw new CutoverError("REFRESH_UNRESOLVED"); // never replay an unknown refresh, running or not', ""],
  ["unresolved refresh checked only while running", T.rebuild, '    if (this.unresolved) throw new CutoverError("REFRESH_UNRESOLVED"); // never replay an unknown refresh, running or not\n    if (!this.running) return;', '    if (!this.running) return;\n    if (this.unresolved) throw new CutoverError("REFRESH_UNRESOLVED");'],
  ["old owner lease check", T.handoff, 'throw error.code === "LEASE_HELD" ? new CutoverError("WRITER_ALIVE") : error;', "throw error;"],
  ["seal source", T.cutover, 'if (mode !== "BLOCKED") await part.block(', "if (false) await part.block("],
  ["credential refs", T.refs, 'if (bad) throw new CutoverError("CREDENTIAL_REF_MISSING", bad);', ""],
  ["credential refs: unexpected extra", T.refs, "let bad = present.filter((ref) => !REQUIRED_REFS.includes(ref)).length;", "let bad = 0;"],
  ["credential refs: both required", T.refs, "!present.includes(ref) || !(await resolves(hasRef, ref))", "!(await resolves(hasRef, ref))"],
  ["credential refs: only literal true resolves", T.refs, "=== true;\nasync function checkRefs", "!== undefined;\nasync function checkRefs"],
  ["fidelity digest", T.late, "if (contentDigest(snapshot) !== sealed) throw", "if (false) throw"],
  ["evidence fingerprint", T.readback, "evidence.fingerprint === receipt.fingerprint && ", ""],
  ["evidence kind", T.readback, " && evidence.kind === receipt.kind", ""],
  ["terminal evidence", T.readback, '|| !["SUCCEEDED", "REJECTED"].includes(evidence.status)) continue;', ") continue;"],
  ["readback failure", T.readback, ".catch(() => null)", ".catch(() => ({ status: 'SUCCEEDED', fingerprint: receipt.fingerprint, kind: receipt.kind, operationId, scope }))"],
  ["evidence bound to the operation", T.bind, "evidence.operationId === operationId && ", ""],
  ["evidence bound to the full scope", T.bind, "sameScope(evidence.scope, scope) && ", ""],
  ["pending refusal", T.prior, "if (pending) throw", "if (false) throw"],
  ["dirty cursor refusal", T.dirty, "if (dirty) throw", "if (false) throw"],
  ["offer count", T.seller, " && found === EXPECTED_OFFERS && mapped.size === EXPECTED_OFFERS;", ";"],
  ["stored mappings all listed", T.seller, " && mapped.size === EXPECTED_OFFERS;", ";"],
  ["mappings only in offers", T.seller, "!stray && ", ""],
  ["offer shape", T.seller, "listed.every(offerShape) && ", ""],
  ["offer uniqueness", T.seller, " && new Set(listed.map((o) => o.sku)).size === EXPECTED_OFFERS && new Set(listed.map((o) => o.offerId)).size === EXPECTED_OFFERS", ""],
  ["seller check", T.seller, "view?.sellerId === SELLER && ", ""],
  ["workspace check", T.seller, "view.workspaceId === expected.workspaceId && ", ""],
  ["seller check refusal", T.seller, "if (!seller.ok) throw", "if (false) throw"],
  ["scope refusal", T.scope, 'if (bad.length || !snapshot.partitions.some((p) => p.scope.stream === "offers")) throw new CutoverError("SCOPE_MISMATCH", bad.length);', ""],
  ["scope fields", T.scope, "SCOPE_FIELDS.some((f) => scope[f] !== expected[f])", "false"],
  ["scope checked before sealing", T.scope, "    checkScopes(snapshot, env.expected);\n", ""],
  ["start gate on the source", T.reboot, "    assertActive(this.path); // durable, source-level: a lost LaunchAgent marker does not matter\n", ""],
  ["send gate on the source", T.send, "      assertActive(this.path);\n      const part", "      const part"],
  ["replay never re-dispatches", T.replay, "      if (!begun.created) return begun.receipt; // replay: the stored receipt answers, nothing is dispatched twice\n", ""],
  ["stale fence retry limited to stale codes", T.activation, "if (!STALE.has(error.code)) throw error;", ""],
  ["cloud writer stops before rollback", T.rollback, "  await cloud.writer.stop();\n", ""],
  ["transfer claimed once", T.exclusive, 'if (prior && prior.status !== "ABORTED") throw new CutoverError("TRANSFER_CLAIMED");', ""],
  ["abort recorded after a clean refusal", T.prior, 'if (ledger.status === "TRANSFERRING") advance(', "if (false) advance("],
  ["no blind retry after re-block", "^ambiguous re-block", 'p.blockReason === "RESTORED" && sealed[SCOPE_KEY(p.scope)] === p.revision', 'true'],
  ["abort proved by an inactive destination", T.ambiguous, '(await inactive(to, ledger.sealed)) ? "ABORTED" : "AMBIGUOUS"', '"ABORTED"'],
  ["unblocking marked before the loop", T.ambiguous, '      advance(from, transferId, "UNBLOCKING");\n', ""],
  ["enabled recorded", T.cutover, '      advance(from, transferId, "ENABLED");\n', ""],
  ["preblock refusal", T.preblock, 'if (unknown.length) throw new CutoverError("PREBLOCKED", unknown.length);', ""],
  ["preblock verified against the ledger", T.preblock, " && prior?.sealed[SCOPE_KEY(p.scope)] === p.revision", ""],
  ["verified preblock accepted", T.prior, '!(p.blockReason === "TRANSFER" && prior', "!(false && prior"],
  ["drift refusal", T.drift, 'if (drift) throw new CutoverError("SNAPSHOT_DRIFT");', ""],
  ["unblock pinned to the verified revision", T.ambiguous, "expectedRevision: p.revision, evidence });", "expectedRevision: (await store.scope(p.scope, fences.seller).read()).revision, evidence });"],
  ["partial unblock blocked again", T.ambiguous, '          await part.block({ restoreId, expectedRevision: revision, reason: "OPERATOR" }).catch(() => {});\n', ""],
  ["activation opens admission only at the end", T.activation, "  try {\n    cloud.check();\n    await cloud.writer.start();", "  cloud.writer.openAdmission();\n  try {\n    cloud.check();\n    await cloud.writer.start();"],
  ["activation failure stops workers", T.activation, "  for (const w of [cloud.writer, cloud.refresh]) await w.stop().catch(() => w.kill());\n", ""],
  ["activation failure blocks the destination", T.activation, 'const closed = await block(cloud.path, "cutover", "OPERATOR").then(() => true, () => false);', "const closed = false;"],
  ["activation failure recorded", T.activation, 'advance(result.from, result.transferId, "ACTIVATION_FAILED");', ""],
  ["machine keeps its marker", T.rebuild, "if (!existsSync(this.file)) writeFileSync(this.file, JSON.stringify({ disabled: false, path }), { mode: 0o600 });", "writeFileSync(this.file, JSON.stringify({ disabled: false, path }), { mode: 0o600 });"],
  ["machine keeps its restored path", T.rebuild, "const saved = this.agent().path;", "const saved = path;"],
  ["refresh unresolved is durable", T.rebuild, 'return this.flagFile ? existsSync(this.flagFile) : this.#unresolved;', 'return this.#unresolved;'],
  ["setPath persists", T.rebuild, "    writeFileSync(this.file, JSON.stringify({ ...this.agent(), path }), { mode: 0o600 });\n", ""],
  ["duplicate cutover refused before it closes admission", T.exclusive, '  if (claimed && claimed.status !== "ABORTED") throw new CutoverError("TRANSFER_CLAIMED");\n', ""],
  ["cutover destination paths agree", T.destination, '  check();\n  return { path, writer, refresh, mac, check };', '  return { path, writer, refresh, mac, check };'],
  ["rollback source paths agree", T.destination, 'resolve(w.path) !== path || (w.running && w.openedPath !== path)', 'w.running && w.openedPath !== path'],
  ["rollback is pinned to source ledger", "^rollback gate:", 'ledger.destination !== place(cloud.path) || ', ''],
  ["rollback re-checks flags after reference lookup", "^rollback gate:", '  check();\n  const transferId = randomBytes', '  const transferId = randomBytes'],
  ["partial boot stops what started", T.partial, "      for (const w of [this.worker, this.refresh]) await w.stop().catch(() => w.kill());\n", ""],
  ["partial boot closes admission", "^startup gate:", "    for (const w of [this.worker, this.refresh]) w.closeAdmission();\n", ""],
  ["target refresh checked before activation", "^target refresh:", '    await cloud.refresh.start();\n    cloud.check();', '    await cloud.refresh.start();'],
  ["target immutable across startup", "^pinned destination:", 'await failActivation(cloud, log, result, error);', 'await failActivation(env.cloud, log, result, error);'],
  ["enabled state re-verified after the unblock loop", T.enable, 'if (moved) throw new CutoverError("SNAPSHOT_DRIFT");', ''],
  ["partition proof includes revision and evidence", "^verified state:", 'p.evidence !== evidence ||\n              p.revision !== after.partitions[i].revision + 1 || ', ''],
  ["drift compares partition count first", T.drift, "const drift = fresh.partitions.length !== after.partitions.length || ", "const drift = "],
  ["refresh owner needs a durable flag", T.cloudrefresh, '    if (kind === "refresh" && !flagFile) throw new CutoverError("FLAG_REQUIRED");\n', ""],
  ["log codes allowlisted", T.logcodes, 'LOGGABLE.has(error?.code) ? error.code : "ERROR"', 'error?.code ?? "ERROR"'],
  ["setAgent keeps the path", T.rebuild, "JSON.stringify({ ...this.agent(), disabled })", "JSON.stringify({ disabled })"],
];

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const work = fs.mkdtempSync(join(os.tmpdir(), "progress-cutover-mutants-"));
const only = (process.env.CUTOVER_MUTANTS ?? "").split(",").filter(Boolean);
const chosen = selectMutants(MUTANTS, only, (pattern) => Object.keys(T).find((key) => T[key] === pattern));

function run(pattern, from, to) {
  const dir = fs.mkdtempSync(join(work, "m-"));
  for (const entry of ["src", "scripts", "test", "cli.mjs", "legacy.mjs", "legacy-snapshot.mjs", "package.json"]) fs.cpSync(join(root, entry), join(dir, entry), { recursive: true });
  if (from) {
    const source = fs.readFileSync(join(dir, FILE), "utf8");
    if (source.split(from).length !== 2) return { stale: true };
    fs.writeFileSync(join(dir, FILE), source.replace(from, () => to));
  }
  const { NODE_TEST_CONTEXT, ...env } = process.env;
  const { stdout } = spawnSync(process.execPath, ["--experimental-sqlite", "--test", "--test-concurrency=1", "--test-reporter=tap", `--test-name-pattern=${pattern}`, TEST], { cwd: dir, encoding: "utf8", env, timeout: 120000 });
  return { stdout };
}

const baselines = new Map(); // pattern -> { count, names }: the unmutated focused run, which must be fully green
function baseline(pattern) {
  if (!baselines.has(pattern)) {
    const { stdout } = run(pattern);
    const { total, pass, tests } = parseTap(stdout);
    assert.ok(total > 0 && pass === total, `baseline for ${pattern} must run and pass: ${stdout.slice(-300)}`);
    baselines.set(pattern, { count: total, names: tests.map((t) => t.name) });
  }
  return baselines.get(pattern);
}

after(() => fs.rmSync(work, { recursive: true, force: true }));

for (const [label, pattern, from, to] of chosen)
  test(`mutant: ${label}`, (t) => {
    const base = baseline(pattern);
    const result = run(pattern, from, to);
    assert.ok(!result.stale, `${label}: pattern must match exactly once (STALE)`);
    const verdict = classify(result.stdout, base);
    t.diagnostic(`${verdict.verdict} - ${verdict.detail}`);
    assert.equal(verdict.verdict, "KILLED", `${label}: ${verdict.verdict} - ${verdict.detail}`);
  });
