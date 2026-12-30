import { test } from "node:test";
import assert from "node:assert/strict";
import example from "./examples/allegro-sandbox.json" with { type: "json" };
import { planUpgrade } from "./index.mjs";

const binding = {
  workspaceId: "w",
  integrationId: "i",
  accountId: "a",
  approvalRevision: 1,
  assignmentRevision: 1,
};
const subset = (...ops) =>
  structuredClone({
    ...example,
    capabilities: example.capabilities.filter((c) => ops.includes(c.operation)),
  });
const price = subset("UPDATE_PRICE");
const both = subset("UPDATE_PRICE", "UPDATE_STOCK");
function approved(manifest) {
  return { manifest, fingerprint: planUpgrade(null, manifest, binding).fingerprint };
}

test("same scope cannot silently enable warehouse updates", () => {
  const change = planUpgrade(approved(price), both, binding);
  assert.deepEqual(change.retained, ["UPDATE_PRICE"]);
  assert.deepEqual(change.requiresConsent, ["UPDATE_STOCK"]);
  assert.notEqual(change.fingerprint, approved(price).fingerprint);
});

test("first installation requires explicit approval for every capability", () => {
  const change = planUpgrade(null, example, binding);
  assert.deepEqual(change.retained, []);
  assert.deepEqual(change.requiresConsent, [
    "END",
    "PUBLISH",
    "READ_LISTINGS",
    "UPDATE_CONTENT",
    "UPDATE_PRICE",
    "UPDATE_STOCK",
  ]);
});

test("reordering and release numbers do not invalidate existing approval", () => {
  const candidate = structuredClone(example);
  candidate.version = "2.0.0";
  candidate.capabilities.reverse().forEach((op) => op.grants.reverse());
  const old = approved(example);
  const change = planUpgrade(old, candidate, binding);
  assert.deepEqual(change.requiresConsent, []);
  assert.equal(change.fingerprint, old.fingerprint);
});

test("removal is immediate, later restoration requires consent", () => {
  const change = planUpgrade(approved(both), price, binding);
  assert.deepEqual(change.retained, ["UPDATE_PRICE"]);
  assert.deepEqual(change.requiresConsent, []);
  assert.deepEqual(
    planUpgrade({ manifest: price, fingerprint: change.fingerprint }, both, binding).requiresConsent,
    ["UPDATE_STOCK"],
  );
});

test("binding changes and edited approvals are rejected", () => {
  const old = approved(price);
  for (const field of Object.keys(binding).filter((k) => k !== "approvalRevision")) {
    assert.throws(
      () => planUpgrade(old, price, { ...binding, [field]: field === "assignmentRevision" ? 2 : "another" }),
      /Approval does not match/,
    );
  }
  assert.throws(() => planUpgrade({ ...old, manifest: both }, both, binding), /Approval does not match/);
  assert.throws(() => planUpgrade(null, price, { ...binding, accountId: "" }), /Invalid installation/);
});

test("subscription, recipient and operation contract changes need approval", () => {
  const changed = structuredClone(both);
  const hooks = changed.capabilities[0].webhooks;
  hooks.push({ topic: "listing.command", recipient: "primary" });
  assert.deepEqual(planUpgrade(approved(both), changed, binding).requiresConsent, ["UPDATE_PRICE"]);
  const old = approved(structuredClone(changed));
  hooks[0].recipient = "secondary";
  const review = planUpgrade(old, changed, binding);
  assert.deepEqual(review.retained, ["UPDATE_STOCK"]);
  assert.deepEqual(review.requiresConsent, ["UPDATE_PRICE"]);
  assert.notEqual(review.fingerprint, old.fingerprint);
  assert.deepEqual(planUpgrade(old, both, binding).requiresConsent, []);
  hooks[0].topic = "listing.changed";
  assert.throws(() => planUpgrade(old, changed, binding), /Invalid connector/);
  const publish = subset("PUBLISH");
  publish.capabilities[0].contractVersion = 1;
  const upgrade = planUpgrade(approved(publish), subset("PUBLISH"), binding);
  assert.deepEqual(upgrade.retained, []);
  assert.deepEqual(upgrade.requiresConsent, ["PUBLISH"]);
});

test("identity, credential reference and configuration changes fail closed", () => {
  for (const field of [
    { id: "other" },
    { auth: { ...price.auth, method: "oauth2-code" } },
    { config: [{ ...price.config[0], required: false }] },
    { auth: { ...price.auth, secretRef: "other" } },
    { config: [] },
  ]) {
    assert.deepEqual(planUpgrade(approved(price), { ...price, ...field }, binding).requiresConsent, [
      "UPDATE_PRICE",
    ]);
  }
  for (const extra of [
    { config: price.config.concat(price.config) },
    { $ref: "https://example.invalid" },
    { entrypoint: "run.js" },
  ]) {
    assert.throws(() => planUpgrade(null, { ...price, ...extra }, binding), /Invalid connector/);
  }
});

test("stale confirmation cannot restore concurrently revoked stock", () => {
  const request = subset("UPDATE_STOCK", "UPDATE_PRICE", "END");
  const shown = planUpgrade(approved(both), request, binding);
  const now = planUpgrade(approved(price), request, binding);
  assert.deepEqual(shown.requiresConsent, ["END"]);
  assert.deepEqual(now.requiresConsent, ["END", "UPDATE_STOCK"]);
  assert.notEqual(shown.reviewFingerprint, now.reviewFingerprint);
  const refreshed = planUpgrade(approved(both), request, { ...binding, approvalRevision: 2 });
  assert.notEqual(shown.reviewFingerprint, refreshed.reviewFingerprint);
});

test("unique operations and config keys even when their definitions differ", () => {
  const publish = subset("PUBLISH");
  publish.capabilities.push({ ...publish.capabilities[0], contractVersion: 1 });
  assert.throws(() => planUpgrade(null, publish, binding), /Invalid connector/);
  const other = structuredClone(price);
  other.config.push({ ...other.config[0], required: false });
  assert.throws(() => planUpgrade(null, other, binding), /Invalid connector/);
});

test("WATCH_LISTINGS requires an explicit recipient and both minimum grants", () => {
  const watch = {
    ...price,
    capabilities: [
      {
        operation: "WATCH_LISTINGS",
        contractVersion: 1,
        grants: ["events:read", "listings:read"],
        webhooks: [{ topic: "listing.changed", recipient: "primary" }],
      },
    ],
  };
  assert.deepEqual(planUpgrade(null, watch, binding).requiresConsent, ["WATCH_LISTINGS"]);
  for (const delta of [
    { grants: ["listings:read"] },
    { grants: ["events:read"] },
    { grants: ["events:read", "events:read"] },
    { webhooks: [{ topic: "listing.changed" }] },
    { webhooks: [] },
    { webhooks: [{ topic: "listing.command", recipient: "primary" }] },
  ]) {
    assert.throws(
      () => planUpgrade(null, { ...watch, capabilities: [{ ...watch.capabilities[0], ...delta }] }, binding),
      /Invalid connector/,
    );
  }
});

test("reject malformed revisions and blank bindings", () => {
  for (const diff of [
    { workspaceId: " " },
    { assignmentRevision: -1 },
    { approvalRevision: undefined },
    { approvalRevision: 0.5 },
  ])
    assert.throws(() => planUpgrade(null, price, { ...binding, ...diff }), /Invalid installation/);
});

test("declining a simultaneous expansion cannot reinstate a removed operation", () => {
  const request = subset("UPDATE_PRICE", "END");
  const mixed = planUpgrade(approved(both), request, binding);
  assert.deepEqual(mixed.retained, ["UPDATE_PRICE"]);
  assert.deepEqual(mixed.requiresConsent, ["END"]);
  const reduced = subset(...mixed.retained);
  const old = approved(reduced);
  const later = planUpgrade(old, both, { ...binding, approvalRevision: 2 });
  assert.deepEqual(later.requiresConsent, ["UPDATE_STOCK"]);
  assert.deepEqual(later.retained, ["UPDATE_PRICE"]);
  assert.notEqual(
    planUpgrade(old, price, binding).reviewFingerprint,
    planUpgrade(old, both, binding).reviewFingerprint,
  );
});

test("bind review to displayed release while keeping permissions stable", () => {
  const review = planUpgrade(approved(price), both, binding);
  assert.deepEqual(planUpgrade(approved(price), structuredClone(both), binding), review);
  const updated = planUpgrade(approved(price), { ...both, version: "2.0.0" }, binding);
  assert.notEqual(updated.reviewFingerprint, review.reviewFingerprint);
  assert.equal(updated.fingerprint, review.fingerprint);
});
