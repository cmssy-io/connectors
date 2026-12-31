import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// Each mutant breaks one guard in a throwaway copy of the package; the suite must turn red for it.
const MUTANTS = [
  ["server secret", "src/server.mjs", "if (!authorized(req)) return { status: 401 };", ""],
  ["whole secret compared", "src/server.mjs", '? req.headers.authorization : "")', '? req.headers.authorization.padEnd(secret.length + 7, secret.at(-1)) : "")'],
  ["exact route", "src/server.mjs", "if (req.url !== ROUTE)", "if (!req.url.startsWith(ROUTE))"],
  ["body bound", "src/server.mjs", "if (size > MAX_BODY) return null;", ""],
  ["plain HTTP on loopback only", "src/server.mjs", "if (!LOOPBACK.includes(host) && !(tls?.key && tls.cert)) invalid", "if (false) invalid"],
  ["log carries routing facts only", "src/server.mjs", "epoch: input?.epoch,", "epoch: input?.epoch, sessionId: input?.sessionId,"],
  ["no extra input field", "src/contract.mjs", "keys.length !== FIELDS.length || ", ""],
  ["field formats", "src/contract.mjs", "&& INPUT[field](value[field])", ""],
  ["epoch strictly increases", "src/service.mjs", "if (row && input.epoch <= row.epoch) return", "if (row && input.epoch < row.epoch) return"],
  ["disconnect retry is the same disconnect", "src/service.mjs", "row.epoch === input.epoch && same(row, input) ? {} : null", "row.epoch === input.epoch ? {} : null"],
  ["previous seller wiped", "src/service.mjs", "if (row) await grantOf(input, row).disconnect();", ""],
  ["grant wiped before the epoch moves", "src/service.mjs", "    await grant.disconnect();\n", ""],
  ["login fenced at the BEGIN revision", "src/service.mjs", "seller.verify, session.revision);", "seller.verify);"],
  ["superseded session stops", "src/service.mjs", "      if (sessions.get(key) !== session) return REAUTH_REQUIRED;\n      if (now() >= session.deadline)", "      if (now() >= session.deadline)"],
  ["one redemption in flight", "src/service.mjs", "if (session.flight) return session.flight;", ""],
  ["settled session stays settled", "src/service.mjs", "if (session.result) return session.result;", ""],
  ["session deadline", "src/service.mjs", "if (now() >= session.deadline) return settle(session, EXPIRED);\n    if (!session.verificationUrl)", "if (!session.verificationUrl)"],
  ["device code lifetime", "src/service.mjs", "session.deadline = Math.min(session.deadline, now() + device.expiresIn * 1000);", ""],
  ["polling interval", "src/service.mjs", "if (!session.tokens && now() < session.nextPollAt) return view(session);", ""],
  ["pending bound", "src/service.mjs", "< maxPending;", "< maxPending + 1;"],
  ["expired logins make room", "src/service.mjs", "if (session.result || now() >= session.deadline) sessions.delete(k);", ""],
  ["CHECK bound to the session", "src/service.mjs", "&& row.session === digest(input);", ";"],
  ["CHECK bound to the seller", "src/service.mjs", "row.accountId === input.accountId && row.sellerId === input.sellerId &&", "row.accountId === input.accountId &&"],
  ["CHECK bound to the expiry", "src/service.mjs", "(!withExpiry || row.expiresAt === input.expiresAt)", "true"],
  ["fingerprint in the session", "src/service.mjs", "JSON.stringify([input.fingerprint, input.sessionId,", "JSON.stringify([input.sessionId,"],
  ["TEST at the current epoch", "src/service.mjs", 'TEST: async (input) => (current(input, false) ?', "TEST: async (input) => (true ?"],
  ["exact seller on TEST", "src/service.mjs", "return sellerId === input.sellerId ? verified(sellerId) : WRONG_SELLER;", "return verified(input.sellerId);"],
  ["exact seller on login", "src/service.mjs", 'if (seen !== sellerId) throw new Error("seller mismatch");', ""],
  ["forced refresh after 401", "src/service.mjs", 'if (error?.code !== "UNAUTHORIZED") throw error;', "throw error;"],
  ["revoked grant needs a login", "src/service.mjs", 'const NEEDS_LOGIN = ["REAUTH_REQUIRED", ', "const NEEDS_LOGIN = ["],
  ["read-only scopes", "src/allegro.mjs", "!scopes.every((scope) => READ_SCOPES.includes(scope))", "false"],
  ["scope must be stated", "src/allegro.mjs", "if (!READ_SCOPES.every((scope) => scopes.includes(scope)) || ", "if ("],
  ["Sandbox origin", "src/allegro.mjs", "url?.origin !== VERIFICATION_ORIGIN || ", "!url || "],
  ["no credentials in the link", "src/allegro.mjs", " || url.username || url.password", ""],
  ["redirects refused", "src/allegro.mjs", 'redirect: "error", ', ""],
  ["redirect answer refused", "src/allegro.mjs", "if (res.redirected || (res.status >= 300 && res.status < 400)) throw", "if (false) throw"],
  ["interval within 1..120", "src/allegro.mjs", "Math.min(120, Math.max(1, data.interval))", "data.interval"],
  ["unknown refresh outcome blocks", "src/allegro.mjs", "error instanceof TypeError && NEVER_CONNECTED.includes(error.cause?.code)", "error instanceof TypeError"],
  ["revoked refresh token", "src/allegro.mjs", 'throw coded("REVOKED", "Allegro refused the refresh token");', ""],
  ["denied is not expired", "src/allegro.mjs", 'if (data?.error === "access_denied") return { denied: true };', ""],
  ["durable epoch", "src/ledger.mjs", "new DatabaseSync(secureFile(filename))", 'new DatabaseSync(secureFile(filename) && ":memory:")'],
  ["epoch swap", "src/ledger.mjs", "WHERE k = ? AND epoch = ? AND epoch < ?", "WHERE k = ? AND epoch = ? AND epoch < ? + 1"],
];

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const work = fs.mkdtempSync(join(os.tmpdir(), "device-auth-mutants-"));
const count = (output, label) => Number(output.match(new RegExp(`^ℹ ${label} (\\d+)$`, "m"))?.[1] ?? -1);

function run(label, file, from, to) {
  // The copy keeps the package's place beside ../credentials.
  const dir = join(fs.mkdtempSync(join(work, "m-")), "device-auth");
  fs.mkdirSync(dir);
  fs.symlinkSync(join(root, "..", "credentials"), join(dir, "..", "credentials"));
  for (const entry of ["src", "test", "index.mjs", "main.mjs", "package.json"]) fs.cpSync(join(root, entry), join(dir, entry), { recursive: true });
  if (file) {
    const source = fs.readFileSync(join(dir, file), "utf8");
    if (source.split(from).length !== 2) return { label, verdict: "STALE", detail: "pattern must match exactly once" };
    fs.writeFileSync(join(dir, file), source.replace(from, () => to));
  }
  const { stdout, stderr } = spawnSync(process.execPath, ["--test", "--test-reporter=spec", "--test-timeout=30000", "test/device.test.mjs"], { cwd: dir, encoding: "utf8", timeout: 60000 });
  const pass = count(stdout, "pass");
  const failed = count(stdout, "fail");
  // A run that crashed before reporting counts is not a kill.
  if (pass < 0 || failed < 0) return { label, verdict: "CRASHED", detail: stderr.slice(-300) };
  const names = [...stdout.matchAll(/^✖ (.+?) \(\d/gm)].map((match) => match[1]);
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
