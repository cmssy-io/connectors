import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// Each mutant breaks one guard of the worker client in a throwaway copy; the suite must turn red for it.
const MUTANTS = [
  ["usage defaults off", "meterUsage = false", "meterUsage = true"],
  ["usage boolean only", 'typeof meterUsage !== "boolean" || ', ""],
  ["usage on invalid results", 'await report({ observed: "UNKNOWN", inFlight: 1, ack: false, streams }, usage);', 'await report({ observed: "UNKNOWN", inFlight: 1, ack: false, streams });'],
  ["usage on SYNC_NOW", 'view.command?.action === "SYNC_NOW" && usage.length', "false"],
  ["usage on completed checks", "ack: start.command !== null, streams }, usage);", "ack: start.command !== null, streams });"],
  ["usage on uncertain checks", "return report({ observed: \"UNKNOWN\", inFlight: 1, ack: false, streams }, usage);", "return report({ observed: \"UNKNOWN\", inFlight: 1, ack: false, streams });"],
  ["errors fail closed", '"errors" in data', "false"],
  ["envelope whitelist", 'if (!exact(data, ["integration"]) || !exact(data.integration, [field]))', "if (!data?.integration || !(field in data.integration))"],
  ["view field whitelist", 'exact(view, ["command", "desired", "enabled", "fingerprint", "generation", "unknown", "version"]) &&', "view != null &&"],
  ["view bound to the binding", "view.fingerprint === fingerprint && ", ""],
  ["view bound to the generation", "next.generation !== generation ||", ""],
  ["version never goes back", "next.version < (view?.version ?? 0)", "false"],
  ["paused at version 0", '(view.version > 0 || (view.desired === "PAUSED" && view.command === null && !view.enabled.length))', "true"],
  ["stream enum in the view", "[...view.enabled].every((stream) => STREAMS.includes(stream)) &&", ""],
  ["distinct streams in the view", "new Set(view.enabled).size === view.enabled.length && ", ""],
  ["command field whitelist", 'exact(command, ["action", "requestId", "version"]) && ', ""],
  ["command bound to the version", "command.version === view.version && ", ""],
  ["PAUSE implies paused", '(command.action !== "PAUSE" || view.desired === "PAUSED") &&', ""],
  ["RESUME implies running", '(command.action !== "RESUME" || view.desired === "RUNNING")', "true"],
  ["bootstrap generation checked", "if (!counter(expectedGeneration) || expectedGeneration === INT_MAX)", "if (false)"],
  ["claim increments the generation", "expectedGeneration + 1, startedAt", "next?.generation, startedAt"],
  ["single claim", 'if (view) throw fail("ALREADY_CLAIMED");', ""],
  ["no reclaim after stop", 'if (stopped) throw fail("STOPPED");\n      if (view)', "if (view)"],
  ["stopped is terminal", 'if (stopped) throw fail("STOPPED");\n    if (!view)', "if (!view)"],
  ["stop on transport failure", 'throw stop("TRANSPORT_FAILED");\n    }\n    if', 'throw fail("TRANSPORT_FAILED");\n    }\n    if'],
  ["local lease deadline", "elapsed < leaseMs", "true"],
  ["lease renewed by a call", "renewedAt = startedAt;", ""],
  ["bounded lease", " || leaseMs > LEASE_MS", ""],
  ["serialized calls", 'if (busy) throw fail("BUSY");', ""],
  ["sequence increases", "sequence: ++sequence", "sequence: 1"],
  ["report field whitelist", 'if (!exact(report, ["ack", "inFlight", "observed", "streams"])) return false;', "if (!report) return false;"],
  ["sample field whitelist", 'exact(sample, ["backlog", "changed", "result", "stream"]) && ', ""],
  ["samples are unique", "new Set(streams.map((sample) => sample.stream)).size === streams.length &&", ""],
  ["sample stream enabled", "enabled.includes(sample.stream) &&", ""],
  ["sample result enum", "RESULTS.includes(sample.result) && ", ""],
  ["changed only on success", '(!sample.changed || sample.result === "SUCCESS") && ', ""],
  ["backlog shape", "(sample.backlog === null || count(sample.backlog))", "true"],
  ["PAUSED implies requested pause", '(ack || observed !== "PAUSED" || view.desired === "PAUSED") &&', ""],
  ["PAUSED means drained", '(observed !== "PAUSED" || inFlight === 0) &&', ""],
  ["DRAINING means outstanding", 'inFlight > 0 && view.desired === "PAUSED"', 'view.desired === "PAUSED"'],
  ["DRAINING implies paused", 'inFlight > 0 && view.desired === "PAUSED"', 'inFlight > 0'],
  ["RUNNING needs desired RUNNING", '(observed !== "RUNNING" || view.desired === "RUNNING") &&', ""],
  ["UNKNOWN latch on reports", '(!uncertain || observed === "UNKNOWN") && ', ""],
  ["UNKNOWN latched before the send", 'if (observed === "UNKNOWN") uncertain = true;', ""],
  ["ACK rules", "(!ack || ackable(report, view))", "true"],
  ["ACK needs a command", "if (command === null || inFlight !== 0) return false;", "if (command === null) return true;"],
  ["UNKNOWN acknowledges RECOVER only", 'return command.action === "RECOVER";', "return true;"],
  ["ACK needs the desired state", "return observed === desired &&", "return"],
  ["ACK needs no work in flight", "command === null || inFlight !== 0", "command === null"],
  ["SYNC_NOW needs all samples", "streams.length === enabled.length", "streams.length > 0"],
  ["intake needs desired RUNNING", '&& view.desired === "RUNNING" && !uncertain;', "&& !uncertain;"],
  ["intake closed once stopped", "view !== null && !stopped && ", "view !== null && "],
  ["intake closed during a pass", "&& !busy &&", "&&"],
  ["streams frozen", "Object.freeze(next.enabled);", ""],
  ["command frozen", "Object.freeze(next.command);", ""],
  ["runOnce reports UNKNOWN", 'return report({ observed: "UNKNOWN", inFlight: 1, ack: false, streams }, usage);', "continue;"],
  ["runOnce persists intent", 'await heartbeat("RUNNING", 1);', ""],
  ["runOnce serializes checks", "exclusive(() => pass(check, stopOnRateLimit, controlOnly))", "pass(check, stopOnRateLimit, controlOnly)"],
  ["runOnce checks PAUSE between streams", "if (view.version !== start.version)", "if (false)"],
  ["runOnce leaves RECOVER outstanding", 'if (uncertain) return heartbeat("UNKNOWN", outstanding);\n    if (outstanding)', 'if (uncertain) return report({ observed: "UNKNOWN", inFlight: 0, ack: true, streams: [] });\n    if (outstanding)'],
  ["report response keeps version", "if (report && next.version !== previous.version) return false;", ""],
  ["stream list stable within version", "if (previous.enabled.join() !== next.enabled.join()) return false;", ""],
  ["SYNC_NOW implies running", '(command.action !== "SYNC_NOW" || view.desired === "RUNNING")', "true"],
  ["RECOVER needs UNKNOWN", '(command.action === "RECOVER") === view.unknown &&', ""],
  ["UNKNOWN implies paused", "&& !view.unknown && view.enabled.length > 0", "&& view.enabled.length > 0"],
  ["server counter bound", "count(value) && value <= INT_MAX", "count(value)"],
  ["operator operations stay off the wire", 'claimRuntime: mutation("claimRuntime"),', 'claimRuntime: mutation("requestRuntime"),'],
];

const root = dirname(fileURLToPath(import.meta.url));
const work = fs.mkdtempSync(join(os.tmpdir(), "runtime-mutants-"));
const count = (output, label) => Number(output.match(new RegExp(`^ℹ ${label} (\\d+)$`, "m"))?.[1] ?? -1);

function run(label, from, to) {
  const dir = fs.mkdtempSync(join(work, "m-"));
  for (const entry of ["index.mjs", "fake-cmssy.mjs", "conformance.mjs", "runtime.test.mjs", "package.json"])
    fs.cpSync(join(root, entry), join(dir, entry));
  if (from) {
    const source = fs.readFileSync(join(dir, "index.mjs"), "utf8");
    if (source.split(from).length !== 2) return { label, verdict: "STALE", detail: "pattern must match exactly once" };
    fs.writeFileSync(join(dir, "index.mjs"), source.replace(from, () => to));
  }
  const { stdout, stderr } = spawnSync(process.execPath, ["--test", "--test-reporter=spec", "runtime.test.mjs"], { cwd: dir, encoding: "utf8", timeout: 10_000, env: { ...process.env, FORCE_COLOR: "0" } });
  const pass = count(stdout, "pass");
  const failed = count(stdout, "fail");
  // A run that crashed before reporting counts is not a kill.
  if (pass < 1 || failed < 0 || count(stdout, "cancelled") !== 0 || count(stdout, "skipped") !== 0) return { label, verdict: "CRASHED", detail: stderr.slice(-300) };
  const names = [...stdout.matchAll(/^✖ (.+?) \(\d/gm)].map((match) => match[1]);
  return { label, verdict: failed > 0 && pass > 0 ? "KILLED" : failed ? "CRASHED" : "SURVIVED", detail: `${failed} red: ${names[0] ?? ""}`, pass, failed };
}

const baseline = run("baseline");
if (baseline.verdict !== "SURVIVED") {
  console.error("The unmutated copy is not green; mutation results would mean nothing.", baseline);
  fs.rmSync(work, { recursive: true, force: true });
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
