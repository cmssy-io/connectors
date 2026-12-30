import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// Each mutant breaks one guard in a throwaway copy of the package; the suite must turn red for it.
const MUTANTS = [
  ["restore generation", "src/contract.mjs", "if ((restoreId ?? null) !== head.restoreId)", "if (false)"],
  ["revision precondition", "src/contract.mjs", "if (head.revision !== expectedRevision)", "if (false)"],
  ["fingerprint equivalence", "src/contract.mjs", "existing.fingerprint !== intent.fingerprint || ", ""],
  ["kind equivalence", "src/contract.mjs", " || existing.kind !== intent.kind", ""],
  ["blocked intent", "src/contract.mjs", 'if (head.mode === "BLOCKED") fail("BLOCKED", "dispatch', 'if (false) fail("BLOCKED", "dispatch'],
  ["blocked progress", "src/contract.mjs", 'if (head.mode === "BLOCKED") fail("BLOCKED", "progress', 'if (false) fail("BLOCKED", "progress'],
  ["unresolved work", "src/contract.mjs", 'if (pending) fail("UNRESOLVED"', 'if (false) fail("UNRESOLVED"'],
  ["outcome without intent", "src/contract.mjs", "if (pending < 0)", "if (false)"],
  ["cycle rewind", "src/contract.mjs", " || cycle.offset < before.offset", ""],
  ["cycle resize", "src/contract.mjs", "cycle.total !== before.total || ", ""],
  ["unblock with work in flight", "src/contract.mjs", "if (head.pending) fail", "if (false) fail"],
  ["double block", "src/contract.mjs", 'if (head.mode === "BLOCKED") fail("MODE_CONFLICT"', 'if (false) fail("MODE_CONFLICT"'],
  ["field whitelist", "src/contract.mjs", "Object.keys(value).every((key) => Object.hasOwn(spec, key))", "true"],
  ["cycle bound", "src/contract.mjs", "cycleShape(value) && value.offset <= value.total", "cycleShape(value)"],
  ["repeated rows in a commit", "src/contract.mjs", "!distinct(outcomes.map((row) => row.operationId)) ||", ""],
  ["snapshot digest", "src/contract.mjs", "if (sealed.digest !== snapshot.digest)", "if (false)"],
  ["snapshot invariants", "src/contract.mjs", "if (violations(partition).length)", "if (false)"],
  ["snapshot duplicate partition", "src/contract.mjs", "if (!distinct(sealed.partitions.map((row) => keyOf(row.scope))))", "if (false)"],
  ["restore blocks", "src/contract.mjs", 'head: { ...head, restoreId, mode: "BLOCKED", blockReason: "RESTORED", evidence: null }', "head"],
  ["new partition after restore", "src/contract.mjs", 'const restored = origin === "RESTORED";', "const restored = false;"],
  ["snapshot field whitelist", "src/contract.mjs", "...pick(partition, STATE),\n  cycle:", "...partition,\n  cycle:"],
  ["scope in the partition key", "src/contract.mjs", "JSON.stringify(Object.values(scope))", "JSON.stringify(Object.values(scope).slice(0, 4))"],
  ["outcome inside the transaction", "src/mongo.mjs", "outcomeRevision: next.revision } },\n                { session },", "outcomeRevision: next.revision } },\n                {},"],
  ["mapping inside the transaction", "src/mongo.mjs", "{ upsert: true, session }", "{ upsert: true }"],
  ["intent serialized on the head", "src/mongo.mjs", "await swap(session, current, plan.head);\n            await receipts", "await receipts"],
  ["receipt scoped to its partition", "src/mongo.mjs", "receipts.findOne({ k, operationId: intent.operationId }", "receipts.findOne({ operationId: intent.operationId }"],
  ["outcome scoped to pending", "src/mongo.mjs", '{ k, operationId, status: "PENDING" }', "{ k, operationId }"],
  ["restore into an empty store", "src/mongo.mjs", "for (const collection of [meta, heads, receipts, mappings])\n            if (await collection.countDocuments({}, { session, limit: 1 })) notEmpty();", ""],
  ["storage whitelist", "src/mongo.mjs", "additionalProperties: false", "additionalProperties: true"],
  ["unique remote mapping", "src/mongo.mjs", "{ k: 1, remoteId: 1 }, { unique: true }", "{ k: 1, remoteId: 1 }, {}"],
];

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const work = fs.mkdtempSync(join(os.tmpdir(), "progress-mutants-"));
const count = (output, label) => Number(output.match(new RegExp(`^ℹ ${label} (\\d+)$`, "m"))?.[1] ?? -1);

function run(label, file, from, to) {
  const dir = fs.mkdtempSync(join(work, "m-"));
  for (const entry of ["src", "conformance", "test", "package.json"]) fs.cpSync(join(root, entry), join(dir, entry), { recursive: true });
  fs.symlinkSync(join(root, "node_modules"), join(dir, "node_modules"));
  if (file) {
    const source = fs.readFileSync(join(dir, file), "utf8");
    if (source.split(from).length !== 2) return { label, verdict: "STALE", detail: "pattern must match exactly once" };
    fs.writeFileSync(join(dir, file), source.replace(from, () => to));
  }
  const { stdout, stderr } = spawnSync(process.execPath, ["--test", "--test-reporter=spec", "test/mongo.test.mjs", "test/mongo-fixes.test.mjs"], { cwd: dir, encoding: "utf8" });
  const pass = count(stdout, "pass");
  const failed = count(stdout, "fail");
  // A run that crashed before reporting counts is not a kill.
  if (pass < 0 || failed < 0) return { label, verdict: "CRASHED", detail: stderr.slice(-300) };
  const names = [...stdout.matchAll(/^\s+✖ (.+?) \(\d/gm)].map((match) => match[1]);
  return { label, verdict: failed > 0 && pass > 0 ? "KILLED" : failed ? "CRASHED" : "SURVIVED", detail: `${failed} red: ${names[0] ?? ""}`, pass, failed };
}

const baseline = run("baseline", null);
if (baseline.verdict !== "SURVIVED") {
  console.error("The unmutated copy is not green; mutation results would mean nothing.", baseline);
  process.exit(2);
}
console.log(`baseline green: ${baseline.pass} tests`);
const results = MUTANTS.map((mutant) => {
  const result = run(...mutant);
  console.log(`${result.verdict.padEnd(8)} ${result.label} - ${result.detail}`);
  return result;
});
fs.rmSync(work, { recursive: true, force: true });
const killed = results.filter((result) => result.verdict === "KILLED").length;
console.log(`${killed}/${results.length} mutants killed`);
process.exit(killed === results.length ? 0 : 1);
