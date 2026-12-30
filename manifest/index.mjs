import { createHash } from "node:crypto";
import Ajv from "ajv";
import schema from "./schema.json" with { type: "json" };

// Only compile the bundled schema. Adapter input is data, never a schema.
const check = new Ajv({ ownProperties: true }).compile(schema);
const unique = (items, key) => new Set(items.map((item) => item[key])).size === items.length;

export function validateManifest(value) {
  if (!check(value) || !unique(value.capabilities, "operation") || !unique(value.config, "key"))
    throw new TypeError("Invalid connector manifest");
  return value;
}

function normalize(manifest, binding) {
  const { workspaceId, integrationId, accountId, assignmentRevision } = binding;
  const ids = [workspaceId, integrationId, accountId];
  if (
    !ids.every((id) => typeof id === "string" && id.trim().length > 0) ||
    !Number.isSafeInteger(binding.approvalRevision) ||
    binding.approvalRevision < 0 ||
    !Number.isSafeInteger(assignmentRevision) ||
    assignmentRevision < 0
  )
    throw new TypeError("Invalid installation binding");
  const { schemaVersion, id, auth, config, capabilities } = validateManifest(manifest);
  const context = JSON.stringify([
    ...ids,
    assignmentRevision,
    schemaVersion,
    id,
    auth.method,
    auth.secretRef,
    config.map(({ key, type, required }) => [key, type, required]).sort(),
  ]);
  const operations = capabilities
    .map(({ operation, contractVersion, grants, webhooks }) => ({
      operation,
      contractVersion,
      grants: [...grants].sort(),
      subscriptions: webhooks.map(({ topic, recipient }) => JSON.stringify([topic, recipient])).sort(),
    }))
    .sort((a, b) => (a.operation < b.operation ? -1 : 1));
  const fingerprint = createHash("sha256")
    .update(JSON.stringify([context, operations]))
    .digest("hex");
  return { context, operations, fingerprint };
}

// approved comes only from the host's approval store. A fingerprint is not a credential.
export function planUpgrade(approved, candidate, binding) {
  const next = normalize(candidate, binding);
  const previous = approved === null ? null : normalize(approved.manifest, binding);
  if (previous && previous.fingerprint !== approved.fingerprint)
    throw new Error("Approval does not match installation or manifest");

  const retained = [];
  const requiresConsent = [];
  for (const op of next.operations) {
    const old = previous?.operations.find((item) => item.operation === op.operation);
    const covered =
      old &&
      previous.context === next.context &&
      old.contractVersion === op.contractVersion &&
      op.grants.every((g) => old.grants.includes(g)) &&
      op.subscriptions.every((s) => old.subscriptions.includes(s));
    (covered ? retained : requiresConsent).push(op.operation);
  }
  // Include the baseline, even if a revocation was followed by a re-grant (ABA).
  const reviewFingerprint = createHash("sha256")
    .update(
      JSON.stringify([binding.approvalRevision, previous?.fingerprint, next.fingerprint, candidate.version]),
    )
    .digest("hex");
  return { fingerprint: next.fingerprint, reviewFingerprint, retained, requiresConsent };
}
