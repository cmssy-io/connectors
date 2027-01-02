// @ts-check
import assert from "node:assert/strict";
import { test } from "node:test";
import { spawnSync } from "node:child_process";
import { Readable } from "node:stream";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { readConfig } from "../../channel-connector/src/config.mjs";
import { answerSample, readSample } from "../src/catalog-probe.mjs";
import { discoveryOffer } from "../src/discovery-offer.mjs";

const now = Date.parse("2027-01-01T10:00:00Z");
const config = readConfig({
  CMSSY_API_URL: "https://offline.invalid/graphql",
  CMSSY_ACCOUNT_ID: "a".repeat(24),
  CMSSY_TOKEN:
    "ci_" + "b".repeat(24) + "_" + "c".repeat(24) + "_" + "x".repeat(43),
});
const sample = {
  planId: "d".repeat(24),
  expectedRevision: "e".repeat(64),
  nonce: "f7544bdf-bc4c-42d1-82fe-18abfa390074",
  accountId: config.accountId,
  successorIntegrationId: config.integrationId,
  tokenId: "f".repeat(24),
  expiresAt: new Date(now + 600000).toISOString(),
  keys: ["97", "23"].map((externalOfferId) => ({
    namespace: "adverts",
    externalOfferId,
  })),
};
const advert = (id) => ({
  id,
  title: "Phone case",
  status: "active",
  category_id: 65,
  contact: { phone: "PRIVATE" },
  external_id: "UNTRUSTED",
  price: {
    currency: "PLN",
    value: 29,
    negotiable: false,
    trade: false,
    budget: false,
  },
});
function harness(change = {}) {
  const events = [];
  let at = now;
  const checks = [];
  const answers = [];
  const settings = {
    answered: false,
    matched: true,
    rejectAt: 0,
    seller: "42",
    wrongId: false,
    expiredOn: "",
    badCheck: false,
    lost: false,
    grantChanged: false,
    ...change,
  };
  const transport = async (target, init) => {
    const url = new URL(target);
    assert.equal(init.redirect, "error");
    if (url.href === config.apiUrl) {
      assert.equal(init.method, "POST");
      const { query, variables } = JSON.parse(init.body);
      if (query.includes("checkCatalogProbe(")) {
        events.push("check");
        checks.push(variables);
        if (settings.rejectAt === checks.length)
          return Response.json({ errors: [{ message: "forbidden" }] });
        return Response.json({
          data: {
            listing: {
              checkCatalogProbe: settings.badCheck
                ? {}
                : {
                    answered: settings.answered,
                    expiresAt: new Date(now + 10000).toISOString(),
                  },
            },
          },
        });
      }
      assert.match(query, /answerCatalogProbe\(/);
      events.push("answer");
      answers.push(variables);
      if (settings.lost) throw new Error("offline");
      return Response.json({
        data: {
          listing: { answerCatalogProbe: { matched: settings.matched } },
        },
      });
    }
    assert.equal(url.origin, "https://www.olx.pl");
    assert.equal(init.method, "GET");
    assert.equal(init.headers.Authorization, "Bearer synthetic");
    const path = url.pathname.replace("/api/partner/", "");
    events.push(path);
    if (path === settings.expiredOn) at += 10000;
    if (path === "users/me")
      return Response.json({ data: { id: settings.seller } });
    assert.match(path, /^adverts\/[0-9]+$/);
    return Response.json({
      data: advert(settings.wrongId ? "999" : path.slice(8)),
    });
  };
  const token = async (valid) => {
    events.push("oauth");
    valid();
    return {
      token: "synthetic",
      assertActive: async () => {
        if (settings.grantChanged && events.includes("adverts/97"))
          throw new Error("superseded");
      },
    };
  };
  const run = (over = {}, env = {}) =>
    answerSample(
      config,
      { OLX_SELLER_ID: "42", ...env },
      JSON.stringify({ ...sample, ...over }),
      token,
      transport,
      () => at,
    );
  return { events, checks, answers, run, settings };
}

test("actual SDK checks seller and sample before each detail and submits only mapped observations", async () => {
  const h = harness();
  assert.deepEqual(await h.run(), { status: "MATCHED" });
  assert.deepEqual(h.events, [
    "check",
    "oauth",
    "users/me",
    "adverts/97",
    "check",
    "users/me",
    "adverts/23",
    "answer",
  ]);
  const { expiresAt, ...fields } = sample;
  for (const check of h.checks)
    assert.deepEqual(check, {
      ...fields,
      source: { marketplace: "olx", account: "42" },
    });
  const { planId, expectedRevision, nonce } = sample;
  const offers = ["97", "23"].map((id) =>
    discoveryOffer(advert(id), new Date(now).toISOString()),
  );
  assert.deepEqual(h.answers, [{ planId, expectedRevision, nonce, offers }]);
  assert.ok(!JSON.stringify(h.answers).includes("PRIVATE"));
});
test("rejects foreign, expired, malformed or oversized input without any I/O", async () => {
  for (const bad of [
    { accountId: "c".repeat(24) },
    { successorIntegrationId: "d".repeat(24) },
    { nonce: "no" },
    { keys: [] },
    { keys: [sample.keys[0], sample.keys[0]] },
    { keys: [{ namespace: "adverts", externalOfferId: "01" }] },
    { keys: [{ namespace: "offers", externalOfferId: "23" }] },
    {
      keys: Array.from({ length: 17 }, (_, i) => ({
        namespace: "adverts",
        externalOfferId: String(i + 1),
      })),
    },
    { expiresAt: new Date(now).toISOString() },
    { url: "https://other.invalid" },
  ]) {
    const h = harness();
    await assert.rejects(h.run(bad));
    assert.deepEqual(h.events, []);
  }
  const input = JSON.stringify(sample);
  assert.equal(
    await readSample(Readable.from([input.slice(0, 6), input.slice(6)])),
    input,
  );
  await assert.rejects(
    readSample(Readable.from(["x".repeat(16384), "x"])),
    /too large/,
  );
});
test("CLI refuses malformed stdin without echoing the challenge", () => {
  const child = spawnSync(process.execPath, ["src/cli.mjs", "probe"], {
    input: JSON.stringify(sample).slice(0, -1),
    encoding: "utf8",
    env: {
      CMSSY_API_URL: config.apiUrl,
      CMSSY_TOKEN: config.token,
      CMSSY_ACCOUNT_ID: config.accountId,
      OLX_SELLER_ID: "42",
      OLX_ACCESS_TOKEN: "synthetic",
    },
  });
  assert.equal(child.status, 1);
  assert.equal(child.stdout, "");
  assert.match(child.stderr, /OLX or Cmssy check failed/);
  assert.ok(!child.stderr.includes(sample.nonce));
});
test("CLI reports a lost mismatch on check as terminal without opening OLX", () => {
  const child = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `
 globalThis.fetch=async (url,init)=>{
   if(String(url)!==process.env.CMSSY_API_URL || !JSON.parse(init.body).query.includes("checkCatalogProbe(")) throw new Error("unexpected request");
   return Response.json({errors:[{message:"conflict",extensions:{code:"CONFLICT",reason:"PROBE_CONSUMED"}}]});
 };
 await import("./src/cli.mjs");
 `,
      "cli",
      "probe",
    ],
    {
      input: JSON.stringify({
        ...sample,
        expiresAt: new Date(Date.now() + 60000).toISOString(),
      }),
      encoding: "utf8",
      env: {
        CMSSY_API_URL: config.apiUrl,
        CMSSY_TOKEN: config.token,
        CMSSY_ACCOUNT_ID: config.accountId,
        OLX_SELLER_ID: "42",
        OLX_ACCESS_TOKEN: "synthetic",
      },
    },
  );
  assert.equal(child.status, 1);
  assert.deepEqual(JSON.parse(child.stdout), { status: "MISMATCH" });
  assert.equal(child.stderr, "");
});

test("expired OAuth sample does not create local credentials", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "probe-cli-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const child = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `
 import {run} from './src/runtime.mjs';
 try{await run(process.env,"probe",process.argv[1])}catch(e){console.error(e.message);process.exitCode=1}
 `,
      dir,
    ],
    {
      input: JSON.stringify({
        ...sample,
        expiresAt: new Date(0).toISOString(),
      }),
      encoding: "utf8",
      env: {
        CMSSY_API_URL: config.apiUrl,
        CMSSY_TOKEN: config.token,
        CMSSY_ACCOUNT_ID: config.accountId,
        OLX_SELLER_ID: "42",
        OLX_VAULT_KEY: Buffer.alloc(32, 1).toString("base64url"),
        OLX_CLIENT_ID: "123",
        OLX_CLIENT_SECRET: "fixture-secret",
        OLX_REDIRECT_URI: "https://qa.example.org/oauth/callback",
      },
    },
  );
  assert.equal(child.status, 1);
  assert.match(child.stderr, /Catalog sample expired/);
  assert.equal(existsSync(join(dir, "credentials.sqlite")), false);
});

test("revoked, malformed or already answered work never opens OAuth", async () => {
  for (const change of [{ rejectAt: 1 }, { badCheck: true }]) {
    const h = harness(change);
    await assert.rejects(h.run());
    assert.deepEqual(h.events, ["check"]);
  }
  const h = harness({ answered: true });
  assert.deepEqual(await h.run(), { status: "ALREADY_MATCHED" });
  assert.deepEqual(h.events, ["check"]);
});
test("revocation, expiry, seller or identity changes abort before another offer or answer", async () => {
  for (const [change, events] of [
    [{ rejectAt: 2 }, ["check", "oauth", "users/me", "adverts/97", "check"]],
    [{ seller: "43" }, ["check", "oauth", "users/me"]],
    [{ expiredOn: "users/me" }, ["check", "oauth", "users/me"]],
    [{ expiredOn: "adverts/97" }, ["check", "oauth", "users/me", "adverts/97"]],
    [{ grantChanged: true }, ["check", "oauth", "users/me", "adverts/97"]],
    [{ wrongId: true }, ["check", "oauth", "users/me", "adverts/97"]],
  ]) {
    const h = harness(change);
    await assert.rejects(h.run());
    assert.deepEqual(h.events, events);
  }
});
test("terminal mismatch and a lost answer never retry a submission", async () => {
  const h = harness({ matched: false });
  assert.deepEqual(await h.run(), { status: "MISMATCH" });
  assert.equal(h.answers.length, 1);
  const lost = harness({ lost: true });
  await assert.rejects(lost.run());
  assert.equal(lost.answers.length, 1);
  lost.settings.answered = true;
  assert.deepEqual(await lost.run(), { status: "ALREADY_MATCHED" });
  assert.equal(lost.answers.length, 1);
  assert.equal(lost.events.filter((v) => v === "oauth").length, 1);
});
test("uses a pinned SKU map bound to the successor, not the discovery reader", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "probe-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "map");
  const map = (id) => {
    const body =
      ["v1", config.workspaceId, id, config.accountId, "42"].join("\t") +
      "\n97\tCASE-97\n";
    writeFileSync(file, body);
    return {
      OLX_SKU_MAP_FILE: file,
      OLX_SKU_MAP_SHA256: createHash("sha256").update(body).digest("hex"),
    };
  };
  const h = harness();
  await assert.rejects(h.run({}, map("4".repeat(24))));
  assert.deepEqual(h.events, []);
  await h.run({}, map(config.integrationId));
  assert.deepEqual(
    h.answers[0].offers.map((row) => row.sku),
    ["CASE-97", null],
  );
});
