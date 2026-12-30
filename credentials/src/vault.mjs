import { fail, keysOf, newClaim, rowOf, scopeKey, seal, timeOf, tokensOf, unseal } from "./contract.mjs";

// A token this close to expiry would die in transit; refresh instead of serving it.
const EXPIRY_MARGIN_MS = 60_000;
const ATTEMPTS = 8;

const callback = (name, value) => (typeof value === "function" ? value : fail("INVALID", `${name} must be a function`));

export function createVault({ store, keys, activeKeyId, now = Date.now }) {
  const ring = keysOf(keys);
  if (!ring.has(activeKeyId)) fail("INVALID", "activeKeyId must name one of keys");
  callback("now", now);
  const flights = new Map();

  function scope(input) {
    const k = scopeKey(input);

    // Refresh preserves the current row key so an older writer cannot undo key rotation.
    async function save(expected, state, tokens = null, claim = null, keyId = activeKeyId) {
      const row = { revision: expected + 1, state, claim, keyId, updatedAt: timeOf(now()) };
      return store.put(k, expected, { ...row, sealed: seal(ring.get(keyId), k, row, tokens) });
    }
    const revision = async () => (await store.get(k))?.revision ?? 0;

    async function load() {
      const stored = await store.get(k);
      if (!stored) return null;
      const row = rowOf(stored);
      const key = ring.get(row.keyId) ?? fail("KEY_MISSING", `the grant is sealed with key ${row.keyId}, which this vault does not hold`);
      return { ...row, tokens: unseal(key, k, row) };
    }

    // The callback's own error may quote the token it was given, so it never travels further.
    async function verified(verify, accessToken) {
      try {
        if ((await verify(accessToken)) === false) fail("VERIFY_FAILED", "seller not confirmed");
      } catch {
        fail("VERIFY_FAILED", "verify did not confirm the access token belongs to this seller");
      }
    }

    // A refresh result is only recorded while its claim still stands. Disconnect and login drop the claim.
    async function settle(claim, state, tokens) {
      try {
        return await recordOutcome(claim, state, tokens);
      } catch (error) {
        if (error?.code === "SUPERSEDED") throw error;
        fail("REFRESH_UNRESOLVED", "refresh settlement unconfirmed, check stored state before resuming");
      }
    }

    async function recordOutcome(claim, state, tokens) {
      for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
        const row = await load();
        if (row?.state !== "REFRESHING" || row.claim !== claim) fail("SUPERSEDED", "the grant changed during the refresh, its result was discarded");
        if (await save(row.revision, state, tokens, null, row.keyId)) return;
      }
      fail("CONFLICT", "the grant kept changing, the refresh result was not recorded");
    }

    async function dispatch(claim, tokens, refresh) {
      let rotated;
      try {
        rotated = tokensOf("refresh result", await refresh(tokens.refreshToken));
      } catch (error) {
        if (error?.code === "NOT_SENT") {
          await settle(claim, "ACTIVE", tokens);
          fail("REFRESH_NOT_SENT", "the refresh was not sent, the grant is unchanged");
        }
        if (error?.code === "REVOKED") {
          await settle(claim, "REAUTH");
          fail("REAUTH_REQUIRED", "the marketplace revoked the grant, authorize again");
        }
        // Sent with no usable answer: the refresh token may be spent. The claim stays and blocks.
        fail("REFRESH_UNRESOLVED", "the refresh outcome is unknown, authorize again");
      }
      await settle(claim, "UNVERIFIED", rotated);
    }

    async function current({ refresh, verify, force }) {
      let rotated = false;
      let rejected;
      for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
        const row = await load();
        if (!row || row.state === "DISCONNECTED") fail("NOT_CONNECTED", "no grant is stored for this scope");
        if (row.state === "REAUTH") fail("REAUTH_REQUIRED", "the grant was revoked, authorize again");
        if (row.state === "REFRESHING") fail("REFRESH_UNRESOLVED", "a refresh was dispatched and its result is not recorded; wait for its owner or authorize again");
        if (row.state === "UNVERIFIED") {
          if (row.tokens.expiresAt <= timeOf(now())) {
            if (await save(row.revision, "REAUTH", null, null, row.keyId)) fail("REAUTH_REQUIRED", "unverified token expired, authorize again");
            continue;
          }
          await verified(verify, row.tokens.accessToken);
          await save(row.revision, "ACTIVE", row.tokens, null, row.keyId);
          force = false;
          continue;
        }
        // Never rotate twice during one call, even if seller verification used up the new token's lifetime.
        if (rotated && row.tokens.expiresAt <= timeOf(now())) fail("EXPIRED", "the rotated token already expired");
        if (force && rejected !== undefined && rejected !== row.tokens.accessToken) force = false;
        if (rotated || (!force && row.tokens.expiresAt > timeOf(now()) + EXPIRY_MARGIN_MS)) return row.tokens.accessToken;
        if (!refresh) fail("EXPIRED", "the access token expired and no refresh was supplied");
        if (force) rejected = row.tokens.accessToken;
        const claim = newClaim();
        // Lost the claim: another worker owns the refresh; re-read instead of dispatching.
        if (await save(row.revision, "REFRESHING", null, claim, row.keyId)) {
          await dispatch(claim, row.tokens, refresh);
          rotated = true;
          force = false;
        }
      }
      fail("CONFLICT", "the grant kept changing, try again");
    }

    return {
      // Returns only after verify resolved and the tokens were stored at the revision login started from.
      async authorize(input, verify, startedAtRevision) {
        const tokens = tokensOf("tokens", input);
        callback("verify", verify);
        const expected = await revision();
        if (startedAtRevision !== undefined && startedAtRevision !== expected)
          fail("SUPERSEDED", "the grant changed before login completed");
        await verified(verify, tokens.accessToken);
        if (!(await save(expected, "ACTIVE", tokens))) fail("SUPERSEDED", "the grant changed during login, nothing was stored");
      },
      // A plain read must never swallow a forced rotation or a caller's ability to refresh.
      async accessToken({ refresh, verify, force = false } = {}) {
        callback("verify", verify);
        if (refresh !== undefined) callback("refresh", refresh);
        const pending = flights.get(k);
        if (pending && pending.verify === verify && (!force || pending.force) && (!refresh || pending.refresh))
          return pending.promise;
        const flight = { refresh, verify, force: force === true };
        const promise = current(flight);
        flights.set(k, { ...flight, promise });
        try {
          return await promise;
        } finally {
          if (flights.get(k)?.promise === promise) flights.delete(k);
        }
      },
      // Always writes, even over nothing, so a login or refresh in flight loses its revision.
      async disconnect() {
        for (let attempt = 0; attempt < ATTEMPTS; attempt++) if (await save(await revision(), "DISCONNECTED")) return;
        fail("CONFLICT", "the grant kept changing, disconnect was not recorded");
      },
      async rotateKey() {
        for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
          const row = await load();
          if (!row || row.keyId === activeKeyId) return { rotated: false, keyId: row?.keyId ?? null };
          if (await save(row.revision, row.state, row.tokens, row.claim)) return { rotated: true, keyId: activeKeyId };
        }
        fail("CONFLICT", "the grant kept changing, it was not re-encrypted");
      },
      async status() {
        const row = await load();
        if (!row) return { state: "DISCONNECTED", revision: 0, keyId: null, expiresAt: null, updatedAt: null };
        return { state: row.state, revision: row.revision, keyId: row.keyId, expiresAt: row.tokens?.expiresAt ?? null, updatedAt: row.updatedAt };
      },
    };
  }

  return { scope, keyUsage: () => store.keyUsage() };
}
