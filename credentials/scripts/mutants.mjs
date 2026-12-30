import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// Each mutant breaks one guard in a throwaway copy of the package; the suite must turn red for it.
const MUTANTS = [
  ["unconfirmed settlement", "src/vault.mjs", 'if (error?.code === "SUPERSEDED") throw error;', 'throw error;'],
  ["claim before dispatch", "src/vault.mjs", 'if (await save(row.revision, "REFRESHING", null, claim, row.keyId)) {', 'if ((await save(row.revision, "REFRESHING", null, claim, row.keyId)) || true) {'],
  ["late refresh result", "src/vault.mjs", 'if (row?.state !== "REFRESHING" || row.claim !== claim) fail', "if (!row) fail"],
  ["claim identity", "src/vault.mjs", " || row.claim !== claim", ""],
  ["unresolved refresh blocks", "src/vault.mjs", 'if (row.state === "REFRESHING") fail', "if (false) fail"],
  ["verify before login is stored", "src/vault.mjs", "await verified(verify, tokens.accessToken);", ""],
  ["verify before a rotation is served", "src/vault.mjs", "await verified(verify, row.tokens.accessToken);", ""],
  ["login at the revision it read", "src/vault.mjs", 'await save(expected, "ACTIVE", tokens)', 'await save(await revision(), "ACTIVE", tokens)'],
  ["login from before a disconnect", "src/vault.mjs", "startedAtRevision !== undefined && startedAtRevision !== expected", "false"],
  ["disconnect over nothing", "src/vault.mjs", 'if (await save(await revision(), "DISCONNECTED")) return;', 'if (!(await revision()) || (await save(await revision(), "DISCONNECTED"))) return;'],
  ["callback error stays private", "src/vault.mjs", 'fail("REFRESH_UNRESOLVED", "the refresh outcome is unknown, authorize again");', 'fail("REFRESH_UNRESOLVED", String(error?.message));'],
  ["rotation expired during verify", "src/vault.mjs", "if (rotated && row.tokens.expiresAt <= timeOf(now())) fail", "if (false) fail"],
  ["expiry margin", "src/vault.mjs", " + EXPIRY_MARGIN_MS)) return", ")) return"],
  ["revoked grant is wiped", "src/vault.mjs", 'await settle(claim, "REAUTH");', 'await settle(claim, "ACTIVE", tokens);'],
  ["seal bound to scope", "src/contract.mjs", "[SEAL_FORMAT, k, row.revision,", "[SEAL_FORMAT, row.revision,"],
  ["seal bound to revision", "src/contract.mjs", "[SEAL_FORMAT, k, row.revision,", "[SEAL_FORMAT, k,"],
  ["seal bound to state", "src/contract.mjs", "row.revision, row.state,", "row.revision,"],
  ["whole scope in the grant key", "src/contract.mjs", 'Object.values(check("scope", input, SCOPE))', 'Object.values(check("scope", input, SCOPE)).slice(0, 5)'],
  ["field whitelist", "src/contract.mjs", "if (!Object.keys(value).every((key) => Object.hasOwn(spec, key))) fail", "if (false) fail"],
  ["key length", "src/contract.mjs", "bytes.length !== 32 || ", ""],
  ["sqlite revision swap", "src/sqlite.mjs", "WHERE k = ? AND revision = ?", "WHERE k = ? AND ? > 0"],
  ["sqlite insert never overwrites", "src/sqlite.mjs", "ON CONFLICT (k) DO NOTHING", "ON CONFLICT (k) DO UPDATE SET revision = excluded.revision, state = excluded.state, claim = excluded.claim, key_id = excluded.key_id, sealed = excluded.sealed"],
  ["sqlite private file", "src/sqlite.mjs", "owned(stat, 0o077)", "owned(stat, 0)"],
  ["sqlite claim only while refreshing", "src/sqlite.mjs", "(state = 'REFRESHING') = (claim IS NOT NULL)", "1"],
  ["mongo revision swap", "src/mongo.mjs", "{ _id: k, revision: expectedRevision }", "{ _id: k }"],
  ["mongo storage whitelist", "src/mongo.mjs", "additionalProperties: false", "additionalProperties: true"],
  ["secret closed to other users", "src/secrets.mjs", "stat.mode & 0o027", "stat.mode & 0o020"],
  ["secret stays inside its mount", "src/secrets.mjs", "if (!file.startsWith(root + sep)) unsafe", "if (false) unsafe"],
  ["secret single link", "src/secrets.mjs", " || stat.nlink !== 1", ""],
];

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const work = fs.mkdtempSync(join(os.tmpdir(), "credentials-mutants-"));
const count = (output, label) => Number(output.match(new RegExp(`^ℹ ${label} (\\d+)$`, "m"))?.[1] ?? -1);

function run(label, file, from, to) {
  const dir = fs.mkdtempSync(join(work, "m-"));
  for (const entry of ["src", "conformance", "test", "index.mjs", "package.json"]) fs.cpSync(join(root, entry), join(dir, entry), { recursive: true });
  fs.symlinkSync(join(root, "node_modules"), join(dir, "node_modules"));
  if (file) {
    const source = fs.readFileSync(join(dir, file), "utf8");
    if (source.split(from).length !== 2) return { label, verdict: "STALE", detail: "pattern must match exactly once" };
    fs.writeFileSync(join(dir, file), source.replace(from, () => to));
  }
  // Run both adapters once. Shared guards use the same conformance cases on SQLite.
  const cases = !file ? ["test/*.test.mjs"] : file === "src/mongo.mjs" ? ["test/mongo.test.mjs"] : ["test/sqlite.test.mjs", "test/secrets.test.mjs"];
  const { stdout, stderr } = spawnSync(process.execPath, ["--test", "--test-reporter=spec", "--test-timeout=30000", ...cases], { cwd: dir, encoding: "utf8" });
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
