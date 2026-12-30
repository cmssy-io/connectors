import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { after, describe, test } from "node:test";
import { inspect } from "node:util";
import { createVault } from "../index.mjs";
import { scopeKey } from "../src/contract.mjs";

// Synthetic values only: keys are random per run, tokens are labels no marketplace ever issued.
const KEYS = { v1: randomBytes(32).toString("base64url"), v2: randomBytes(32).toString("base64url") };
const SCOPE = { workspaceId: "ws_1", integrationId: "int_1", environment: "SANDBOX", accountId: "acct_1", marketplace: "allegro", sellerId: "seller_1", clientId: "client_1" };
const T0 = 1_800_000_000_000;
const HOUR = 3_600_000;
const tokens = (n, expiresAt = T0 + HOUR) => ({ accessToken: `synthetic-access-${n}`, refreshToken: `synthetic-refresh-${n}`, expiresAt });
const SECRETS = [/synthetic-(access|refresh)-/, ...Object.values(KEYS).map((key) => new RegExp(key))];

const ok = async () => {};
const wrongSeller = async (accessToken) => {
  throw new Error(`seller mismatch for ${accessToken}`);
};
const never = async () => assert.fail("refresh was dispatched although this caller does not own it");
const coded = (code, text) => Object.assign(new Error(text), { code });

function gate() {
  let entered, open;
  const reached = new Promise((resolve) => (entered = resolve));
  const released = new Promise((resolve) => (open = resolve));
  // Fail instead of waiting forever when a regression skips the callback.
  const waitFor = async (operation) => Promise.race([
    reached,
    operation.then(() => assert.fail("operation completed without reaching the expected gate")),
  ]);
  return { waitFor, open, hold: () => (entered(), released) };
}

// An error is what reaches logs: its message, stack, fields and cause must all be free of secrets.
function discreet(error, why) {
  const seen = [inspect(error, { depth: 8, showHidden: true }), String(error.stack), JSON.stringify(error), JSON.stringify(Object.entries(error))].join("\n");
  for (const secret of SECRETS) assert.doesNotMatch(seen, secret, why);
}
const rejects = (promise, code, why) =>
  assert.rejects(promise, (error) => {
    assert.equal(error.name, "CredentialError", why);
    assert.equal(error.code, code, why);
    discreet(error, `${code} leaked a secret into the error. ${why}`);
    return true;
  }, why);

// Adapter contract: create() returns a new, empty, isolated database; open() returns another handle to it.
export function credentialStoreConformance({ name, create }) {
  describe(`credential vault conformance: ${name}`, () => {
    const handles = [];
    let clock;
    after(async () => {
      for (const store of handles) await store.close();
    });

    // One worker = one store handle + one vault, like a separate process sharing the database.
    async function worker(db, { keys = KEYS, activeKeyId = "v1", scope = SCOPE } = {}) {
      const store = await db.open();
      handles.push(store);
      const vault = createVault({ store, keys, activeKeyId, now: () => clock });
      return Object.assign(vault.scope(scope), { store, vault });
    }
    async function connected(db, options) {
      clock = T0;
      const grant = await worker(db, options);
      await grant.authorize(tokens(1), ok);
      return grant;
    }

    test("a login started before disconnect cannot submit its grant afterwards", async () => {
      clock = T0;
      const db = await create();
      const grant = await worker(db);
      const other = await worker(db);
      const { revision } = await grant.status();
      await other.disconnect();
      await rejects(grant.authorize(tokens(1), ok, revision), "SUPERSEDED", "A callback from before disconnect cannot reconnect the seller.");
      assert.equal((await grant.status()).state, "DISCONNECTED");
    });

    test("a store failure after refresh leaves the grant unresolved", async () => {
      const db = await create();
      const grant = await connected(db);
      const put = grant.store.put.bind(grant.store);
      grant.store.put = async (key, expected, row) => {
        if (row.state === "UNVERIFIED") throw coded("STORE_BUSY", tokens(2).refreshToken);
        return put(key, expected, row);
      };
      await rejects(grant.accessToken({ force: true, refresh: async () => tokens(2), verify: ok }),
        "REFRESH_UNRESOLVED", "Never treat a failed settlement as a safe retry.");
      const other = await worker(db);
      assert.equal((await other.status()).state, "REFRESHING");
      await rejects(other.accessToken({ refresh: never, verify: ok }), "REFRESH_UNRESOLVED",
        "Another worker must not spend the old grant again.");
    });

    test("never serve a rotated grant that expired during seller verification", async () => {
      const grant = await connected(await create());
      let calls = 0;
      await rejects(grant.accessToken({
        force: true,
        refresh: async () => (calls++, tokens(2, clock + 1000)),
        verify: async () => { clock += 1000; },
      }), "EXPIRED", "A token confirmed at its expiry instant is already unusable.");
      assert.equal(calls, 1, "Do not repeat a successful rotation in a loop.");
    });

    test("a forced refresh cannot join a plain read and reuse the rejected token", async () => {
      const grant = await connected(await create());
      let calls = 0;
      const refresh = async () => (calls++, tokens(2));
      const results = await Promise.all([
        grant.accessToken({ verify: ok }),
        grant.accessToken({ verify: ok, force: true, refresh }),
        grant.accessToken({ verify: ok, force: true, refresh }),
      ]);
      assert.deepEqual(results, ["synthetic-access-1", "synthetic-access-2", "synthetic-access-2"]);
      assert.equal(calls, 1);
    });

    test("a caller with refresh can rotate even when another caller omits it", async () => {
      const grant = await connected(await create());
      clock += HOUR;
      const [read, renew] = await Promise.allSettled([
        grant.accessToken({ verify: ok }),
        grant.accessToken({ verify: ok, refresh: async () => tokens(2, clock + HOUR) }),
      ]);
      assert.equal(read.reason.code, "EXPIRED");
      assert.deepEqual(renew, { status: "fulfilled", value: "synthetic-access-2" });
    });

    test("an unverified grant needs login if verification never succeeds before expiry", async () => {
      const grant = await connected(await create());
      await rejects(grant.accessToken({ force: true, verify: wrongSeller, refresh: async () => tokens(2) }), "VERIFY_FAILED");
      clock += HOUR;
      await rejects(grant.accessToken({ verify: never, refresh: never }), "REAUTH_REQUIRED");
      assert.equal((await grant.status()).state, "REAUTH");
    });

    test("verification must not accept false or unbounded encoded token pairs", async () => {
      const grant = await connected(await create());
      await rejects(grant.authorize(tokens(2), async () => false), "VERIFY_FAILED");
      await rejects(grant.authorize({ ...tokens(3), accessToken: "🎁".repeat(4096), refreshToken: "🎁".repeat(4096) }, ok), "INVALID");
      assert.equal((await grant.status()).revision, 1);
    });

    test("login verifies the seller before anything is stored", async () => {
      clock = T0;
      const grant = await worker(await create());
      await rejects(grant.accessToken({ verify: ok }), "NOT_CONNECTED", "A scope nobody authorized must not yield a token.");
      await rejects(grant.authorize(tokens(1), wrongSeller), "VERIFY_FAILED", "Tokens of another seller must be refused at login.");
      assert.deepEqual(await grant.vault.keyUsage(), {}, "A refused login must leave nothing in storage, not even ciphertext.");
      await rejects(grant.accessToken({ verify: ok }), "NOT_CONNECTED", "A refused login must not connect the scope.");

      const seen = [];
      await grant.authorize(tokens(1), async (accessToken) => void seen.push(accessToken));
      assert.deepEqual(seen, ["synthetic-access-1"], "verify must receive the access token being stored.");
      assert.equal(await grant.accessToken({ refresh: never, verify: ok }), "synthetic-access-1", "A fresh verified token is served without a refresh.");
      assert.deepEqual(await grant.status(), { state: "ACTIVE", revision: 1, keyId: "v1", expiresAt: T0 + HOUR, updatedAt: T0 }, "status must describe the grant without any secret.");
    });

    test("a grant survives a restart and belongs to exactly one scope", async () => {
      const db = await create();
      await connected(db);
      const restarted = await worker(db);
      assert.equal(await restarted.accessToken({ refresh: never, verify: ok }), "synthetic-access-1", "A new process must read the grant stored by the previous one.");
      for (const [field, value] of [["sellerId", "seller_2"], ["clientId", "client_2"], ["environment", "PRODUCTION"], ["marketplace", "olx"], ["accountId", "acct_2"], ["integrationId", "int_2"], ["workspaceId", "ws_2"]])
        await rejects((await worker(db, { scope: { ...SCOPE, [field]: value } })).accessToken({ verify: ok }), "NOT_CONNECTED", `A grant must not be visible under another ${field}.`);
    });

    test("malformed input is refused by field name, never echoing the value", async () => {
      clock = T0;
      const db = await create();
      const grant = await worker(db);
      const bad = [
        { ...tokens(1), accessToken: "" },
        { ...tokens(1), refreshToken: undefined },
        { ...tokens(1), expiresAt: "synthetic-access-9" },
        { ...tokens(1), expiresAt: 1.5 },
        { ...tokens(1), idToken: "synthetic-access-9" },
        "synthetic-access-9",
      ];
      for (const input of bad) await rejects(grant.authorize(input, ok), "INVALID", "A malformed token set must be refused before verify or storage.");
      await rejects(grant.authorize(tokens(1)), "INVALID", "Login without verify would store tokens of an unknown seller.");
      await connected(db);
      await rejects(grant.accessToken({}), "INVALID", "accessToken without verify could hand out an unverified rotation.");
      const store = grant.store;
      for (const scope of [{ ...SCOPE, environment: "STAGING" }, { ...SCOPE, sellerId: "" }, { ...SCOPE, stream: "orders" }, { workspaceId: "ws_1" }, null])
        assert.throws(() => createVault({ store, keys: KEYS, activeKeyId: "v1" }).scope(scope), { name: "CredentialError", code: "INVALID" }, "A partial or foreign scope must never select a grant.");
      for (const options of [{ keys: KEYS, activeKeyId: "v3" }, { keys: { v1: "short" }, activeKeyId: "v1" }, { keys: { v1: Buffer.alloc(16) }, activeKeyId: "v1" }, { keys: [], activeKeyId: "0" }])
        assert.throws(() => createVault({ store, ...options }), (error) => {
          assert.equal(error.code, "INVALID", "A vault must not start with a missing or malformed encryption key.");
          discreet(error, "Key validation must not echo key material.");
          return true;
        });
    });

    test("an expired token is refreshed once, verified, and only then served", async () => {
      const grant = await connected(await create());
      clock = T0 + HOUR - 30_000;
      await rejects(grant.accessToken({ verify: ok }), "EXPIRED", "A token inside the expiry margin must not be served when the caller cannot refresh.");
      const sent = [];
      const verified = [];
      const refresh = async (refreshToken) => (sent.push(refreshToken), tokens(2, T0 + 2 * HOUR));
      const verify = async (accessToken) => void verified.push(accessToken);
      assert.equal(await grant.accessToken({ refresh, verify }), "synthetic-access-2", "The refreshed token must be served.");
      assert.deepEqual(sent, ["synthetic-refresh-1"], "Exactly the stored refresh token must be dispatched, once.");
      assert.deepEqual(verified, ["synthetic-access-2"], "The refreshed token must be verified against the seller before use.");
      assert.equal(await grant.accessToken({ refresh: never, verify: ok }), "synthetic-access-2", "The rotation must be stored, not refreshed again.");
      assert.equal(await grant.accessToken({ refresh: async (refreshToken) => (sent.push(refreshToken), tokens(3, T0 + 3 * HOUR)), verify: ok, force: true }), "synthetic-access-3", "force must refresh a token the marketplace rejected early.");
      assert.deepEqual(sent, ["synthetic-refresh-1", "synthetic-refresh-2"], "A forced refresh must spend the rotated refresh token, never the old one.");

      clock = T0 + 3 * HOUR;
      assert.equal(await grant.accessToken({ refresh: async (refreshToken) => (sent.push(refreshToken), tokens(4, clock + 1000)), verify: ok }), "synthetic-access-4", "A rotation that is already short-lived must be served.");
      assert.equal(sent.length, 3, "A short-lived rotation must not be refreshed again in the same call.");
    });

    test("one worker owns a refresh; the claim is durable before dispatch", async () => {
      const db = await create();
      const owner = await connected(db);
      const other = await worker(db);
      clock = T0 + HOUR;
      const held = gate();
      let dispatched = 0;
      const first = owner.accessToken({
        verify: ok,
        refresh: async () => {
          dispatched++;
          assert.equal((await other.status()).state, "REFRESHING", "The claim must be stored before the refresh token leaves the process.");
          await held.hold();
          return tokens(2, T0 + 2 * HOUR);
        },
      });
      await held.waitFor(first);
      await rejects(other.accessToken({ refresh: never, verify: ok }), "REFRESH_UNRESOLVED", "A second worker must not dispatch or serve while another owns the refresh.");
      const joined = owner.accessToken({ refresh: never, verify: ok });
      held.open();
      assert.equal(await first, "synthetic-access-2", "The owner must complete its own refresh.");
      assert.equal(await joined, "synthetic-access-2", "A caller in the owning process shares the refresh in flight.");
      assert.equal(await other.accessToken({ refresh: never, verify: ok }), "synthetic-access-2", "Once recorded, the rotation is visible to every worker.");
      assert.equal(dispatched, 1, "The refresh token must be spent exactly once.");
    });

    test("workers racing for an expired token dispatch a single refresh", async () => {
      const db = await create();
      await connected(db);
      const workers = await Promise.all(Array.from({ length: 6 }, () => worker(db)));
      clock = T0 + HOUR;
      let dispatched = 0;
      const refresh = async () => (dispatched++, await new Promise((resolve) => setTimeout(resolve, 20)), tokens(2, T0 + 2 * HOUR));
      const results = await Promise.allSettled(workers.map((grant) => grant.accessToken({ refresh, verify: ok })));
      assert.equal(dispatched, 1, "Racing workers must not each spend the refresh token.");
      for (const result of results)
        if (result.status === "fulfilled") assert.equal(result.value, "synthetic-access-2", "A worker may only ever serve the recorded rotation.");
        else assert.equal(result.reason.code, "REFRESH_UNRESOLVED", "A worker that lost the claim must be told to wait, not fail differently.");
      assert.equal(results.filter((result) => result.status === "fulfilled").length >= 1, true, "The claim owner must succeed.");
    });

    test("a refresh with an unknown outcome blocks the grant until a new login", async () => {
      const db = await create();
      const grant = await connected(db);
      clock = T0 + HOUR;
      const lost = async (refreshToken) => {
        throw new Error(`socket hang up while posting ${refreshToken}`);
      };
      await rejects(grant.accessToken({ refresh: lost, verify: ok }), "REFRESH_UNRESOLVED", "A lost response may have spent the refresh token; the outcome is unknown.");
      await rejects(grant.accessToken({ refresh: never, verify: ok }), "REFRESH_UNRESOLVED", "An unresolved refresh must never be dispatched a second time.");
      await rejects((await worker(db)).accessToken({ refresh: never, verify: ok }), "REFRESH_UNRESOLVED", "The block must survive a restart; a crash mid-refresh looks the same.");
      assert.deepEqual(await grant.status(), { state: "REFRESHING", revision: 2, keyId: "v1", expiresAt: null, updatedAt: T0 + HOUR }, "The spent refresh token must not stay in storage while the outcome is unknown.");

      await rejects(grant.accessToken({ refresh: async () => ({ access_token: "synthetic-access-9" }), verify: ok, force: true }), "REFRESH_UNRESOLVED", "The block must hold for a forced call too.");
      clock += 1000;
      await grant.authorize(tokens(5, clock + HOUR), ok);
      assert.equal(await grant.accessToken({ refresh: never, verify: ok }), "synthetic-access-5", "Only a new verified login may clear an unresolved refresh.");
    });

    test("a malformed refresh response is an unknown outcome, not a retry", async () => {
      const grant = await connected(await create());
      clock = T0 + HOUR;
      await rejects(grant.accessToken({ refresh: async () => ({ access_token: "synthetic-access-9" }), verify: ok }), "REFRESH_UNRESOLVED", "The request was sent; an unusable answer does not prove the old token is still valid.");
      await rejects(grant.accessToken({ refresh: never, verify: ok }), "REFRESH_UNRESOLVED", "The grant must stay blocked.");
    });

    test("a refresh that was provably not sent releases the claim", async () => {
      const grant = await connected(await create());
      clock = T0 + HOUR;
      await rejects(grant.accessToken({ refresh: async (refreshToken) => Promise.reject(coded("NOT_SENT", `rate limited ${refreshToken}`)), verify: ok }), "REFRESH_NOT_SENT", "A refusal before dispatch must be reported as retryable.");
      assert.equal((await grant.status()).state, "ACTIVE", "The unspent tokens must be restored.");
      const sent = [];
      assert.equal(await grant.accessToken({ refresh: async (refreshToken) => (sent.push(refreshToken), tokens(2, T0 + 2 * HOUR)), verify: ok }), "synthetic-access-2", "A later attempt must be able to refresh.");
      assert.deepEqual(sent, ["synthetic-refresh-1"], "The retry must use the same, unspent refresh token.");
    });

    test("a revoked grant is wiped and needs a new login", async () => {
      const grant = await connected(await create());
      clock = T0 + HOUR;
      await rejects(grant.accessToken({ refresh: async (refreshToken) => Promise.reject(coded("REVOKED", `invalid_grant ${refreshToken}`)), verify: ok }), "REAUTH_REQUIRED", "A refresh token the marketplace revoked can never work again.");
      await rejects(grant.accessToken({ refresh: never, verify: ok }), "REAUTH_REQUIRED", "A revoked grant must not dispatch again.");
      assert.deepEqual(await grant.status(), { state: "REAUTH", revision: 3, keyId: "v1", expiresAt: null, updatedAt: T0 + HOUR }, "Revoked tokens must be removed from storage.");
    });

    test("a rotation is stored before verification and never served unverified", async () => {
      const db = await create();
      const grant = await connected(db);
      clock = T0 + HOUR;
      let dispatched = 0;
      const refresh = async () => (dispatched++, tokens(2, T0 + 2 * HOUR));
      await rejects(grant.accessToken({ refresh, verify: wrongSeller }), "VERIFY_FAILED", "A refreshed token that fails the seller check must not be returned.");
      assert.equal((await grant.status()).state, "UNVERIFIED", "The rotation must be kept, or a verify outage would lose the only valid refresh token.");
      const restarted = await worker(db);
      await rejects(restarted.accessToken({ refresh: never, verify: wrongSeller }), "VERIFY_FAILED", "An unverified rotation must be checked again before every use, without another refresh.");
      const verified = [];
      assert.equal(await restarted.accessToken({ refresh: never, verify: async (accessToken) => void verified.push(accessToken) }), "synthetic-access-2", "Once the seller check passes the stored rotation is served.");
      assert.deepEqual(verified, ["synthetic-access-2"], "The check must run against the rotated token.");
      assert.equal(dispatched, 1, "Verification retries must not spend another refresh token.");
    });

    test("a refresh result arriving after disconnect is refused", async () => {
      const db = await create();
      const owner = await connected(db);
      const other = await worker(db);
      clock = T0 + HOUR;
      const held = gate();
      const late = owner.accessToken({ refresh: async () => (await held.hold(), tokens(2, T0 + 2 * HOUR)), verify: never });
      await held.waitFor(late);
      await other.disconnect();
      held.open();
      await rejects(late, "SUPERSEDED", "Tokens obtained for a grant the user disconnected must be dropped, not stored or returned.");
      assert.deepEqual(await other.status(), { state: "DISCONNECTED", revision: 3, keyId: "v1", expiresAt: null, updatedAt: T0 + HOUR }, "The late result must not change the disconnected grant.");
      await rejects(owner.accessToken({ refresh: never, verify: ok }), "NOT_CONNECTED", "A disconnected grant serves nothing.");
    });

    test("a refresh result arriving after a new login is refused", async () => {
      const db = await create();
      const owner = await connected(db);
      const other = await worker(db);
      clock = T0 + HOUR;
      for (const outcome of [async () => tokens(2, T0 + 3 * HOUR), async () => Promise.reject(coded("NOT_SENT", "rate limited")), async () => Promise.reject(coded("REVOKED", "invalid_grant"))]) {
        await other.authorize(tokens(1, clock), ok);
        const held = gate();
        const late = owner.accessToken({ refresh: async () => (await held.hold(), outcome()), verify: never });
        await held.waitFor(late);
        await other.authorize(tokens(7, T0 + 2 * HOUR), ok);
        held.open();
        await rejects(late, "SUPERSEDED", "A refresh claimed before the relogin must not overwrite, restore or revoke the new grant.");
        assert.equal(await owner.accessToken({ refresh: never, verify: ok }), "synthetic-access-7", "The relogin tokens must stay in place.");
      }
    });

    test("a refresh result is refused once a newer refresh owns the grant", async () => {
      const db = await create();
      const owner = await connected(db);
      const other = await worker(db);
      clock = T0 + HOUR;
      const stale = gate();
      const late = owner.accessToken({ refresh: async () => (await stale.hold(), tokens(2, T0 + 3 * HOUR)), verify: never });
      await stale.waitFor(late);
      await other.authorize(tokens(7, clock), ok);
      const newer = gate();
      const winner = other.accessToken({ refresh: async () => (await newer.hold(), tokens(8, T0 + 3 * HOUR)), verify: ok });
      await newer.waitFor(winner);
      stale.open();
      await rejects(late, "SUPERSEDED", "A claim is one refresh: a result for an earlier claim must not be recorded under a later one.");
      newer.open();
      assert.equal(await winner, "synthetic-access-8", "The current owner must still complete its refresh.");
    });

    test("a login that races a disconnect stores nothing", async () => {
      clock = T0;
      const db = await create();
      const grant = await worker(db);
      const other = await worker(db);
      for (const prepare of [async () => {}, async () => other.authorize(tokens(1), ok)]) {
        await prepare();
        const held = gate();
        const login = grant.authorize(tokens(4), () => held.hold());
        await held.waitFor(login);
        await other.disconnect();
        held.open();
        await rejects(login, "SUPERSEDED", "A login still verifying when the user disconnected must not reconnect the scope.");
        await rejects(grant.accessToken({ refresh: never, verify: ok }), "NOT_CONNECTED", "The disconnect must win.");
      }
      await grant.authorize(tokens(6), ok);
      assert.equal(await other.accessToken({ refresh: never, verify: ok }), "synthetic-access-6", "A login started after the disconnect connects normally.");
    });

    test("concurrent logins and disconnects leave one consistent grant", async () => {
      clock = T0;
      const db = await create();
      const workers = await Promise.all(Array.from({ length: 4 }, () => worker(db)));
      const logins = await Promise.allSettled(workers.map((grant, index) => grant.authorize(tokens(index + 1), ok)));
      const won = logins.flatMap((result, index) => (result.status === "fulfilled" ? [index + 1] : []));
      assert.equal(won.length, 1, "Exactly one of the racing logins may be stored.");
      for (const result of logins) if (result.status === "rejected") assert.equal(result.reason.code, "SUPERSEDED", "A losing login must be refused, not half-applied.");
      assert.equal(await workers[0].accessToken({ refresh: never, verify: ok }), `synthetic-access-${won[0]}`, "The stored tokens must be the winner's.");

      await Promise.all(workers.map((grant) => grant.disconnect()));
      const { state, revision } = await workers[0].status();
      assert.deepEqual({ state, revision }, { state: "DISCONNECTED", revision: 5 }, "Every disconnect must be recorded so each cancels the logins in flight before it.");
    });

    test("re-encryption moves a grant to the active key without disturbing it", async () => {
      const db = await create();
      const old = await connected(db);
      const both = await worker(db, { activeKeyId: "v2" });
      assert.equal(await both.accessToken({ refresh: never, verify: ok }), "synthetic-access-1", "A vault holding the previous key must still read grants sealed with it.");
      assert.deepEqual(await both.vault.keyUsage(), { v1: 1 }, "Reading must not re-encrypt.");
      assert.deepEqual(await both.rotateKey(), { rotated: true, keyId: "v2" }, "rotateKey must re-encrypt under the active key.");
      assert.deepEqual(await both.rotateKey(), { rotated: false, keyId: "v2" }, "A grant already on the active key is left alone.");
      assert.deepEqual(await both.vault.keyUsage(), { v2: 1 }, "keyUsage must show when the old key is no longer needed.");
      const retired = await worker(db, { keys: { v2: KEYS.v2 }, activeKeyId: "v2" });
      assert.equal(await retired.accessToken({ refresh: never, verify: ok }), "synthetic-access-1", "After rotation the old key can be removed.");
      await rejects((await worker(db, { keys: { v1: KEYS.v1 } })).accessToken({ verify: ok }), "KEY_MISSING", "A vault without the grant's key must say which key id is missing, not guess.");
      assert.deepEqual(await (await worker(db, { scope: { ...SCOPE, sellerId: "seller_2" }, activeKeyId: "v2" })).rotateKey(), { rotated: false, keyId: null }, "Rotating a scope with no grant must not create one.");

      await old.rotateKey();
      clock = T0 + HOUR;
      const held = gate();
      const refreshing = old.accessToken({ refresh: async () => (await held.hold(), tokens(2, T0 + 2 * HOUR)), verify: ok });
      await held.waitFor(refreshing);
      assert.deepEqual(await both.rotateKey(), { rotated: true, keyId: "v2" }, "A grant with a refresh in flight must be re-encryptable too.");
      held.open();
      assert.equal(await refreshing, "synthetic-access-2", "Re-encryption must not cost the refresh owner its claim.");
      assert.deepEqual(await both.vault.keyUsage(), { v2: 1 }, "The previous writer must not undo the rotation on settlement.");
      assert.equal(await retired.accessToken({ verify: ok }), "synthetic-access-2");
    });

    test("stored grants are authenticated: moved, replayed or edited rows are refused", async () => {
      const db = await create();
      const grant = await connected(db);
      const store = grant.store;
      const k = scopeKey(SCOPE);
      const active = await store.get(k);
      assert.deepEqual(Object.keys(active).sort(), ["claim", "keyId", "revision", "sealed", "state", "updatedAt"], "The store must hold only ciphertext and non-secret bookkeeping.");
      assert.equal(await store.put(k, 0, { ...active }), false, "Storage must refuse to insert over an existing grant.");
      assert.equal(await store.put(k, 5, { ...active, revision: 6 }), false, "Storage must refuse a write that expects another revision.");

      const elsewhere = { ...SCOPE, sellerId: "seller_2" };
      assert.equal(await store.put(scopeKey(elsewhere), 0, { ...active }), true, "The fixture needs a copied row to prove decryption refuses it.");
      await rejects((await worker(db, { scope: elsewhere })).accessToken({ verify: ok }), "SEAL_INVALID", "Ciphertext copied to another seller's scope must not decrypt there.");

      await grant.disconnect();
      assert.equal(await store.put(k, 2, { ...active, revision: 3 }), true, "The fixture needs a replayed row to prove decryption refuses it.");
      await rejects(grant.accessToken({ verify: ok }), "SEAL_INVALID", "Old ciphertext written back over a disconnected grant must not revive it.");

      await grant.authorize(tokens(8), ok);
      clock = T0 + HOUR;
      await rejects(grant.accessToken({ refresh: async () => tokens(2, T0 + 2 * HOUR), verify: wrongSeller }), "VERIFY_FAILED", "The fixture needs an unverified rotation.");
      const unverified = await store.get(k);
      assert.equal(await store.put(k, unverified.revision, { ...unverified, state: "ACTIVE" }), true, "The fixture needs an edited row to prove decryption refuses it.");
      await rejects(grant.accessToken({ verify: ok }), "SEAL_INVALID", "A state edited in the database must not skip the seller check.");
      await rejects(grant.status(), "SEAL_INVALID", "status must not report an unauthenticated row as healthy.");

      await grant.disconnect();
      assert.equal((await grant.status()).state, "DISCONNECTED", "Disconnect must work on a damaged grant; it needs no old secret.");
      await grant.authorize(tokens(9, clock + HOUR), ok);
      assert.equal(await grant.accessToken({ refresh: never, verify: ok }), "synthetic-access-9", "A new login must recover a damaged grant.");
    });
  });
}
