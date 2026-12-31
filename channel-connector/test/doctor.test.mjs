import assert from "node:assert/strict";
import fs from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { DOCTOR_EVIDENCE, DOCTOR_STATUSES, guaranteeCheck, manifestChecks, runDoctor } from "../src/doctor.mjs";
import { MANIFEST_MAX_BYTES, readManifest, validateManifest } from "../src/index.mjs";
import { createWorld, TOKEN } from "./world.mjs";

const file = (path) => new URL(path, import.meta.url);
const load = (path) => JSON.parse(fs.readFileSync(file(path), "utf8"));
const FINGERPRINT = "f".repeat(64);
const brief = ({ checks }) => checks.map(({ name, status, evidence }) => [name, status, evidence]);

// Pinned, not derived from the file or the engine: a drift on either side must turn this red.
const write = (operation, contractVersion, grants) => ({ operation, contractVersion, grants, webhooks: [] });
const REFERENCE = {
  schemaVersion: 1,
  id: "channel-reference",
  version: "1.0.0",
  auth: { method: "none" },
  config: [],
  capabilities: [
    write("PUBLISH", 2, ["listings:commands", "catalog:content"]),
    write("UPDATE_CONTENT", 1, ["listings:commands", "catalog:content"]),
    write("UPDATE_PRICE", 2, ["listings:commands"]),
    write("UPDATE_STOCK", 3, ["listings:commands"]),
    write("END", 1, ["listings:commands"]),
  ],
};
const KEY_ONLY = [
  ["config", "PASS", "VERIFIED"],
  ["listings:read or listings:schema", "PASS", "VERIFIED"],
  ["contract versions", "WARN", "VERIFIED"],
  ["listings:commands", "PASS", "VERIFIED"],
  ["listings:schema", "PASS", "VERIFIED"],
  ["sales:import", "PASS", "VERIFIED"],
  ["listings:import", "UNVERIFIED", "NONE"],
  ["catalog:content", "UNVERIFIED", "NONE"],
  ["journal", "PASS", "VERIFIED"],
];
const MANIFEST_OK = [["manifest schema", "PASS", "VERIFIED"], ["manifest vs engine", "PASS", "VERIFIED"]];

test("the reference manifest is the pinned one and matches the normative schema", () => {
  const manifest = readManifest(file("../manifest.json"));
  assert.deepEqual(manifest, REFERENCE, "manifest.json drifted from the operations the walkthrough asks an operator to approve.");
  assert.deepEqual(brief({ checks: manifestChecks(manifest) }), MANIFEST_OK);
  for (const example of ["catalog", "allegro-sandbox"])
    assert.equal(validateManifest(load(`../../manifest/examples/${example}.json`)).schemaVersion, 1,
      `The published example ${example}.json is refused by the dependency-free reader.`);
});

const INVALID = {
  "secret in auth": (m) => { m.auth.clientSecret = "hunter2"; },
  "secret at top level": (m) => { m.accessToken = "hunter2"; },
  "extra capability key": (m) => { m.capabilities[0].priority = 1; },
  "unknown operation": (m) => { m.capabilities[0].operation = "DELETE_EVERYTHING"; },
  "one operation at two contract versions": (m) => { m.capabilities.push({ ...m.capabilities[0], contractVersion: 1 }); },
  "33 config keys": (m) => {
    m.config = Array.from({ length: 33 }, (_, index) => ({ key: "key-" + index, type: "string", required: false }));
  },
  "schemaVersion as string": (m) => { m.schemaVersion = "1"; },
  "unsupported schemaVersion": (m) => { m.schemaVersion = 2; },
  "numeric id": (m) => { m.id = 42; },
  "id over 64 characters": (m) => { m.id = "a".repeat(65); },
  "version with a suffix": (m) => { m.version = "1.0.0-beta"; },
  "config as object": (m) => { m.config = { locale: "string" }; },
  "duplicate config key": (m) => {
    m.config = [{ key: "locale", type: "string", required: true }, { key: "locale", type: "boolean", required: false }];
  },
  "unknown config type": (m) => { m.config = [{ key: "locale", type: "banana", required: true }]; },
  "secret value in config entry": (m) => { m.config = [{ key: "locale", type: "string", required: true, value: "x" }]; },
  "no capability": (m) => { m.capabilities = []; },
  "grants as string": (m) => { m.capabilities[0].grants = "listings:commands"; },
  "a grant missing": (m) => { m.capabilities[0].grants = ["listings:commands"]; },
  "the same grant twice": (m) => { m.capabilities[0].grants = ["listings:commands", "listings:commands"]; },
  "grant for another resource": (m) => { m.capabilities[2].grants = ["orders:read"]; },
  "unsupported contractVersion": (m) => { m.capabilities[3].contractVersion = 2; },
  "webhook to a URL": (m) => { m.capabilities[0].webhooks = [{ topic: "listing.command", recipient: "https://example.test" }]; },
  "the same subscription twice, keys reordered": (m) => {
    m.capabilities[0].webhooks = [{ topic: "listing.command", recipient: "primary" }, { recipient: "primary", topic: "listing.command" }];
  },
  "api key without a secret reference": (m) => { m.auth = { method: "api-key" }; },
  "secret reference without a method that uses one": (m) => { m.auth = { method: "none", secretRef: "seller-token" }; },
};

for (const [name, mutate] of Object.entries(INVALID))
  test(`the manifest reader rejects ${name}`, () => {
    const manifest = structuredClone(REFERENCE);
    mutate(manifest);
    assert.throws(() => validateManifest(manifest), TypeError, `A manifest with ${name} was accepted. It differs from the valid reference by that one change.`);
    assert.deepEqual(brief({ checks: manifestChecks(manifest) }), [["manifest schema", "FAIL", "NONE"]]);
  });

test("the manifest reader fails closed on input and schema it cannot judge", (t) => {
  for (const input of [null, undefined, [], "{}", 1])
    assert.throws(() => validateManifest(input), TypeError, `Accepted ${JSON.stringify(input)} as a manifest.`);
  const schema = load("../../manifest/schema.json");
  schema.properties.id.minLength = 3;
  assert.throws(() => validateManifest(structuredClone(REFERENCE), schema), /Unsupported manifest schema keyword/,
    "A schema keyword this reader does not implement was skipped, so a newer schema would be enforced only in part.");
  const dir = fs.mkdtempSync(join(fs.realpathSync(process.env.TMPDIR ?? "/tmp"), "manifest-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const big = join(dir, "big.json");
  fs.writeFileSync(big, JSON.stringify(REFERENCE) + " ".repeat(MANIFEST_MAX_BYTES));
  assert.throws(() => readManifest(big), TypeError, "A manifest over the size bound was parsed.");
});

test("the engine entry point imports nothing outside src", () => {
  const seen = new Set();
  const walk = (name) => {
    if (seen.has(name)) return;
    seen.add(name);
    for (const [, target] of fs.readFileSync(file("../src/" + name), "utf8").matchAll(/from "(\.[^"]+)"/g)) {
      assert.match(target, /^\.\/[\w-]+\.mjs$/,
        `${name} imports ${target}. The QA worker image and the withdrawal mutants copy src alone, so index.mjs would not load there.`);
      walk(target.slice(2));
    }
  };
  walk("index.mjs");
  assert.deepEqual([...seen].sort(), [
    "config.mjs", "connector.mjs", "fake-cmssy.mjs", "index.mjs", "journal.mjs", "managed.mjs", "manifest.mjs", "marketplace.mjs",
    "signal.mjs", "wire.mjs", "withdrawal-evidence.mjs",
  ]);
});

test("a manifest that declares more than the engine carries out fails", () => {
  const over = (mutate) => {
    const manifest = structuredClone(REFERENCE);
    mutate(manifest);
    validateManifest(manifest);
    return manifestChecks(manifest)[1];
  };
  const watch = { operation: "WATCH_LISTINGS", contractVersion: 1, grants: ["listings:read", "events:read"],
    webhooks: [{ topic: "listing.changed", recipient: "primary" }] };
  assert.deepEqual(over((m) => m.capabilities.push(watch)), {
    name: "manifest vs engine", status: "FAIL", evidence: "CLAIMED",
    detail: "declares more than the engine carries out: WATCH_LISTINGS v1, signals for WATCH_LISTINGS",
  });
  assert.equal(over((m) => { m.capabilities[0].webhooks = [{ topic: "listing.command", recipient: "primary" }]; }).detail,
    "declares more than the engine carries out: signals for PUBLISH",
    "The engine polls and verifies no signature, so a subscription is a promise nothing keeps.");
  assert.equal(over((m) => { m.capabilities[0].contractVersion = 1; }).status, "PASS", "The engine carries PUBLISH contract 1 too.");
  assert.deepEqual(over((m) => m.capabilities.pop()), {
    name: "manifest vs engine", status: "WARN", evidence: "VERIFIED", detail: "the engine still announces and carries out END: this manifest does not stop it, only Cmssy approval and the key scopes do",
  });
});

test("offline, the doctor uses no key, contacts nothing and confirms nothing", async () => {
  const report = await runDoctor({ manifest: REFERENCE });
  assert.deepEqual(brief(report), [
    ["workspace", "UNVERIFIED", "NONE"],
    ...MANIFEST_OK,
    ["runtime", "UNVERIFIED", "NONE"],
    ["withdrawal guarantee", "NO_GUARANTEE", "NONE"],
  ]);
  assert.deepEqual([report.ok, report.automaticTransfer], [true, false]);
});

test("a key-only client gets the checks it always had and no guarantee", async (t) => {
  const world = createWorld(t);
  const before = fs.readFileSync(join(world.dir, "journal.jsonl"), "utf8");
  const report = await runDoctor({ connector: world.connector, manifest: REFERENCE, secrets: [TOKEN] });
  assert.deepEqual(brief(report), [
    ...KEY_ONLY,
    ...MANIFEST_OK,
    ["runtime", "UNVERIFIED", "NONE"],
    ["withdrawal guarantee", "NO_GUARANTEE", "NONE"],
  ], "An old client without a fingerprint or a claim lost a check, or gained a guarantee it never proved.");
  assert.deepEqual([report.ok, report.automaticTransfer], [true, false]);
  assert.deepEqual(world.cmssy.calls, ["effectiveCapabilities", "openCommands", "schemaRequests", "sales.check"],
    "The doctor called something other than its four reads.");
  assert.equal(fs.readFileSync(join(world.dir, "journal.jsonl"), "utf8"), before);
  assert.deepEqual(brief(await runDoctor({ connector: world.connector })).slice(9, 10), [["manifest", "UNVERIFIED", "NONE"]],
    "A client with no manifest must stay usable.");
});

test("with a fingerprint the doctor sends two queries, never a mutation, and claims no session", async (t) => {
  const world = createWorld(t);
  const sent = [];
  const allowed = new Set(["PUBLISH", "UPDATE_CONTENT", "UPDATE_PRICE", "UPDATE_STOCK", "END"]);
  const execute = async (document, variables) => {
    sent.push([document, variables]);
    const field = /integration \{ (\w+)\(/.exec(document)[1];
    return { integration: { [field]: field === "runtimeGeneration" ? 4 : allowed.has(variables.operation) } };
  };
  const run = () => runDoctor({ connector: world.connector, manifest: REFERENCE, execute, fingerprint: FINGERPRINT, secrets: [TOKEN] });
  const report = await run();
  assert.deepEqual(report.checks.slice(11, 13), [
    { name: "runtime", status: "PASS", evidence: "VERIFIED", detail: "generation 4, read only: no session was claimed" },
    { name: "preflight", status: "PASS", evidence: "VERIFIED", detail: "5 operations allowed now: a preflight confers no write" },
  ]);
  assert.deepEqual(sent.map(([document, variables]) => [document.split("(")[0], /integration \{ (\w+)\(/.exec(document)[1], variables]), [
    ["query RuntimeGeneration", "runtimeGeneration", { fingerprint: FINGERPRINT }],
    ...REFERENCE.capabilities.map(({ operation }) => ["query ConnectorAllowed", "connectorAllowed", { operation, fingerprint: FINGERPRINT }]),
  ], "The doctor must send the worker's generation query and one preflight per declared operation, nothing else.");

  const bare = await runDoctor({ connector: world.connector, execute, fingerprint: FINGERPRINT });
  assert.deepEqual(brief(bare).slice(10, 12), [["runtime", "PASS", "VERIFIED"], ["preflight", "UNVERIFIED", "NONE"]],
    "With no manifest nothing was asked, yet the preflight passed.");

  allowed.delete("UPDATE_STOCK");
  assert.deepEqual((await run()).checks[12],
    { name: "preflight", status: "WARN", evidence: "VERIFIED", detail: "refused now: UPDATE_STOCK" });
});

test("a refused, malformed or missing runtime answer never passes", async (t) => {
  const world = createWorld(t);
  const run = (options) => runDoctor({ connector: world.connector, manifest: REFERENCE, secrets: [TOKEN], ...options });
  const refused = await run({
    fingerprint: FINGERPRINT,
    execute: async () => { throw Object.assign(new Error("denied for " + TOKEN), { code: "FORBIDDEN" }); },
  });
  assert.deepEqual(refused.checks.slice(11, 13).map(({ status, detail }) => [status, detail]),
    [["FAIL", "FORBIDDEN denied for [redacted]"], ["FAIL", "FORBIDDEN denied for [redacted]"]]);
  assert.equal(refused.ok, false);
  for (const data of [null, { errors: [{}] }, { integration: { runtimeGeneration: -1 } }, { integration: { runtimeGeneration: 2_147_483_647 } }, { integration: { runtimeGeneration: 1, extra: 1 } },
    { integration: { runtimeGeneration: "1" } }, { integration: { connectorAllowed: "true" } }]) {
    const { checks } = await run({ fingerprint: FINGERPRINT, execute: async () => structuredClone(data) });
    assert.deepEqual(checks.slice(11, 13).map(({ status }) => status), ["FAIL", "FAIL"],
      `${JSON.stringify(data)} was read as a live runtime or as an allowed operation.`);
  }
  for (const [allowed, expected] of [["true", "FAIL"], [1, "FAIL"], [null, "FAIL"], [false, "WARN"]]) {
    const { checks, ok } = await run({
      fingerprint: FINGERPRINT,
      execute: async (document) => ({ integration: /runtimeGeneration/.test(document) ? { runtimeGeneration: 1 } : { connectorAllowed: allowed } }),
    });
    assert.deepEqual(checks.slice(11, 13).map(({ status }) => status), ["PASS", expected],
      `connectorAllowed ${JSON.stringify(allowed)} next to a valid generation: only an explicit false is a known refusal.`);
    assert.equal(ok, expected !== "FAIL");
  }
  assert.deepEqual(brief(await run({ fingerprint: "F".repeat(64), execute: async () => assert.fail("sent") })).slice(11),
    [["runtime", "FAIL", "NONE"], ["withdrawal guarantee", "NO_GUARANTEE", "NONE"]]);
  assert.deepEqual(brief(await run({ fingerprint: FINGERPRINT })).slice(11, 12), [["runtime", "UNVERIFIED", "NONE"]],
    "An SDK build without execute() must not fail a client that worked before.");
});

test("a declared guarantee stays a claim and nothing here allows a transfer", async (t) => {
  const world = createWorld(t);
  const levels = [undefined, "NONE", "SOURCE_RECEIPT", "READBACK", "VERIFIED"].map((claim) => {
    const { status, evidence } = guaranteeCheck(claim);
    return [claim, status, evidence];
  });
  assert.deepEqual(levels, [
    [undefined, "NO_GUARANTEE", "NONE"],
    ["NONE", "NO_GUARANTEE", "CLAIMED"],
    ["SOURCE_RECEIPT", "CLAIM", "CLAIMED"],
    ["READBACK", "CLAIM", "CLAIMED"],
    ["VERIFIED", "FAIL", "NONE"],
  ], "A declaration was reported as PASS or as verified: only the server's verifier can confirm a receipt.");
  const execute = async (document) => ({ integration: /runtimeGeneration/.test(document) ? { runtimeGeneration: 1 } : { connectorAllowed: true } });
  await world.connector.sync();
  const best = await runDoctor({ connector: world.connector, manifest: REFERENCE, execute, fingerprint: FINGERPRINT, guarantee: "READBACK" });
  assert.deepEqual(best.checks.map(({ status }) => status),
    ["PASS", "PASS", "PASS", "PASS", "PASS", "PASS", "UNVERIFIED", "UNVERIFIED", "PASS", "PASS", "PASS", "PASS", "PASS", "CLAIM"],
    "Setup: every check this doctor can prove passes here, and the guarantee is still not one of them.");
  assert.deepEqual(best.checks.at(-1), {
    name: "withdrawal guarantee", status: "CLAIM", evidence: "CLAIMED",
    detail: "READBACK is declared, not proven: only the server's verifier confirms a receipt",
  });
  assert.equal(best.automaticTransfer, false, "A fully green report was read as permission to move stock.");
  assert.deepEqual([DOCTOR_STATUSES, DOCTOR_EVIDENCE], [
    ["PASS", "WARN", "FAIL", "UNVERIFIED", "CLAIM", "NO_GUARANTEE"], ["VERIFIED", "CLAIMED", "NONE"],
  ]);
  for (const { status, evidence } of best.checks)
    assert.ok(DOCTOR_STATUSES.includes(status) && DOCTOR_EVIDENCE.includes(evidence), `Unlisted level ${status}/${evidence}.`);
});
