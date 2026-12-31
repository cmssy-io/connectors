import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// Each mutant drops one guard of the lifecycle, the doctor, the manifest reader
// or the signal verifier in a throwaway copy. The fixtures must turn red for it.
// The working tree is never edited.
const MUTANTS = [
  ["src/lifecycle.mjs", "unresolved journal ignored at start", "if (connector.unresolved().length) throw unknown();\n    let summary;", "let summary;"],
  ["src/lifecycle.mjs", "a command for the operator reported as success", "if (summary.needsOperator.length && connector.unresolved().length) throw unknown();", ""],
  ["src/lifecycle.mjs", "a refusal treated as an outage", 'if (!isOutcomeUnknown(error)) return failed(FAILURES[error.code] ?? "FAILED");', ""],
  ["src/lifecycle.mjs", "refusal code dropped", 'FORBIDDEN: "AUTH_FAILED",', ""],
  ["src/lifecycle.mjs", "UNAUTHORIZED not classified", 'UNAUTHORIZED: "AUTH_FAILED",', ""],
  ["src/config.mjs", "UNAUTHORIZED not a known refusal", '  "UNAUTHORIZED",\n', ""],
  ["src/connector.mjs", "claim after lease loss", "if ((live && !(await live())) || (permit && !(clock().getTime() < permit.deadlineMs)))", "if (permit && !(clock().getTime() < permit.deadlineMs))"],
  ["src/connector.mjs", "report after lease loss", "polling = true;\n        await live();", "polling = true;"],
  ["src/lifecycle.mjs", "success with unsettled work", "const inFlight = connector.inFlight();", "const inFlight = 0;"],
  ["src/lifecycle.mjs", "pending before claim never recovers", ', "NOT_CLAIMED"', ""],
  ["src/connector.mjs", "no deadline after the poll", "if (!go || !(clock().getTime() < budget.deadlineMs)) return guard ? applying : record(key, entry);", "if (!go) return guard ? applying : record(key, entry);"],
  ["src/connector.mjs", "announce past pause", "if (live && !(await live())) return null;", ""],
  ["src/connector.mjs", "categories past pause", "if (live && !(await live())) return false;\n      try {", "try {"],
  ["src/connector.mjs", "schema past pause", "if (live && !(await live())) return false;\n        const result = await listings.reportSchema", "const result = await listings.reportSchema"],
  ["src/connector.mjs", "no gate directly before the write", "if (!go || !(clock().getTime() < budget.deadlineMs)) return guard ? applying : record(key, entry);", ""],
  ["src/connector.mjs", "gated claim left APPLYING", "if (!go || !(clock().getTime() < budget.deadlineMs)) return guard ? applying : record(key, entry);", "if (!go || !(clock().getTime() < budget.deadlineMs)) return applying;"],
  ["src/connector.mjs", "lost gate leaves APPLYING", "if (!guard) await record(key, entry);\n      throw error;", "throw error;"],
  ["src/lifecycle.mjs", "turns overlap", "const next = tail.then(work);", "const next = work();"],
  ["src/lifecycle.mjs", "readback outlives the lease", 'await within(readback(current).catch(() => null), left);', 'await readback(current).catch(() => null);'],
  ["src/lifecycle.mjs", "lost write reported as an outage", "if (connector.unresolved().length || connector.inFlight()) throw unknown();", ""],
  ["src/lifecycle.mjs", "every outage quarantines", 'return failed("UNAVAILABLE");', "throw unknown();"],
  ["src/lifecycle.mjs", "foreign stream succeeds", 'if (!LIFECYCLE_STREAMS.includes(stream)) return failed("FAILED");', ""],
  ["src/lifecycle.mjs", "zero changes reported as a change", "changed: announced || categories || schemas > 0 || commands.length > 0", "changed: true"],
  ["src/lifecycle.mjs", "RECOVER acknowledged unread", "ack: open === 0", "ack: true"],
  ["src/lifecycle.mjs", "failed readback counts as settled", '.catch(() => "UNKNOWN")', '.catch(() => "SUCCEEDED")'],
  ["src/lifecycle.mjs", "in-flight write ignored by RECOVER", "for (const commandId of await connector.pending())", "for (const commandId of connector.unresolved())"],
  ["src/lifecycle.mjs", "refused command reported as success", "if (refused) return failed(FAILURES[refused.reason] ?? \"FAILED\");", ""],
  ["src/lifecycle.mjs", "session liveness not asked", "summary = await connector.sync({ live, stopOnUnknown: true });", "summary = await connector.sync({ stopOnUnknown: true });"],
  ["src/lifecycle.mjs", "batch continues past unknown", "summary = await connector.sync({ live, stopOnUnknown: true });", "summary = await connector.sync({ live });"],
  ["src/connector.mjs", "write not fenced", "if (live && !(await live())) return entry;", ""],
  ["src/connector.mjs", "claim not fenced", "if (live && !(await live())) return (halted = true), false;", ""],
  ["src/connector.mjs", "managed lifecycle surface missing", "    inFlight: () => run.commands()", "    inFlightX: () => run.commands()"],
  ["src/doctor.mjs", "non-boolean preflight accepted", 'if (typeof allowed !== "boolean") throw new Error("unexpected answer");', ""],
  ["src/lifecycle.mjs", "RECOVER never answered", 'return view.command?.action === "RECOVER" ? recover(startedAt) : view;', "return view;"],
  ["src/doctor.mjs", "green report allows a transfer", "automaticTransfer: false", 'automaticTransfer: checks.every((check) => check.status !== "FAIL")'],
  ["src/doctor.mjs", "declared class reported as proven", 'return row(name, "CLAIM", "CLAIMED", claim +', 'return row(name, "PASS", "VERIFIED", claim +'],
  ["src/doctor.mjs", "NONE treated as a guarantee", 'if (claim === "NONE")', "if (false)"],
  ["src/doctor.mjs", "unknown class accepted", "if (!GUARANTEES.includes(claim))", "if (false)"],
  ["src/doctor.mjs", "over-declared operation passes", "...(engine.operations[operation]?.includes(contractVersion) ? [] : [`${operation} v${contractVersion}`]),", ""],
  ["src/doctor.mjs", "unverified signals pass", "...(webhooks.length && !engine.signals ? [`signals for ${operation}`] : []),", ""],
  ["src/doctor.mjs", "schema not checked", "validateManifest(manifest);\n  } catch {", "} catch {"],
  ["src/doctor.mjs", "malformed generation accepted", 'if (!claimableGeneration(generation)) throw new Error("unexpected answer");', ""],
  ["src/doctor.mjs", "answer with an extra field accepted", "Object.keys(value).length === 1 && ", ""],
  ["src/doctor.mjs", "preflight of nothing passes", 'if (!operations.length) return ["UNVERIFIED", "NONE", "no valid manifest, so no operation to ask about"];', ""],
  ["src/doctor.mjs", "refused operation not listed", "if (!allowed) refused.push(operation);", ""],
  ["src/doctor.mjs", "fingerprint format unchecked", " || !HASH.test(fingerprint)", ""],
  ["src/doctor.mjs", "missing execute fails an old client", 'return [row("runtime", "UNVERIFIED", "NONE", "this SDK build', 'return [row("runtime", "FAIL", "NONE", "this SDK build'],
  ["src/doctor.mjs", "token left in a detail", "describeError(error, secrets)", "describeError(error)"],
  ["src/doctor.mjs", "unverified check marked verified", '["PASS", "WARN"].includes(check.status) ? "VERIFIED" : "NONE"', '"VERIFIED"'],
  ["src/manifest.mjs", "unknown schema keyword skipped", "if (unknown || ", "if ("],
  ["src/manifest.mjs", "extra keys allowed", "(rule.additionalProperties === false && Object.keys(value).some((key) => !Object.hasOwn(properties, key))) ||", ""],
  ["src/manifest.mjs", "const unchecked", 'if ("const" in rule && value !== rule.const) return false;', ""],
  ["src/manifest.mjs", "enum unchecked", "if (rule.enum && !rule.enum.includes(value)) return false;", ""],
  ["src/manifest.mjs", "type unchecked", "if (rule.type && !TYPES[rule.type](value)) return false;", ""],
  ["src/manifest.mjs", "pattern unchecked", '(rule.pattern !== undefined && !new RegExp(rule.pattern, "u").test(value))', "false"],
  ["src/manifest.mjs", "length unchecked", "(rule.maxLength !== undefined && [...value].length > rule.maxLength) ||", ""],
  ["src/manifest.mjs", "required unchecked", "(rule.required ?? []).some((key) => !Object.hasOwn(value, key)) ||", ""],
  ["src/manifest.mjs", "repeated items allowed", "(rule.uniqueItems && !distinct(value)) ||", ""],
  ["src/manifest.mjs", "repeats compared by key order", "Object.fromEntries(Object.entries(item).sort(([a], [b]) => (a < b ? -1 : 1)))", "item"],
  ["src/manifest.mjs", "too few items", "value.length < (rule.minItems ?? 0) || ", ""],
  ["src/manifest.mjs", "too many items", "value.length > (rule.maxItems ?? Infinity) ||", ""],
  ["src/manifest.mjs", "items unchecked", "(rule.items && !value.every((item) => matches(item, rule.items, root)))", "false"],
  ["src/manifest.mjs", "one operation declared twice", '!unique(value.capabilities, "operation") || ', ""],
  ["src/manifest.mjs", "one config key declared twice", ' || !unique(value.config, "key")', ""],
  ["src/manifest.mjs", "unbounded document", 'if (raw.length > MANIFEST_MAX_BYTES) throw new TypeError("Invalid connector manifest");', ""],
  ["src/signal.mjs", "replay accepted", " || !(Math.abs(now - sentAt) <= toleranceMs)", ""],
  ["src/signal.mjs", "timestamp from the future accepted", "Math.abs(now - sentAt)", "(now - sentAt)"],
  ["src/signal.mjs", "age limit exclusive", "<= toleranceMs", "< toleranceMs"],
  ["src/signal.mjs", "body signed without its timestamp", ".update(`${sentAt}.${body}`)", ".update(body)"],
  ["src/signal.mjs", "unsigned signal accepted", "if (!signed) return null;", ""],
  ["src/signal.mjs", "first secret only", "secrets.some((secret)", "secrets.slice(0, 1).some((secret)"],
  ["src/signal.mjs", "first signature only", "sent.some((signature)", "sent.slice(0, 1).some((signature)"],
  ["src/signal.mjs", "envelope shape unchecked", "Object.keys(signal).length === FIELDS.length && FIELDS.every((field) => Object.hasOwn(signal, field))", "true"],
];
// managed.test.mjs proves the real managed connector carries the lifecycle surface.
const TESTS = ["test/doctor.test.mjs", "test/signal.test.mjs", "conformance/lifecycle.test.mjs", "test/managed.test.mjs", "test/recovery.test.mjs"];
const COPIED = [
  "progress/src", "progress/package.json",
  "channel-connector/src", "channel-connector/conformance", "channel-connector/test", "channel-connector/package.json",
  "channel-connector/manifest.json", "runtime/index.mjs", "runtime/fake-cmssy.mjs", "manifest/schema.json", "manifest/examples",
];

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const work = fs.mkdtempSync(join(os.tmpdir(), "lifecycle-mutants-"));
const count = (output, label) => Number(output.match(new RegExp(`^ℹ ${label} (\\d+)$`, "m"))?.[1] ?? -1);

let baseline = null;
function run(file, label, from, to) {
  const dir = fs.mkdtempSync(join(work, "m-"));
  for (const entry of COPIED) fs.cpSync(join(root, entry), join(dir, entry), { recursive: true });
  const cwd = join(dir, "channel-connector");
  if (from !== undefined) {
    const source = fs.readFileSync(join(cwd, file), "utf8");
    if (source.split(from).length !== 2) return { label, verdict: "STALE", detail: "pattern must match exactly once" };
    fs.writeFileSync(join(cwd, file), source.replace(from, () => to));
  }
  const { stdout, stderr, status, signal, error } = spawnSync(process.execPath,
    ["--experimental-sqlite", "--test", "--test-concurrency=1", "--test-reporter=spec", "--test-timeout=30000", ...TESTS],
    { cwd, encoding: "utf8", timeout: 600_000 });
  const pass = count(stdout, "pass");
  const failed = count(stdout, "fail");
  const cancelled = count(stdout, "cancelled");
  // Only a run that finished and counted every test can say anything. A crashed
  // adapter, a timeout or a file that never loaded is not a kill.
  if (error || signal || ![0, 1].includes(status) || pass < 0 || failed < 0 || cancelled !== 0)
    return { label, verdict: "CRASHED", detail: `status ${status ?? signal ?? error?.code}: ${stderr.slice(-300)}` };
  if (baseline && pass + failed !== baseline.pass + baseline.failed)
    return { label, verdict: "CRASHED", detail: `ran ${pass + failed} tests, the baseline ran ${baseline.pass + baseline.failed}` };
  if ((status === 0) !== (failed === 0)) return { label, verdict: "CRASHED", detail: "exit status disagrees with the counts" };
  const names = [...stdout.matchAll(/^\s*✖ (.+?) \(\d/gm)].map((match) => match[1]);
  return { label, verdict: failed > 0 ? "KILLED" : "SURVIVED", detail: `${failed} red: ${names[0] ?? ""}`, pass, failed };
}

baseline = run(undefined, "baseline");
if (baseline.verdict !== "SURVIVED" || baseline.pass < 1) {
  console.error("The unmutated copy is not a valid green run; mutation results would mean nothing.", baseline);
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
