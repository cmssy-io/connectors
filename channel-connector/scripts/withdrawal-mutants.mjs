import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// Each mutant drops one guard of the verifier in a throwaway copy. The
// conformance fixtures must turn red for it. The working tree is never edited.
const FILE = "src/withdrawal-evidence.mjs";
const MUTANTS = [
  ["key-only client confirms", 'if (guarantee === undefined || guarantee === null) return settle("UNKNOWN", "KEY_ONLY_CLIENT");', ""],
  ["provider without receipts confirms", 'if (guarantee === "NONE") return settle("UNKNOWN", "NO_RECEIPT_SUPPORT");', ""],
  ["live transfer", 'if (environment !== "SANDBOX") return settle("UNKNOWN", "LIVE_DISABLED");', ""],
  ["record smuggles a field", " || !Object.keys(value).every((key) => Object.hasOwn(spec, key))", ""],
  ["target read as given, not in wire form", "return JSON.parse(JSON.stringify(target));", "return target;"],
  ["allocation not held", 'unknownUnless(allocation.stage === "WAIT_PROOF", "ALLOCATION_NOT_HELD");', ""],
  ["allocation plan unbound", 'field !== "stage")', 'field !== "stage" && field !== "planId")'],
  ["command integration unbound", '"bindingId", "integrationId",', '"bindingId",'],
  ["lost lease counts as success", 'unknownUnless(command.status === "SUCCEEDED", "COMMAND_NOT_SETTLED");', ""],
  ["non-zero command", "command.quantity === 0 && ", ""],
  ["open older write", " && older.writes.every((write) => TERMINAL.includes(write.status))", ""],
  ["partial older writes", "older.complete && ", ""],
  ["older writes of another binding", 'same(older, target, ["accountId", "listingId", "bindingId"]) && ', ""],
  ["adapter attests itself", " && receipt.guarantee === scope.guarantee", ""],
  ["receipt of another command", "receipt.commandId === target.commandId && ", ""],
  ["receipt of another seller or environment", "same(receipt, source, sourceFields) && ", ""],
  ["receipt of another revision", " && receipt.appliedVersion === target.appliedVersion", ""],
  ["zero requested, stock observed", " && receipt.observedQuantity === 0", ""],
  ["contradictory readback", "(target.observedVersion !== target.sourceVersion || target.expectedQuantity === 0) &&", ""],
  ["unbound sale ID", "const canonicalSaleId = (value) => id(value) && value === value.normalize(\"NFC\");", "const canonicalSaleId = text(256);"],
  ["no-op without attestation", " && receipt.noChange === noChange", ""],
  ["no-op after a non-zero quantity", "(!noChange || target.expectedQuantity === 0) &&", ""],
  ["receipt older than the claim", "ms(receipt.appliedAt) >= ms(command.claimedAt) && ", ""],
  ["cut of another seller", "same(cut, source, sourceFields) && ", ""],
  ["source moved", "cut.version === target.observedVersion && ", ""],
  ["exposure left", "cut.quantity === 0 &&", ""],
  ["open cut", "cut.closed && ", ""],
  ["receipt after the cut", " && cutoff >= ms(receipt.appliedAt)", ""],
  ["cut from the future", " && ms(cut.salesThrough) <= at", ""],
  ["stale cut", 'unknownUnless(at - cutoff <= MAX_EVIDENCE_AGE_MS, "EVIDENCE_LATE");', ""],
  ["sale without a receipt", 'unknownUnless(cut.saleIds.every((saleId) => received.has(saleId)), "SALE_RECEIPT_MISSING");', ""],
  ["sale receipt of another listing", ' && same(sale, target, ["accountId", "listingId", "bindingId"])', ""],
  ["sale after the cutoff", "ms(sale.soldAt) <= cutoff", "true"],
  ["read that never answers is awaited", "value = await Promise.race([late, pending]);", "value = await pending;"],
  ["read starts after an abort", 'if (over()) stop("UNKNOWN", "TIMEOUT");', ""],
  ["read starts after the deadline", 'if (over()) stop("UNKNOWN", "TIMEOUT");', 'if (controller.signal.aborted) stop("UNKNOWN", "TIMEOUT");'],
  ["late answer is read", "if (value === LATE || over()) stop", "if (value === LATE) stop"],
  ["verdict after the deadline or an abort", 'return over() ? settle("UNKNOWN", "TIMEOUT") : settle("CONFIRMED", null, evidence);', 'return settle("CONFIRMED", null, evidence);'],
  ["deadline left to the timer", "performance.now() >= deadline", "false"],
  ["hole in a list", "for (let index = 0; index < value.length; index += 1) if (!ok(value[index])) return false;\n  return true;", "return value.every(ok);"],
  ["unbounded list", "value.length > MAX_ITEMS", "false"],
  ["list capped below 20,000", "export const MAX_ITEMS = 20_000;", "export const MAX_ITEMS = 19_999;"],
  ["whitespace in an ID", " && !UNPRINTED.test(value)", ""],
  ["calendar date that does not exist", " && new Date(time).toISOString() === value", ""],
  ["two sales on one receipt", " && saleReceiptIds.size === sales.length", ""],
  ["one sale received twice", "received.size === sales.length && ", ""],
  ["receipt for a sale outside the cut", "cutSales.has(sale.saleId) && ", ""],
  ["cut lists a sale twice", "cutSales.size === cut.saleIds.length && ", ""],
  ["sales known only before the cutoff", " && ms(cut.salesThrough) >= cutoff", ""],
  ["readback from the future", " && ms(receipt.readAt) <= at", ""],
  ["readback at the clock refused", "ms(receipt.readAt) <= at", "ms(receipt.readAt) < at"],
  ["age counted from the sales, not the cutoff", "at - cutoff <= MAX_EVIDENCE_AGE_MS", "at - ms(cut.salesThrough) <= MAX_EVIDENCE_AGE_MS"],
  ["cutoff at the age limit refused", "at - cutoff <= MAX_EVIDENCE_AGE_MS", "at - cutoff < MAX_EVIDENCE_AGE_MS"],
  ["readback before the write", " && ms(receipt.readAt) >= ms(receipt.appliedAt)", ""],
  ["older write listed twice", "olderIds.size === older.writes.length && ", ""],
  ["older writes include the command", " && !olderIds.has(target.commandId)", ""],
  ["older writes up to another command", " && older.before === target.commandId", ""],
  ["command of another operation", 'command.operation === "UPDATE_STOCK" && ', ""],
  ["receipt for a non-zero write", "receipt.quantity === 0 && ", ""],
  ["uncapped timeout", "Math.min(timeoutMs, MAX_TIMEOUT_MS)", "timeoutMs"],
  ["look-alike result", "confirmed.get(result) : undefined", "confirmed.get(result) ?? result.evidence : undefined"],
  ["evidence ID without the seller", "sellerId: scope.sellerId, guarantee", "guarantee"],
  ["evidence ID counts sales", 'sales: sales.map((sale) => sale.saleId + "\\n" + sale.receiptId).sort(),', "sales: sales.length,"],
];

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const work = fs.mkdtempSync(join(os.tmpdir(), "withdrawal-mutants-"));
const count = (output, label) => Number(output.match(new RegExp(`^ℹ ${label} (\\d+)$`, "m"))?.[1] ?? -1);

function run(label, from, to) {
  const dir = fs.mkdtempSync(join(work, "m-"));
  for (const entry of ["src", "conformance", "package.json"]) fs.cpSync(join(root, entry), join(dir, entry), { recursive: true });
  if (from !== undefined) {
    const source = fs.readFileSync(join(dir, FILE), "utf8");
    if (source.split(from).length !== 2) return { label, verdict: "STALE", detail: "pattern must match exactly once" };
    fs.writeFileSync(join(dir, FILE), source.replace(from, () => to));
  }
  const { stdout, stderr } = spawnSync(process.execPath,
    ["--test", "--test-concurrency=1", "--test-reporter=spec", "--test-timeout=30000", "conformance/withdrawal.test.mjs"],
    { cwd: dir, encoding: "utf8" });
  const pass = count(stdout, "pass");
  const failed = count(stdout, "fail");
  // A run that crashed before reporting counts is not a kill.
  if (pass < 0 || failed < 0) return { label, verdict: "CRASHED", detail: stderr.slice(-300) };
  const names = [...stdout.matchAll(/^✖ (.+?) \(\d/gm)].map((match) => match[1]);
  return { label, verdict: failed > 0 && pass > 0 ? "KILLED" : failed ? "CRASHED" : "SURVIVED", detail: `${failed} red: ${names[0] ?? ""}`, pass, failed };
}

const baseline = run("baseline");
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
