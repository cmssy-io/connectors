import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import { dirname, join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

// Offline twin of mutants.mjs for operator resolution: SQLite only, no MongoDB. Each mutant breaks one guard in a throwaway copy.
const FILE = "src/recovery.mjs";
const TESTS = ["test/sqlite-resolution.test.mjs"];
const ECHO = "[request.fingerprint, intent.fingerprint, approvalFingerprint]";
const AUDIT = "status, receiptId, actor, evidenceDigest])).digest";
const MUTANTS = [
  ["restored intent", "row.generation !== null && ", ""],
  ["inspect authority", '  await check("INSPECT");\n', ""],
  ["readback authority", "    await check(phase);\n    const started", "    const started"],
  ["settle authority", '    await check("SETTLE");\n', ""],
  ["terminal status", '|| !["SUCCEEDED", "REJECTED"].includes(status)) return null;', ") return null;"],
  ["exact reply", "if (!isDeepStrictEqual(identity, request) || ", "if ("],
  ["operator gate", "(!operator || await operator(phase, request) === true)", "true"],
  ["grant allowed", "allowed === true && operation === RESOLVE", "operation === RESOLVE"],
  ["grant operation", "operation === RESOLVE && ", ""],
  ["grant actor", "grantee === actor && ", ""],
  ["grant evidence", "approved === evidenceDigest &&", ""],
  ["grant exact request", "isDeepStrictEqual(granted, target);", "true;"],
  ["entry actor", "recorder !== actor || ", ""],
  ["entry evidence", " || recorded !== evidenceDigest", ""],
  ["receiver receipt required", 'const receiptId = validId("receiptId", reply.receiptId);', "const receiptId = reply.receiptId;"],
  ["zero digest", " || /^0+$/.test(evidenceDigest)", ""],
  ["echo of the request fingerprint", ECHO, "[intent.fingerprint, approvalFingerprint]"],
  ["echo of the stored intent digest", ECHO, "[request.fingerprint, approvalFingerprint]"],
  ["echo of the approval", ECHO, "[request.fingerprint, intent.fingerprint]"],
  ["digest type", '  if (typeof evidenceDigest !== "string" || !PATTERNS.digest.test(evidenceDigest) || /^0+$/', "  if (!PATTERNS.digest.test(evidenceDigest) || /^0+$/"],
  ["digest shape", "!PATTERNS.digest.test(evidenceDigest) || /^0+$/", "/^0+$/"],
  ["evidence source", ' || typeof evidence !== "function")', ")"],
  ["actor shape", '  validId("actor", actor);\n', ""],
  ["operator code", 'operator ? "OPERATOR" : phase', "phase"],
  ["deferred code", 'outcome.result.code += "_DEFERRED";', 'outcome.result.code = "READBACK_DEFERRED";'],
  ["audit binds the request", '["resolution-v1", request, ', '["resolution-v1", '],
  ["audit binds the cursor", "request, cursor ?? null, status", "request, status"],
  ["audit binds the outcome", "cursor ?? null, status, receiptId", "cursor ?? null, receiptId"],
  ["audit binds the receiver receipt", AUDIT, "status, actor, evidenceDigest])).digest"],
  ["audit binds the actor", AUDIT, "status, receiptId, evidenceDigest])).digest"],
  ["audit binds the evidence", AUDIT, "status, receiptId, actor])).digest"],
  ["receipt stores the audit digest", "receiptId: auditOf(target, cursor, { status: reply.status, receiptId, actor, evidenceDigest }) };", "receiptId };"],
  ["resolution cannot dispatch", "authorize, readback }, operator, prepared);", "authorize, readback, dispatch: readback }, operator, prepared);"],
  ["auditor status", 'if (!["SUCCEEDED", "REJECTED"].includes(status) || typeof', "if (typeof"],
  ["auditor digest", 'includes(status) || typeof evidenceDigest !== "string" || !PATTERNS.digest.test(evidenceDigest))\n    fail', "includes(status))\n    fail"],
  ["auditor receipt", 'receiptId: validId("receiptId", receiptId), actor, evidenceDigest });', "receiptId, actor, evidenceDigest });"],
];

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const work = fs.mkdtempSync(join(os.tmpdir(), "progress-recovery-mutants-"));
const count = (output, label) => Number(output.match(new RegExp(`^ℹ ${label} (\\d+)$`, "m"))?.[1] ?? -1);

function run(label, from, to) {
  const dir = fs.mkdtempSync(join(work, "m-"));
  for (const entry of ["src", "conformance", "test", "package.json"]) fs.cpSync(join(root, entry), join(dir, entry), { recursive: true });
  fs.symlinkSync(join(root, "node_modules"), join(dir, "node_modules"));
  if (from) {
    const source = fs.readFileSync(join(dir, FILE), "utf8");
    if (source.split(from).length !== 2) return { label, verdict: "STALE", detail: "pattern must match exactly once" };
    fs.writeFileSync(join(dir, FILE), source.replace(from, () => to));
  }
  // Without this a nested runner reports to its parent and prints no counts.
  const { NODE_TEST_CONTEXT, ...env } = process.env;
  const { stdout, stderr } = spawnSync(process.execPath, ["--test", "--test-reporter=spec", ...TESTS], { cwd: dir, encoding: "utf8", env });
  const pass = count(stdout, "pass");
  const failed = count(stdout, "fail");
  // A run that crashed before reporting counts is not a kill.
  if (pass < 1 || failed < 0) return { label, verdict: "CRASHED", detail: stderr.slice(-300) };
  const names = [...new Set([...stdout.matchAll(/^✖ (.+?) \(\d/gm)].map((match) => match[1]))];
  return { label, verdict: failed > 0 && pass > 0 ? "KILLED" : failed ? "CRASHED" : "SURVIVED", detail: `${failed} red: ${names.join(" | ")}`, pass, failed };
}

after(() => fs.rmSync(work, { recursive: true, force: true }));

let baseline;
before(() => {
  baseline = run("baseline");
  assert.equal(baseline.verdict, "SURVIVED", `mutation results would mean nothing: ${baseline.detail}`);
});

for (const mutant of MUTANTS)
  test(`mutant: ${mutant[0]}`, (t) => {
    const result = run(...mutant);
    assert.equal(result.pass + result.failed, baseline.pass, result.verdict + ": " + result.detail);
    t.diagnostic(`${result.verdict} - ${result.detail}`);
    assert.equal(result.verdict, "KILLED", `${mutant[0]}: ${result.detail}`);
  });
