import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createVault, openSqliteCredentials } from "../../credentials/index.mjs";
import { startServer } from "../index.mjs";
import { fakeAllegro } from "./fake-allegro.mjs";

// Synthetic data only: every state directory is a private temp directory removed after the run.
const root = mkdtempSync(join(tmpdir(), "device-auth-"));
after(() => rmSync(root, { recursive: true, force: true }));

const MAIN = fileURLToPath(new URL("../main.mjs", import.meta.url));
const T0 = 1_800_000_000_000;
const MINUTE = 60_000;
const SECRET = "server-" + randomBytes(24).toString("hex");
const CLIENT_ID = "synthetic-client";
const CLIENT_SECRET = "client-" + randomBytes(24).toString("hex");
const KEYS = { v1: randomBytes(32).toString("base64url") };
const SELLER = "44001234";
const OTHER_SELLER = "44009999";
const BASE = {
  workspaceId: "a".repeat(24),
  integrationId: "b".repeat(24),
  accountId: "c".repeat(24),
  marketplace: "allegro",
  sellerId: SELLER,
  connectorId: "allegro-sandbox",
  version: "1.0.0",
  environment: "SANDBOX",
  fingerprint: "f".repeat(64),
  sessionId: "11111111-1111-4111-8111-111111111111",
  epoch: 1,
  expiresAt: T0 + 10 * MINUTE,
};
const SESSION_2 = "22222222-2222-4222-8222-222222222222";
const SESSION_3 = "33333333-3333-4333-8333-333333333333";
const PENDING_1 = { state: "PENDING", verificationUrl: "https://allegro.pl.allegrosandbox.pl/skojarz-aplikacje?code=USER1", interval: 5 };
const VERIFIED = { state: "VERIFIED", sellerId: SELLER };
const only = (state) => ({ state });

function gate() {
  let entered, open;
  const reached = new Promise((resolve) => (entered = resolve));
  const released = new Promise((resolve) => (open = resolve));
  return { reached, open, hold: () => (entered(), released) };
}

async function boot(t, { stateDir = mkdtempSync(join(root, "state-")), ...options } = {}) {
  const clock = { t: T0 };
  const logs = [];
  const fake = fakeAllegro({ clientId: CLIENT_ID, clientSecret: CLIENT_SECRET });
  const config = { fetch: fake.fetch, secret: SECRET, clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, stateDir, keys: KEYS, activeKeyId: "v1", now: () => clock.t, log: (entry) => logs.push(entry), ...options };
  const app = { clock, logs, fake, stateDir, service: await startServer(config) };
  t.after(() => app.service.close());

  app.post = async (body, headers = { authorization: "Bearer " + SECRET, "content-type": "application/json" }, path = "/v1/device", method = "POST") => {
    const res = await fetch(app.service.url + path, { method, headers, body: method === "GET" ? undefined : typeof body === "string" ? body : JSON.stringify(body) });
    const text = await res.text();
    return { status: res.status, text };
  };
  // Every contract answer is HTTP 200 with exactly the fields of its state.
  app.call = async (action, overrides = {}) => {
    const { status, text } = await app.post({ ...BASE, action, ...overrides });
    assert.equal(status, 200, `${action} must answer HTTP 200, the contract has no other status for a well-formed authenticated call`);
    return JSON.parse(text);
  };
  app.restart = async () => {
    await app.service.close();
    app.service = await startServer(config);
  };
  // Reads the grant the way the service would, straight from the vault file.
  app.withGrant = async (run, overrides = {}) => {
    const store = await openSqliteCredentials({ filename: join(stateDir, "grants.sqlite") });
    try {
      const input = { ...BASE, ...overrides };
      const scope = { workspaceId: input.workspaceId, integrationId: input.integrationId, environment: "SANDBOX", accountId: input.accountId, marketplace: "allegro", sellerId: input.sellerId, clientId: CLIENT_ID };
      return await run(createVault({ store, keys: KEYS, activeKeyId: "v1", now: () => clock.t }).scope(scope));
    } finally {
      await store.close();
    }
  };
  app.stored = (overrides) => app.withGrant(async (grant) => (await grant.status()).state, overrides);
  app.login = async (overrides = {}) => {
    await app.call("BEGIN", overrides);
    fake.approve(overrides.sellerId ?? SELLER);
    clock.t += 5000;
    assert.deepEqual(await app.call("CHECK", overrides), { state: "VERIFIED", sellerId: overrides.sellerId ?? SELLER }, "The approved device login did not verify, so the test has no grant to work with.");
  };
  return app;
}

test("device login over the HTTP route: pending, verified once, then testable", async (t) => {
  const app = await boot(t);
  assert.deepEqual(await app.call("BEGIN"), PENDING_1, "BEGIN must return only the Sandbox verification link and the polling interval.");
  assert.deepEqual(await app.call("CHECK"), PENDING_1, "A CHECK inside the polling interval must answer from memory.");
  assert.equal(app.fake.count("token"), 0, "A CHECK inside the polling interval reached Allegro; polling faster than the interval gets the device code slowed down.");
  assert.deepEqual(await app.call("TEST"), only("REAUTH_REQUIRED"), "TEST verified a session the seller has not approved yet.");

  app.clock.t += 5000;
  assert.deepEqual(await app.call("CHECK"), PENDING_1, "The seller has not approved yet.");
  app.fake.approve(SELLER);
  app.clock.t += 5000;
  assert.deepEqual(await app.call("CHECK"), VERIFIED);
  assert.equal(await app.stored(), "ACTIVE", "VERIFIED was answered but the vault holds no active grant.");

  const before = [...app.fake.calls];
  assert.deepEqual(await app.call("CHECK"), VERIFIED, "A repeated CHECK must repeat the outcome.");
  assert.deepEqual(app.fake.calls.slice(before.length), ["me"], "A repeated CHECK must only read the stored grant; the device code is spent and CHECK must never authorize twice.");
  assert.equal(app.fake.count("token"), 2, "Exactly one pending poll and one redemption were expected.");

  assert.deepEqual(await app.call("TEST"), VERIFIED);
  assert.deepEqual(app.fake.calls.slice(before.length + 1), ["me"], "TEST must ask GET /me for the seller and needs no refresh for a fresh token.");
  assert.deepEqual(app.fake.violations, [], "Every Allegro call must refuse redirects, carry a timeout and stay on the known Sandbox endpoints.");
});

test("the route refuses callers without the server secret before touching anything", async (t) => {
  const app = await boot(t);
  const body = { ...BASE, action: "BEGIN" };
  const json = { "content-type": "application/json" };
  for (const [why, headers] of [
    ["no credential", json],
    ["another secret of the same length", { ...json, authorization: "Bearer " + SECRET.replace(/.$/, (c) => (c === "0" ? "1" : "0")) }],
    ["the secret without the scheme", { ...json, authorization: SECRET }],
    ["a prefix of the secret", { ...json, authorization: "Bearer " + SECRET.slice(0, -1) }],
    ["basic scheme", { ...json, authorization: "Basic " + SECRET }],
  ]) {
    const { status, text } = await app.post(body, headers);
    assert.deepEqual({ status, text }, { status: 401, text: "" }, `A caller with ${why} was not refused.`);
  }
  assert.deepEqual((await app.post(body, undefined, "/v1/device/")).status, 404);
  assert.deepEqual((await app.post(body, undefined, "/v1/device?x=1")).status, 404);
  assert.deepEqual((await app.post(body, undefined, "/v1/device", "GET")).status, 405);
  assert.deepEqual((await app.post(body, { authorization: "Bearer " + SECRET, "content-type": "text/plain" })).status, 415);
  assert.deepEqual((await app.post({ ...body, note: "x".repeat(5000) })).status, 413);
  assert.deepEqual(app.fake.calls, [], "A refused request reached Allegro.");
  assert.deepEqual(await app.call("BEGIN"), PENDING_1, "A refused request consumed epoch 1 or a device code.");
});

test("input is flat and exact: one unknown, missing or malformed field rejects the request", async (t) => {
  const app = await boot(t);
  const bad = {
    action: ["begin", "REFRESH", null],
    workspaceId: ["A".repeat(24), "a".repeat(23), 1],
    integrationId: ["g".repeat(24), ""],
    accountId: ["c".repeat(25), null],
    marketplace: ["olx", "Allegro"],
    sellerId: [44001234, "44001234a", "", " 44001234"],
    connectorId: ["allegro", "allegro-production"],
    version: ["1.0.1", "1.0"],
    environment: ["PRODUCTION", "sandbox"],
    fingerprint: ["F".repeat(64), "f".repeat(63)],
    sessionId: ["11111111-1111-1111-8111-111111111111", "11111111-1111-4111-7111-111111111111", "11111111111141118111111111111111"],
    epoch: [0, -1, 1.5, "1", 2 ** 53],
    expiresAt: [0, "1800000000000", 1.5, null],
  };
  assert.deepEqual(Object.keys(bad), Object.keys(BASE).length === 12 ? ["action", ...Object.keys(BASE)] : [], "The table of malformed values must cover every field of the contract.");
  for (const [field, values] of Object.entries(bad))
    for (const value of values) {
      const { status, text } = await app.post({ ...BASE, action: "BEGIN", [field]: value });
      assert.deepEqual({ status, text }, { status: 400, text: "" }, `${field}=${JSON.stringify(value)} was accepted.`);
    }
  for (const field of ["action", ...Object.keys(BASE)]) {
    const body = { ...BASE, action: "BEGIN" };
    delete body[field];
    assert.equal((await app.post(body)).status, 400, `A request without ${field} was accepted.`);
  }
  assert.equal((await app.post({ ...BASE, action: "BEGIN", redirectUri: "https://example.invalid" })).status, 400, "An extra field was accepted; the input is exact.");
  for (const body of ["", "null", "[]", "{", JSON.stringify([{ ...BASE, action: "BEGIN" }])]) assert.equal((await app.post(body)).status, 400, `Body ${body.slice(0, 8)} was accepted.`);
  assert.deepEqual(app.fake.calls, [], "A malformed request reached Allegro.");
  assert.deepEqual(await app.call("BEGIN"), PENDING_1, "A malformed request consumed epoch 1.");
});

test("replayed and stale requests change nothing", async (t) => {
  const app = await boot(t);
  await app.call("BEGIN", { epoch: 5 });
  assert.deepEqual(await app.call("BEGIN", { epoch: 5 }), only("REAUTH_REQUIRED"), "A replayed BEGIN at the same epoch was accepted; the epoch must strictly increase.");
  assert.deepEqual(await app.call("BEGIN", { epoch: 4, sessionId: SESSION_2 }), only("REAUTH_REQUIRED"), "A BEGIN below the stored epoch was accepted.");
  assert.deepEqual(await app.call("DISCONNECT", { epoch: 5 }), only("REAUTH_REQUIRED"), "A DISCONNECT at the epoch of the BEGIN was accepted; it must use a newer epoch.");
  assert.deepEqual(await app.call("DISCONNECT", { epoch: 3 }), only("REAUTH_REQUIRED"), "A DISCONNECT below the stored epoch was accepted.");
  assert.equal(app.fake.count("device"), 1, "A rejected BEGIN asked Allegro for another device code.");

  app.fake.approve(SELLER);
  app.clock.t += 5000;
  for (const [why, overrides] of [
    ["another epoch", { epoch: 6 }],
    ["an older epoch", { epoch: 4 }],
    ["another session", { epoch: 5, sessionId: SESSION_2 }],
    ["another fingerprint", { epoch: 5, fingerprint: "e".repeat(64) }],
    ["another seller", { epoch: 5, sellerId: OTHER_SELLER }],
    ["another account", { epoch: 5, accountId: "d".repeat(24) }],
    ["another expiry", { epoch: 5, expiresAt: BASE.expiresAt + 1 }],
  ])
    assert.deepEqual(await app.call("CHECK", overrides), only("REAUTH_REQUIRED"), `A CHECK with ${why} than the BEGIN was served.`);
  assert.equal(app.fake.count("token"), 0, "A CHECK that does not match the BEGIN redeemed the device code.");
  assert.deepEqual(await app.call("CHECK", { epoch: 5 }), VERIFIED, "The rejected requests damaged the live session.");

  for (const [why, overrides] of [
    ["another epoch", { epoch: 6 }],
    ["another session", { epoch: 5, sessionId: SESSION_2 }],
    ["another fingerprint", { epoch: 5, fingerprint: "e".repeat(64) }],
    ["another seller", { epoch: 5, sellerId: OTHER_SELLER }],
  ])
    assert.deepEqual(await app.call("TEST", overrides), only("REAUTH_REQUIRED"), `A TEST with ${why} than the BEGIN was served.`);
  assert.deepEqual(await app.call("TEST", { epoch: 5, expiresAt: 1 }), VERIFIED, "TEST must ignore expiresAt.");
});

test("a grant that arrives after DISCONNECT is rejected by the vault revision", async (t) => {
  const app = await boot(t);
  await app.call("BEGIN");
  app.fake.approve(SELLER);
  app.clock.t += 5000;
  // The device code is redeemed and GET /me hangs: the tokens exist only in memory.
  const held = gate();
  app.fake.once("me", held.hold);
  const checking = app.call("CHECK");
  await held.reached;
  assert.deepEqual(await app.call("DISCONNECT", { epoch: 2 }), only("DISCONNECTED"));
  held.open();
  assert.deepEqual(await checking, only("REAUTH_REQUIRED"), "A CHECK that finished after the DISCONNECT reported success.");
  assert.equal(await app.stored(), "DISCONNECTED", "Tokens redeemed before the DISCONNECT were stored after it.");
  assert.deepEqual(await app.call("CHECK"), only("REAUTH_REQUIRED"), "The superseded session still answers.");
});

test("a grant from the superseded session never lands in the next one", async (t) => {
  const app = await boot(t);
  await app.call("BEGIN");
  app.fake.approve(SELLER);
  app.clock.t += 5000;
  const held = gate();
  app.fake.once("me", held.hold);
  const checking = app.call("CHECK");
  await held.reached;
  const next = { epoch: 2, sessionId: SESSION_2 };
  assert.equal((await app.call("BEGIN", next)).state, "PENDING");
  held.open();
  assert.deepEqual(await checking, only("REAUTH_REQUIRED"), "The first session completed although a newer BEGIN superseded it.");
  assert.equal(await app.stored(), "DISCONNECTED", "The first session's tokens were stored under the second session, which the seller has not approved.");
  assert.deepEqual(await app.call("TEST", next), only("REAUTH_REQUIRED"), "The second session tests as verified with the first session's grant.");

  app.fake.approve(SELLER);
  app.clock.t += 5000;
  assert.deepEqual(await app.call("CHECK", next), VERIFIED, "The second session could not complete after the first one was rejected.");
  assert.deepEqual(await app.call("TEST", next), VERIFIED);
});

test("a DISCONNECT during the token poll ends the session before anything is stored", async (t) => {
  const app = await boot(t);
  await app.call("BEGIN");
  app.fake.approve(SELLER);
  app.clock.t += 5000;
  const held = gate();
  app.fake.once("token", held.hold);
  const checking = app.call("CHECK");
  await held.reached;
  assert.deepEqual(await app.call("DISCONNECT", { epoch: 2 }), only("DISCONNECTED"));
  held.open();
  assert.deepEqual(await checking, only("REAUTH_REQUIRED"));
  assert.equal(app.fake.count("me"), 0, "The superseded session went on to verify its tokens.");
  assert.equal(await app.stored(), "DISCONNECTED");
});

test("a new BEGIN wipes the previous grant before its own login completes", async (t) => {
  const app = await boot(t);
  await app.login();
  const next = { epoch: 2, sessionId: SESSION_2 };
  assert.equal((await app.call("BEGIN", next)).state, "PENDING");
  assert.equal(await app.stored(), "DISCONNECTED", "The grant of epoch 1 survived the BEGIN of epoch 2.");
  assert.deepEqual(await app.call("TEST", next), only("REAUTH_REQUIRED"), "Epoch 2 tests as verified with the grant of epoch 1, before the seller approved it.");
  assert.deepEqual(await app.call("TEST"), only("REAUTH_REQUIRED"), "Epoch 1 still answers after it was superseded.");

  // Another seller is another vault scope: the old seller's grant must not stay behind.
  await app.login({ ...next, epoch: 3, sessionId: SESSION_3 });
  const moved = { epoch: 4, sessionId: SESSION_2, sellerId: OTHER_SELLER };
  assert.equal((await app.call("BEGIN", moved)).state, "PENDING");
  assert.equal(await app.stored(), "DISCONNECTED", "Switching the installation to another seller left the previous seller's grant in the vault.");
});

test("logout: DISCONNECT wipes the grant, repeats safely and frees the installation for a new login", async (t) => {
  const app = await boot(t);
  assert.deepEqual(await app.call("DISCONNECT", { workspaceId: "d".repeat(24), epoch: 7 }), only("DISCONNECTED"), "DISCONNECT of an installation that never logged in must succeed.");

  await app.login();
  assert.deepEqual(await app.call("DISCONNECT", { epoch: 1 }), only("REAUTH_REQUIRED"));
  assert.deepEqual(await app.call("TEST"), VERIFIED, "A replayed DISCONNECT at a used epoch wiped the live grant.");

  const logout = { epoch: 2 };
  assert.deepEqual(await app.call("DISCONNECT", logout), only("DISCONNECTED"));
  assert.equal(await app.stored(), "DISCONNECTED", "DISCONNECTED was answered but the vault still serves the grant.");
  assert.deepEqual(await app.call("DISCONNECT", logout), only("DISCONNECTED"), "A retried DISCONNECT at the same epoch must repeat the answer; Core retries after a lost response.");
  assert.deepEqual(await app.call("DISCONNECT", { ...logout, sessionId: SESSION_2 }), only("REAUTH_REQUIRED"), "The epoch of a DISCONNECT was reused for another session.");
  assert.deepEqual(await app.call("TEST"), only("REAUTH_REQUIRED"), "TEST verified a disconnected installation.");
  assert.deepEqual(await app.call("CHECK"), only("REAUTH_REQUIRED"), "CHECK answered for a disconnected session.");
  assert.deepEqual(await app.call("BEGIN"), only("REAUTH_REQUIRED"), "A BEGIN from before the DISCONNECT was accepted after it.");

  await app.login({ epoch: 3, sessionId: SESSION_3 });
  assert.deepEqual(await app.call("TEST", { epoch: 3, sessionId: SESSION_3 }), VERIFIED);
});

test("concurrent CHECKs redeem the device code once", async (t) => {
  const app = await boot(t);
  await app.call("BEGIN");
  app.fake.approve(SELLER);
  app.clock.t += 5000;
  const held = gate();
  app.fake.once("token", held.hold);
  const first = app.call("CHECK");
  await held.reached;
  const second = app.call("CHECK");
  const third = app.call("CHECK");
  // Give the followers time to reach the service while the redemption is still in flight.
  await app.call("TEST");
  held.open();
  assert.deepEqual(await Promise.all([first, second, third]), [VERIFIED, VERIFIED, VERIFIED], "A CHECK that arrived during the redemption got another outcome than the one that redeemed.");
  assert.equal(app.fake.count("token"), 1, "The device code was sent to Allegro more than once.");
});

test("concurrent BEGINs leave exactly the newest session alive", async (t) => {
  const app = await boot(t);
  const older = { epoch: 8 };
  const newer = { epoch: 9, sessionId: SESSION_2 };
  const [, second] = await Promise.all([app.call("BEGIN", older), app.call("BEGIN", newer)]);
  assert.equal(second.state, "PENDING", "The BEGIN with the highest epoch lost the race.");
  app.fake.approve(SELLER);
  app.clock.t += 5000;
  assert.deepEqual(await app.call("CHECK", older), only("REAUTH_REQUIRED"), "The older of two concurrent BEGINs is still live.");
  assert.deepEqual(await app.call("CHECK", newer), VERIFIED);
});

test("a token of another seller is never stored", async (t) => {
  const app = await boot(t);
  await app.call("BEGIN");
  app.fake.approve(OTHER_SELLER);
  app.clock.t += 5000;
  assert.deepEqual(await app.call("CHECK"), only("WRONG_SELLER"), "GET /me named another seller than the installation's.");
  assert.equal(await app.stored(), "DISCONNECTED", "A grant of the wrong seller was stored under the installation's seller.");
  assert.equal(await app.stored({ sellerId: OTHER_SELLER }), "DISCONNECTED", "A grant was stored for a seller the installation does not name.");
  const before = app.fake.calls.length;
  assert.deepEqual(await app.call("CHECK"), only("WRONG_SELLER"), "The outcome of the session changed on a repeated CHECK.");
  assert.equal(app.fake.calls.length, before, "A settled session reached Allegro again.");
  assert.deepEqual(await app.call("TEST"), only("REAUTH_REQUIRED"));
});

test("TEST reports a grant whose seller changed at the marketplace", async (t) => {
  const app = await boot(t);
  await app.login();
  app.fake.reassign(OTHER_SELLER);
  app.clock.t += 13 * 60 * MINUTE;
  assert.deepEqual(await app.call("TEST", { expiresAt: 1 }), only("WRONG_SELLER"), "The refreshed token belongs to another seller and was accepted.");
  assert.equal(app.fake.count("refresh"), 1);
});

test("the seller's refusal, an expired code and an expired session each end the login", async (t) => {
  const denied = await boot(t);
  await denied.call("BEGIN");
  denied.fake.deny();
  denied.clock.t += 5000;
  assert.deepEqual(await denied.call("CHECK"), only("DENIED"));
  assert.deepEqual(await denied.call("CHECK"), only("DENIED"), "A denied session must stay denied.");
  assert.equal(denied.fake.count("token"), 1, "A denied session polled Allegro again.");

  const spent = await boot(t);
  await spent.call("BEGIN");
  spent.fake.expire();
  spent.clock.t += 5000;
  assert.deepEqual(await spent.call("CHECK"), only("EXPIRED"));

  const late = await boot(t);
  assert.deepEqual(await late.call("BEGIN", { expiresAt: T0 }), only("EXPIRED"), "A BEGIN that already expired was started.");
  assert.equal(late.fake.count("device"), 0);
  assert.deepEqual(await late.call("BEGIN"), PENDING_1, "The expired BEGIN consumed epoch 1.");
  late.fake.approve(SELLER);
  late.clock.t = BASE.expiresAt;
  assert.deepEqual(await late.call("CHECK"), only("EXPIRED"), "A CHECK at expiresAt redeemed the device code; the session lasts ten minutes from BEGIN.");
  assert.equal(late.fake.count("token"), 0);
  assert.equal(await late.stored(), "DISCONNECTED");

  // Allegro's own lifetime for the device code may be shorter than the session.
  const short = await boot(t);
  short.fake.settings.expiresIn = 60;
  await short.call("BEGIN");
  short.fake.approve(SELLER);
  short.clock.t += MINUTE;
  assert.deepEqual(await short.call("CHECK"), only("EXPIRED"), "A device code past Allegro's expires_in was polled.");
});

test("a restart keeps the epoch and the grant, and fails pending logins closed", async (t) => {
  const app = await boot(t);
  await app.call("BEGIN", { epoch: 3 });
  app.fake.approve(SELLER);
  await app.restart();
  app.clock.t += 5000;
  assert.deepEqual(await app.call("CHECK", { epoch: 3 }), only("EXPIRED"), "A login that was pending before the restart completed after it; the device code lives in memory only.");
  assert.equal(app.fake.count("token"), 0);
  assert.deepEqual(await app.call("BEGIN", { epoch: 3 }), only("REAUTH_REQUIRED"), "Epoch 3 was accepted twice across a restart; the epoch must be durable.");
  assert.deepEqual(await app.call("BEGIN", { epoch: 2, sessionId: SESSION_2 }), only("REAUTH_REQUIRED"), "An epoch below the stored one was accepted after a restart.");

  const next = { epoch: 4, sessionId: SESSION_2 };
  await app.login(next);
  await app.restart();
  assert.deepEqual(await app.call("TEST", next), VERIFIED, "The verified grant did not survive a restart.");
  assert.deepEqual(await app.call("CHECK", next), VERIFIED, "A CHECK retried after the restart must report the stored grant.");
  assert.equal(app.fake.count("token"), 1, "A CHECK after the restart redeemed a device code.");
  assert.deepEqual(await app.call("DISCONNECT", { epoch: 5 }), only("DISCONNECTED"));
  await app.restart();
  assert.deepEqual(await app.call("DISCONNECT", { epoch: 5 }), only("DISCONNECTED"), "A DISCONNECT retried after a restart must repeat the answer.");
  assert.deepEqual(await app.call("TEST", next), only("REAUTH_REQUIRED"));
});

test("TEST refreshes through the vault and asks GET /me again", async (t) => {
  const app = await boot(t);
  await app.login();
  app.clock.t += 13 * 60 * MINUTE;
  const before = app.fake.calls.length;
  assert.deepEqual(await app.call("TEST"), VERIFIED, "TEST must ignore expiresAt and refresh an expired access token.");
  assert.deepEqual(app.fake.calls.slice(before), ["refresh", "me", "me"], "An expired token is refreshed once, verified by the vault, then read by TEST.");

  // Allegro rejects the access token early: one forced refresh, then the answer stands.
  app.fake.revoke({ accessOnly: true });
  const forced = app.fake.calls.length;
  assert.deepEqual(await app.call("TEST"), VERIFIED);
  assert.deepEqual(app.fake.calls.slice(forced), ["me", "refresh", "me", "me"]);

  app.fake.revoke();
  assert.deepEqual(await app.call("TEST"), only("REAUTH_REQUIRED"), "A grant Allegro revoked still tests as verified.");
  assert.equal(await app.stored(), "REAUTH", "The revoked grant was not wiped.");
  assert.deepEqual(await app.call("CHECK"), only("EXPIRED"), "A spent device session cannot test a grant after the deadline.");
});

test("a replay before the deadline checks that the grant is still valid", async (t) => {
  const app = await boot(t);
  await app.login();
  app.fake.revoke();
  assert.deepEqual(await app.call("CHECK"), only("REAUTH_REQUIRED"), "CHECK reported a revoked grant as verified.");
});

test("an unknown refresh outcome blocks the grant instead of spending the refresh token twice", async (t) => {
  const app = await boot(t);
  await app.login();
  app.clock.t += 13 * 60 * MINUTE;
  app.fake.once("refresh", () => {
    throw new TypeError("fetch failed", { cause: { code: "ECONNRESET" } });
  });
  assert.deepEqual(await app.call("TEST"), only("REAUTH_REQUIRED"));
  assert.deepEqual(await app.call("TEST"), only("REAUTH_REQUIRED"));
  assert.equal(app.fake.count("refresh"), 1, "The refresh token was sent again after an unknown outcome.");
});

test("a refresh that provably never left keeps the grant", async (t) => {
  const app = await boot(t);
  await app.login();
  app.clock.t += 13 * 60 * MINUTE;
  app.fake.once("refresh", () => {
    throw new TypeError("fetch failed", { cause: { code: "ECONNREFUSED" } });
  });
  assert.deepEqual(await app.call("TEST"), only("UNAVAILABLE"));
  assert.deepEqual(await app.call("TEST"), VERIFIED, "A connection that was never established cost the seller the grant.");
});

test("a token that can do more than read is never stored", async (t) => {
  for (const scope of ["allegro:api:profile:read allegro:api:sale:offers:read allegro:api:sale:offers:write", "allegro_api", "allegro:api:profile:read allegro:api:sale:offers:write", "allegro:api:profile:read allegro:api:orders:read", "", undefined]) {
    const app = await boot(t);
    app.fake.settings.scope = scope;
    await app.call("BEGIN");
    app.fake.approve(SELLER);
    app.clock.t += 5000;
    assert.deepEqual(await app.call("CHECK"), only("UNAVAILABLE"), `A token with scope ${JSON.stringify(scope)} was accepted; only the two read scopes are allowed.`);
    assert.equal(app.fake.count("me"), 0, "A token outside the read scopes was used.");
    assert.equal(await app.stored(), "DISCONNECTED", "A token outside the read scopes was stored.");
    assert.deepEqual(await app.call("CHECK"), only("UNAVAILABLE"), "The session must stay settled.");
    assert.equal(app.fake.count("token"), 1);
  }

  const app = await boot(t);
  await app.login();
  app.fake.settings.scope = "allegro:api:profile:read allegro:api:sale:offers:write";
  app.clock.t += 13 * 60 * MINUTE;
  assert.deepEqual(await app.call("TEST"), only("REAUTH_REQUIRED"), "A refresh that widened the token to a write scope was accepted.");
  assert.notEqual(await app.stored(), "ACTIVE", "The widened token is being served.");
});

test("the verification link must be on the exact Sandbox origin", async (t) => {
  for (const verificationUrl of [
    "https://allegro.pl/skojarz-aplikacje?code=X",
    "http://allegro.pl.allegrosandbox.pl/skojarz-aplikacje?code=X",
    "https://allegro.pl.allegrosandbox.pl.example.invalid/x",
    "https://allegro.pl.allegrosandbox.pl@example.invalid/x",
    "https://user:pass@allegro.pl.allegrosandbox.pl/x",
    "https://api.allegro.pl.allegrosandbox.pl/x",
    "https://allegro.pl.allegrosandbox.pl:8443/x",
    "//allegro.pl.allegrosandbox.pl/x",
    "javascript:alert(1)",
    42,
  ]) {
    const app = await boot(t);
    app.fake.settings.verificationUrl = verificationUrl;
    const { text } = await app.post({ ...BASE, action: "BEGIN" });
    assert.equal(text, '{"state":"UNAVAILABLE"}', `The link ${JSON.stringify(verificationUrl)} was passed to Core.`);
    assert.deepEqual(await app.call("CHECK"), only("EXPIRED"), "A BEGIN without a usable link left a session behind.");
  }
});

test("Allegro trouble is UNAVAILABLE and never a guess", async (t) => {
  const app = await boot(t);
  app.fake.once("device", () => new Response(null, { status: 302, headers: { location: "https://example.invalid/" } }));
  assert.deepEqual(await app.call("BEGIN"), only("UNAVAILABLE"), "A redirect from Allegro was followed or trusted.");
  assert.deepEqual(await app.call("BEGIN"), only("REAUTH_REQUIRED"), "A failed BEGIN must use up its epoch; Core cannot tell a failed BEGIN from a lost answer.");
  app.fake.once("device", () => new Response("{}", { status: 503 }));
  assert.deepEqual(await app.call("BEGIN", { epoch: 2 }), only("UNAVAILABLE"));

  assert.deepEqual(await app.call("BEGIN", { epoch: 3 }), PENDING_1, "After a failed BEGIN a new epoch must start cleanly.");
  app.fake.approve(SELLER);
  app.clock.t += 5000;
  app.fake.once("token", () => {
    throw new TypeError("fetch failed");
  });
  assert.deepEqual(await app.call("CHECK", { epoch: 3 }), only("UNAVAILABLE"), "A lost token poll is not an outcome.");
  app.clock.t += 5000;
  app.fake.once("me", () => new Response("{}", { status: 500 }));
  assert.deepEqual(await app.call("CHECK", { epoch: 3 }), only("UNAVAILABLE"), "GET /me failed, so the seller is not confirmed.");
  assert.equal(await app.stored(), "DISCONNECTED", "Tokens were stored without a confirmed seller.");
  assert.deepEqual(await app.call("CHECK", { epoch: 3 }), VERIFIED, "The redeemed tokens must be verified on the next CHECK; the device code cannot be redeemed again.");
  assert.equal(app.fake.count("token"), 2, "One lost poll and one redemption were expected.");

  app.fake.once("me", () => new Response("{}", { status: 500 }));
  assert.deepEqual(await app.call("TEST", { epoch: 3 }), only("UNAVAILABLE"));
  assert.deepEqual(await app.call("TEST", { epoch: 3 }), VERIFIED, "A failed GET /me must not cost the grant.");
});

test("slow_down widens the interval that Core is told", async (t) => {
  const app = await boot(t);
  await app.call("BEGIN");
  app.clock.t += 5000;
  app.fake.once("token", () => new Response('{"error":"slow_down"}', { status: 400 }));
  assert.deepEqual(await app.call("CHECK"), { ...PENDING_1, interval: 10 });
  app.clock.t += 9000;
  await app.call("CHECK");
  assert.equal(app.fake.count("token"), 1, "A CHECK before the widened interval reached Allegro.");

  const wide = await boot(t);
  wide.fake.settings.interval = 900;
  assert.equal((await wide.call("BEGIN")).interval, 120, "The interval must stay within 1..120.");
});

test("pending logins are bounded and expired ones make room", async (t) => {
  const app = await boot(t, { maxPending: 2 });
  const of = (n) => ({ integrationId: String(n).repeat(24) });
  assert.equal((await app.call("BEGIN", of(1))).state, "PENDING");
  assert.equal((await app.call("BEGIN", of(2))).state, "PENDING");
  assert.deepEqual(await app.call("BEGIN", of(3)), only("UNAVAILABLE"), "A third pending login was held although the bound is two.");
  assert.equal(app.fake.count("device"), 2);
  assert.equal((await app.call("BEGIN", { ...of(2), epoch: 2, sessionId: SESSION_2 })).state, "PENDING", "Replacing an installation's own pending login needs no extra room.");

  app.clock.t = BASE.expiresAt;
  const later = { ...of(3), expiresAt: BASE.expiresAt + 10 * MINUTE };
  assert.equal((await app.call("BEGIN", later)).state, "PENDING", "Expired logins still occupy the bound.");
});

test("logs and files at rest hold no secret, token, link or session id", async (t) => {
  const app = await boot(t);
  await app.login();
  await app.call("TEST");
  await app.post({ ...BASE, action: "BEGIN" }, { authorization: "Bearer wrong-" + SECRET, "content-type": "application/json" });
  await app.call("DISCONNECT", { epoch: 2 });
  await app.login({ epoch: 3, sessionId: SESSION_3 });

  assert.deepEqual(
    app.logs.map(({ status, action, state, epoch }) => [status, action, state, epoch]),
    [
      [200, "BEGIN", "PENDING", 1],
      [200, "CHECK", "VERIFIED", 1],
      [200, "TEST", "VERIFIED", 1],
      [401, undefined, undefined, undefined],
      [200, "DISCONNECT", "DISCONNECTED", 2],
      [200, "BEGIN", "PENDING", 3],
      [200, "CHECK", "VERIFIED", 3],
    ],
    "Every request is logged once with its outcome.",
  );
  assert.deepEqual(Object.keys(app.logs[0]).sort(), ["action", "at", "epoch", "integrationId", "ms", "state", "status", "workspaceId"], "A log entry gained a field; check that it cannot carry a secret.");
  assert.equal(app.fake.issued.length, 4, "Two logins must have issued two token pairs for the scan below to mean anything.");
  const secrets = [SECRET, CLIENT_SECRET, ...app.fake.issued, "fake-device-", "USER1", BASE.sessionId, SESSION_3, KEYS.v1];
  const logged = JSON.stringify(app.logs);
  for (const secret of secrets) assert.equal(logged.includes(secret), false, `The log contains ${secret.slice(0, 12)}...`);

  await app.service.close();
  const files = readdirSync(app.stateDir);
  assert.deepEqual(files.filter((name) => !/-journal$/.test(name)).sort(), ["epochs.sqlite", "grants.sqlite"]);
  for (const name of files) {
    const bytes = readFileSync(join(app.stateDir, name)).toString("latin1");
    for (const secret of secrets) assert.equal(bytes.includes(secret), false, `${name} holds ${secret.slice(0, 12)}... in the clear.`);
  }
  app.service = await startServer({ fetch: app.fake.fetch, secret: SECRET, clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, stateDir: app.stateDir, keys: KEYS, activeKeyId: "v1" });
});

test("the entry point starts from mounted files and refuses a shared environment", { timeout: 20000 }, async (t) => {
  const dir = mkdtempSync(join(root, "host-"));
  for (const name of ["secrets", "keys", "state"]) mkdirSync(join(dir, name), { mode: 0o700 });
  writeFileSync(join(dir, "secrets", "server-secret"), SECRET + "\n", { mode: 0o400 });
  writeFileSync(join(dir, "secrets", "allegro-client-secret"), CLIENT_SECRET + "\n", { mode: 0o400 });
  writeFileSync(join(dir, "keys", "v1"), KEYS.v1 + "\n", { mode: 0o400 });
  const env = {
    DEVICE_AUTH_CLIENT_ID: CLIENT_ID,
    DEVICE_AUTH_SECRETS_DIR: join(dir, "secrets"),
    DEVICE_AUTH_KEYS_DIR: join(dir, "keys"),
    DEVICE_AUTH_ACTIVE_KEY: "v1",
    DEVICE_AUTH_STATE_DIR: join(dir, "state"),
    DEVICE_AUTH_PORT: "0",
  };

  const shared = spawnSync(process.execPath, [MAIN], { env: { ...env, ALLEGRO_CLIENT_SECRET: "private-value" }, encoding: "utf8", timeout: 10000 });
  assert.equal(shared.status, 1, "The service started beside the CLI's Allegro configuration.");
  assert.match(shared.stderr, /clean environment/);
  assert.doesNotMatch(shared.stderr + shared.stdout, /private-value/);
  assert.deepEqual(readdirSync(join(dir, "state")), [], "A refused start created state files.");

  const child = spawn(process.execPath, [MAIN], { env, stdio: ["ignore", "pipe", "inherit"] });
  t.after(() => child.kill("SIGKILL"));
  const exited = once(child, "exit");
  const [line] = await once(createInterface({ input: child.stdout }), "line");
  const { listening } = JSON.parse(line);
  assert.match(listening, /^http:\/\/127\.0\.0\.1:\d+$/, "The default address must be loopback.");
  const refused = await fetch(listening + "/v1/device", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...BASE, action: "TEST" }) });
  assert.equal(refused.status, 401);
  // TEST of an installation that never logged in reaches the ledger and no marketplace.
  const answered = await fetch(listening + "/v1/device", { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer " + SECRET }, body: JSON.stringify({ ...BASE, action: "TEST" }) });
  assert.deepEqual([answered.status, await answered.json()], [200, only("REAUTH_REQUIRED")]);
  child.kill("SIGTERM");
  assert.deepEqual(await exited, [0, null], "SIGTERM must close the server and the stores cleanly.");
});

test("the server refuses an unsafe start", async () => {
  const stateDir = mkdtempSync(join(root, "state-"));
  const config = { fetch: async () => assert.fail("no request expected"), secret: SECRET, clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, stateDir, keys: KEYS, activeKeyId: "v1" };
  await assert.rejects(startServer({ ...config, host: "0.0.0.0" }).then((server) => server.close()), /loopback only/, "Plain HTTP on a routable address would send the server secret in the clear.");
  await assert.rejects(startServer({ ...config, secret: "short" }), /secret must be/);
  await assert.rejects(startServer({ ...config, fetch: undefined }), /must be functions/);
  await assert.rejects(startServer({ ...config, stateDir: "relative" }), /absolute/);
  await assert.rejects(startServer({ ...config, stateDir: join(stateDir, "missing") }), (error) => error.code === "STORE_UNSAFE");
  assert.deepEqual(readdirSync(stateDir), [], "A refused start left files behind.");
});

test("an incomplete grant cannot verify a seller even if /me would succeed", async (t) => {
  const app = await boot(t);
  app.fake.settings.scope = "allegro:api:profile:read";
  await app.call("BEGIN");
  app.fake.approve(SELLER);
  app.clock.t += 5000;
  assert.deepEqual(await app.call("CHECK"), only("UNAVAILABLE"));
  assert.equal(await app.stored(), "DISCONNECTED");
});

test("expiry during the seller check leaves no active grant", async (t) => {
  const app = await boot(t);
  await app.call("BEGIN");
  app.fake.approve(SELLER);
  app.clock.t += 5000;
  app.fake.once("me", () => { app.clock.t = BASE.expiresAt; });
  assert.deepEqual(await app.call("CHECK"), only("EXPIRED"));
  assert.equal(await app.stored(), "DISCONNECTED");
});

test("disconnect can be acknowledged after rotation and for a retired release", async (t) => {
  const app = await boot(t);
  await app.login();
  assert.deepEqual(await app.call("DISCONNECT", { epoch: 2 }), only("DISCONNECTED"));
  await app.service.close();
  const next = await boot(t, { stateDir: app.stateDir, clientId: "replacement" });
  assert.deepEqual(await next.call("DISCONNECT", { epoch: 2 }), only("DISCONNECTED"));
  assert.deepEqual(await next.call("DISCONNECT", { epoch: 3, version: "0.9.9" }), only("DISCONNECTED"));
});

test("DESCRIBE advertises only the supported sandbox target before an installation exists", async (t) => {
  const app = await boot(t);
  const request = { action: "DESCRIBE" };
  assert.equal((await app.post(request, {})).status, 401);
  assert.equal((await app.post({ ...request, sellerId: SELLER })).status, 400);
  const answer = await app.post(request);
  assert.equal(answer.status, 200);
  assert.deepEqual(JSON.parse(answer.text), {
    marketplace: "allegro", connectorId: "allegro-sandbox", version: "1.0.0",
    environment: "SANDBOX", verificationOrigin: "https://allegro.pl.allegrosandbox.pl",
  });
  assert.deepEqual(app.fake.calls, []);
});

test("BEGIN clears an existing vault entry even without a ledger row", async (t) => {
  const app = await boot(t);
  await app.withGrant((grant) => grant.authorize({ accessToken: "fake-before", refreshToken: "fake-initial", expiresAt: T0 + MINUTE }, async () => true));
  assert.equal(await app.stored(), "ACTIVE");
  assert.deepEqual(await app.call("BEGIN"), PENDING_1);
  assert.equal(await app.stored(), "DISCONNECTED");
});

test("a vault revision change during the poll precludes saving the result", async (t) => {
  const app = await boot(t);
  await app.call("BEGIN");
  app.fake.approve(SELLER);
  app.clock.t += 5000;
  app.fake.once("token", async () => { await app.withGrant((grant) => grant.disconnect()); });
  assert.deepEqual(await app.call("CHECK"), only("REAUTH_REQUIRED"));
  assert.equal(await app.stored(), "DISCONNECTED");
});

test("a redirected successful response cannot deliver a verification link", async (t) => {
  const app = await boot(t);
  const answer = Response.json({ device_code: "fake", verification_uri_complete: PENDING_1.verificationUrl, interval: 5, expires_in: 60 });
  Object.defineProperty(answer, "redirected", { value: true });
  app.fake.once("device", () => answer);
  assert.deepEqual(await app.call("BEGIN"), only("UNAVAILABLE"));
});

test("TEST checks the session before reading the vault and the seller on a cached token", async (t) => {
  const app = await boot(t);
  await app.login();
  const calls = app.fake.count("me");
  assert.deepEqual(await app.call("TEST", { epoch: 2 }), only("REAUTH_REQUIRED"));
  assert.equal(app.fake.count("me"), calls);
  app.fake.once("me", () => Response.json({ id: OTHER_SELLER }));
  assert.deepEqual(await app.call("TEST"), only("WRONG_SELLER"));
});

test("an epoch compare-and-swap refuses reuse even by the current holder", async () => {
  const { openLedger } = await import("../src/ledger.mjs");
  const ledger = openLedger({ filename: join(mkdtempSync(join(root, "epochs-")), "epochs.sqlite") });
  try {
    const row = { ...BASE, session: BASE.fingerprint, action: "BEGIN", clientId: CLIENT_ID };
    assert.equal(ledger.advance("installation", 0, row), true);
    assert.equal(ledger.advance("installation", 1, { ...row, action: "DISCONNECT" }), false);
    assert.equal(ledger.get("installation").action, "BEGIN");
  } finally { ledger.close(); }
});

test("a pending poll cannot return the verification link after disconnect", async (t) => {
  const app = await boot(t);
  await app.call("BEGIN");
  app.clock.t += 5000;
  const held = gate();
  app.fake.once("token", held.hold);
  const checking = app.call("CHECK");
  await held.reached;
  const stopped = await app.call("DISCONNECT", { epoch: 2 });
  held.open();
  assert.deepEqual(stopped, only("DISCONNECTED"));
  assert.deepEqual(await checking, only("REAUTH_REQUIRED"));
});

test("late 401 from an older test cannot rotate the replacement grant", async (t) => {
  const app = await boot(t);
  await app.login();
  const held = gate();
  app.fake.once("me", async () => {
    await held.hold();
    return Response.json({}, { status: 401 });
  });
  const testing = app.call("TEST");
  await held.reached;
  const replacement = { epoch: 2, sessionId: SESSION_2 };
  try { await app.login(replacement); } finally { held.open(); }
  assert.deepEqual(await testing, only("REAUTH_REQUIRED"));
  assert.equal(app.fake.count("refresh"), 0);
  assert.deepEqual(await app.call("TEST", replacement), VERIFIED);
});

test("rejection of the rotated token asks for login instead of retrying a revoked grant", async (t) => {
  const app = await boot(t);
  await app.login();
  app.clock.t += 13 * 60 * MINUTE;
  app.fake.once("me", () => Response.json({}, { status: 401 }));
  assert.deepEqual(await app.call("TEST"), only("REAUTH_REQUIRED"));
  assert.equal(app.fake.count("refresh"), 1);
});
