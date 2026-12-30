import { test } from "node:test";
import assert from "node:assert/strict";
import example from "./examples/allegro-sandbox.json" with { type: "json" };
import { planUpgrade } from "./index.mjs";

const binding = { workspaceId: "w", integrationId: "i", accountId: "a", assignmentRevision: 1 };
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
  for (const field of Object.keys(binding)) {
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
  assert.deepEqual(planUpgrade(old, changed, binding).requiresConsent, ["UPDATE_PRICE"]);
  assert.deepEqual(planUpgrade(old, both, binding).requiresConsent, []);
  hooks[0].topic = "listing.changed";
  assert.throws(() => planUpgrade(old, changed, binding), /Invalid connector/);
  const publish = subset("PUBLISH");
  publish.capabilities[0].contractVersion = 1;
  assert.deepEqual(planUpgrade(approved(publish), example, binding).retained, []);
});

test("identity, credential reference and configuration changes fail closed", () => {
  for (const field of [{ id: "other" }, { auth: { ...price.auth, secretRef: "other" } }, { config: [] }]) {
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
