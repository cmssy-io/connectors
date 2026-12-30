import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { validateManifest } from "./index.mjs";

const load = (name) => JSON.parse(readFileSync(new URL(`./examples/${name}.json`, import.meta.url), "utf8"));

// Pinned literal, not derived from the example file: a drifting example must turn the test red.
const CATALOG = {
  schemaVersion: 1,
  id: "catalog-export",
  version: "1.0.0",
  auth: { method: "none" },
  config: [{ key: "locale", type: "string", required: true }],
  capabilities: [{ operation: "READ_PRODUCTS", contractVersion: 1, grants: ["products:read"], webhooks: [] }],
};
const capability = (m) => m.capabilities[0];

test("catalog example is a read-only adapter without OAuth or webhooks", () => {
  const example = load("catalog");
  assert.deepEqual(
    example,
    CATALOG,
    "examples/catalog.json drifted from the documented external-adapter shape",
  );
  assert.deepEqual(
    validateManifest(example),
    CATALOG,
    "validateManifest must return the manifest it accepted; a dropped or rewritten field changes what the runtime grants",
  );
});

test("allegro sandbox example validates and keeps its versioned write contracts", () => {
  const validated = validateManifest(load("allegro-sandbox"));
  const versions = Object.fromEntries(validated.capabilities.map((c) => [c.operation, c.contractVersion]));
  // Ratchet on purpose: the file belongs to the Allegro owner and may declare more operations.
  assert.equal(versions.UPDATE_PRICE, 2, "Allegro must stay on UPDATE_PRICE contract v2");
  assert.equal(versions.UPDATE_STOCK, 3, "Allegro must stay on UPDATE_STOCK contract v3");
});

const INVALID = {
  "secret in auth": (m) => {
    m.auth.clientSecret = "hunter2";
  },
  "secret at top level": (m) => {
    m.accessToken = "hunter2";
  },
  "secret value in config entry": (m) => {
    m.config[0].value = "hunter2";
  },
  "extra top-level key": (m) => {
    m.homepage = "https://example.test";
  },
  "extra capability key": (m) => {
    capability(m).priority = 1;
  },
  "unknown operation": (m) => {
    capability(m).operation = "DELETE_EVERYTHING";
  },
  "duplicate operation": (m) => {
    m.capabilities.push(structuredClone(capability(m)));
  },
  "schemaVersion as string": (m) => {
    m.schemaVersion = "1";
  },
  "numeric id": (m) => {
    m.id = 42;
  },
  "numeric version": (m) => {
    m.version = 1;
  },
  "config as object": (m) => {
    m.config = { locale: "string" };
  },
  "unknown config type": (m) => {
    m.config[0].type = "banana";
  },
  "non-boolean required": (m) => {
    m.config[0].required = "yes";
  },
  "capabilities as object": (m) => {
    m.capabilities = { READ_PRODUCTS: 1 };
  },
  "grants as string": (m) => {
    capability(m).grants = "products:read";
  },
  "webhooks as string": (m) => {
    capability(m).webhooks = "product.updated";
  },
  "unsupported schemaVersion": (m) => {
    m.schemaVersion = 2;
  },
  "unsupported contractVersion": (m) => {
    capability(m).contractVersion = 99;
  },
  "grant for another resource": (m) => {
    capability(m).grants = ["orders:read"];
  },
  "write grant on a read operation": (m) => {
    capability(m).grants = ["products:write"];
  },
};

for (const [name, mutate] of Object.entries(INVALID)) {
  test(`rejects ${name}`, () => {
    const manifest = structuredClone(CATALOG);
    mutate(manifest);
    assert.notDeepEqual(manifest, CATALOG, "mutation was a no-op, so this case proves nothing");
    assert.throws(
      () => validateManifest(manifest),
      Error,
      `manifest with ${name} was accepted; the only difference from the valid catalog manifest is that one change`,
    );
  });
}

test("non-object input is rejected", () => {
  for (const input of [null, undefined, [], "{}", 1]) {
    assert.throws(() => validateManifest(input), Error, `accepted ${JSON.stringify(input)} as a manifest`);
  }
});
