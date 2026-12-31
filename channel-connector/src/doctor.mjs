import { OPERATIONS, claimableGeneration } from "../../runtime/index.mjs";
import { describeError } from "./config.mjs";
import { VERSIONS } from "./connector.mjs";
import { CHECK } from "./managed.mjs";
import { validateManifest } from "./manifest.mjs";
import { GUARANTEES } from "./withdrawal-evidence.mjs";

// The doctor reads and compares. It sends two queries and no mutation, claims
// no session and confirms nothing: a declared guarantee stays a claim here.
export const DOCTOR_STATUSES = Object.freeze(["PASS", "WARN", "FAIL", "UNVERIFIED", "CLAIM", "NO_GUARANTEE"]);
// VERIFIED: this run observed it. CLAIMED: somebody declared it. NONE: neither.
export const DOCTOR_EVIDENCE = Object.freeze(["VERIFIED", "CLAIMED", "NONE"]);

const HASH = /^[0-9a-f]{64}$/;
const row = (name, status, evidence, detail) => ({ name, status, evidence, detail });
const exact = (value, key) =>
  value !== null && typeof value === "object" && Object.keys(value).length === 1 && Object.hasOwn(value, key);
const answer = (data, field) =>
  exact(data, "integration") && exact(data.integration, field) ? data.integration[field] : undefined;

// engine names what the adapter really carries out. The default is the bundled engine, which polls.
export function manifestChecks(manifest, engine = { operations: VERSIONS, signals: false }) {
  if (manifest === undefined)
    return [row("manifest", "UNVERIFIED", "NONE", "none supplied: a key-only client needs none and gets no approval")];
  try {
    validateManifest(manifest);
  } catch {
    return [row("manifest schema", "FAIL", "NONE", "does not match manifest/schema.json v1")];
  }
  const { id, version, capabilities } = manifest;
  const beyond = capabilities.flatMap(({ operation, contractVersion, webhooks }) => [
    ...(engine.operations[operation]?.includes(contractVersion) ? [] : [`${operation} v${contractVersion}`]),
    ...(webhooks.length && !engine.signals ? [`signals for ${operation}`] : []),
  ]);
  const declared = new Set(capabilities.map(({ operation }) => operation));
  const extra = Object.keys(engine.operations).filter((operation) => !declared.has(operation));
  return [
    row("manifest schema", "PASS", "VERIFIED", `${id} ${version}, ${capabilities.length} operations`),
    beyond.length
      ? row("manifest vs engine", "FAIL", "CLAIMED", "declares more than the engine carries out: " + beyond.join(", "))
      : extra.length
        ? row("manifest vs engine", "WARN", "VERIFIED", "the engine still announces and carries out " + extra.join(", ") + ": this manifest does not stop it, only Cmssy approval and the key scopes do")
        : row("manifest vs engine", "PASS", "VERIFIED", "every declared operation is carried out at its contract version"),
  ];
}

export function guaranteeCheck(claim) {
  const name = "withdrawal guarantee";
  if (claim === undefined)
    return row(name, "NO_GUARANTEE", "NONE", "none declared: key-only keeps working, withdrawal stays UNKNOWN KEY_ONLY_CLIENT");
  if (!GUARANTEES.includes(claim))
    return row(name, "FAIL", "NONE", "unknown class, use " + GUARANTEES.join(", "));
  if (claim === "NONE")
    return row(name, "NO_GUARANTEE", "CLAIMED", "the provider issues no receipt: withdrawal stays UNKNOWN NO_RECEIPT_SUPPORT");
  return row(name, "CLAIM", "CLAIMED", claim + " is declared, not proven: only the server's verifier confirms a receipt");
}

export async function runtimeChecks({ execute, fingerprint, operations = [], secrets = [] }) {
  if (fingerprint === undefined)
    return [row("runtime", "UNVERIFIED", "NONE", "no fingerprint: not opted in, key-only sync keeps working")];
  if (typeof fingerprint !== "string" || !HASH.test(fingerprint))
    return [row("runtime", "FAIL", "NONE", "the fingerprint is not 64 lower-case hex characters")];
  if (typeof execute !== "function")
    return [row("runtime", "UNVERIFIED", "NONE", "this SDK build exposes no execute(query, variables)")];
  const checks = [];
  const read = async (name, run) => {
    try {
      checks.push(row(name, ...(await run())));
    } catch (error) {
      checks.push(row(name, "FAIL", "NONE", describeError(error, secrets)));
    }
  };
  await read("runtime", async () => {
    const generation = answer(await execute(OPERATIONS.runtimeGeneration, { fingerprint }), "runtimeGeneration");
    if (!claimableGeneration(generation)) throw new Error("unexpected answer");
    return ["PASS", "VERIFIED", `generation ${generation}, read only: no session was claimed`];
  });
  await read("preflight", async () => {
    if (!operations.length) return ["UNVERIFIED", "NONE", "no valid manifest, so no operation to ask about"];
    const refused = [];
    for (const operation of operations) {
      const allowed = answer(await execute(CHECK, { operation, fingerprint }), "connectorAllowed");
      // Only an explicit false is a known refusal. Anything else is not an answer.
      if (typeof allowed !== "boolean") throw new Error("unexpected answer");
      if (!allowed) refused.push(operation);
    }
    return refused.length
      ? ["WARN", "VERIFIED", "refused now: " + refused.join(", ")]
      : ["PASS", "VERIFIED", `${operations.length} operations allowed now: a preflight confers no write`];
  });
  return checks;
}

// connector is absent offline: then nothing is contacted and no key is used.
export async function runDoctor({ connector, manifest, execute, fingerprint, guarantee, secrets = [] }) {
  const base = connector
    ? (await connector.doctor()).checks.map((check) =>
      ({ ...check, evidence: ["PASS", "WARN"].includes(check.status) ? "VERIFIED" : "NONE" }))
    : [row("workspace", "UNVERIFIED", "NONE", "offline: no key was used and nothing was contacted")];
  const declared = manifestChecks(manifest);
  const operations = declared.some((check) => check.status === "FAIL") ? [] :
    (manifest?.capabilities ?? []).map(({ operation }) => operation);
  const runtime = connector
    ? await runtimeChecks({ execute, fingerprint, operations, secrets })
    : [row("runtime", "UNVERIFIED", "NONE", "offline: run `npm run lifecycle` for the simulated session")];
  const checks = [...base, ...declared, ...runtime, guaranteeCheck(guarantee)];
  // Constant on purpose. Nothing a doctor sees can release an allocation.
  return { ok: checks.every((check) => check.status !== "FAIL"), checks, automaticTransfer: false };
}
