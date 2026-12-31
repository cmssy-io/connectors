import { createHash } from "node:crypto";
import { DENIED, DISCONNECTED, EXPIRED, REAUTH_REQUIRED, UNAVAILABLE, WRONG_SELLER, pending, verified } from "./contract.mjs";

const WINDOW_MS = 600_000;
const MAX_INTERVAL = 120;
const FULL = Symbol("full");
const MISSING = Symbol("missing");
// Vault and provider codes that only a new BEGIN can clear.
const NEEDS_LOGIN = ["REAUTH_REQUIRED", "REFRESH_UNRESOLVED", "UNAUTHORIZED"];

export function createService({ provider, vault, ledger, clientId, now, maxPending }) {
  // Device codes and unverified tokens live here only. A restart loses them and the session can never complete.
  const sessions = new Map();
  const transitions = new Map();
  const probes = new Map();

  const keyOf = (input) => input.workspaceId + "/" + input.integrationId;
  const digest = (input) => createHash("sha256").update(JSON.stringify([input.fingerprint, input.sessionId, input.connectorId, input.version])).digest("hex");
  const grantOf = (input, { accountId, sellerId, clientId: client } = { ...input, clientId }) =>
    vault.scope({ workspaceId: input.workspaceId, integrationId: input.integrationId, environment: "SANDBOX", accountId, marketplace: "allegro", sellerId, clientId: client });
  const same = (row, input) => row.accountId === input.accountId && row.sellerId === input.sellerId && (row.action === "DISCONNECT" || row.clientId === clientId) && row.session === digest(input);
  // CHECK and TEST only speak for the session of the last BEGIN, at its epoch.
  const current = (input, withExpiry) => {
    const row = ledger.get(keyOf(input));
    return row?.action === "BEGIN" && row.epoch === input.epoch && same(row, input) && (!withExpiry || row.expiresAt === input.expiresAt);
  };

  function hasRoom(key) {
    for (const [k, session] of sessions) if (session.result || now() >= session.deadline) sessions.delete(k);
    return sessions.size - (sessions.has(key) ? 1 : 0) < maxPending;
  }

  // One BEGIN or DISCONNECT at a time per installation, so a stale one finds the newer epoch and changes nothing.
  function serial(key, work) {
    const run = (transitions.get(key) ?? Promise.resolve()).then(work);
    const settled = run.catch(() => {});
    transitions.set(key, settled);
    settled.then(() => transitions.get(key) === settled && transitions.delete(key));
    return run;
  }

  // Grants are wiped before the epoch moves: a crash in between leaves the old epoch without a grant, never a new epoch with an old one.
  // The wipe also bumps the vault revision, so a CHECK still in flight for the old session can no longer store its tokens.
  async function supersede(input, action) {
    const key = keyOf(input);
    const row = ledger.get(key);
    if (row && input.epoch <= row.epoch) return action === "DISCONNECT" && row.action === action && row.epoch === input.epoch && same(row, input) ? {} : null;
    if (action === "BEGIN" && !hasRoom(key)) return FULL;
    if (row) await grantOf(input, row).disconnect();
    const grant = grantOf(input);
    await grant.disconnect();
    const { revision } = await grant.status();
    if (action === "BEGIN" && !hasRoom(key)) return FULL;
    const next = { epoch: input.epoch, action, accountId: input.accountId, sellerId: input.sellerId, clientId, session: digest(input), expiresAt: input.expiresAt };
    if (!ledger.advance(key, row?.epoch ?? 0, next)) throw new Error("the ledger moved under a single-process service");
    sessions.delete(key);
    if (action !== "BEGIN") return {};
    const session = { grant, revision, deadline: Math.min(input.expiresAt, now() + WINDOW_MS), result: null, flight: null, tokens: null, deviceCode: null };
    sessions.set(key, session);
    return session;
  }

  const view = (session) => pending(session.verificationUrl, session.interval);
  function settle(session, result) {
    session.result = result;
    session.tokens = session.deviceCode = null;
    return result;
  }

  // GET /me decides. The vault hides why verify failed, so the answer is kept here.
  function identity(sellerId, session) {
    let seen;
    let rejected = false;
    return {
      verify: async (accessToken) => {
        try {
          seen = await provider.me(accessToken);
        } catch (error) {
          rejected = error?.code === "UNAUTHORIZED";
          throw error;
        }
        if (session && now() >= session.deadline) throw new Error("expired login");
        if (seen !== sellerId) throw new Error("seller mismatch");
      },
      rejected: () => rejected,
      wrong: () => seen !== undefined && seen !== sellerId,
    };
  }

  async function begin(input) {
    if (input.expiresAt <= now()) return EXPIRED;
    const key = keyOf(input);
    const session = await serial(key, () => supersede(input, "BEGIN"));
    if (!session) return REAUTH_REQUIRED;
    if (session === FULL) return UNAVAILABLE;
    let device;
    try {
      device = await provider.device();
    } catch {
      if (sessions.get(key) === session) sessions.delete(key);
      return UNAVAILABLE;
    }
    if (sessions.get(key) !== session) return REAUTH_REQUIRED;
    if (now() >= session.deadline) return settle(session, EXPIRED);
    session.deviceCode = device.deviceCode;
    session.verificationUrl = device.verificationUrl;
    session.interval = device.interval;
    session.deadline = Math.min(session.deadline, now() + device.expiresIn * 1000);
    session.nextPollAt = now() + device.interval * 1000;
    return view(session);
  }

  async function redeem(input, key, session) {
    if (!session.tokens) {
      session.nextPollAt = now() + session.interval * 1000;
      let answer;
      try {
        answer = await provider.token(session.deviceCode);
      } catch {
        return UNAVAILABLE;
      }
      if (sessions.get(key) !== session) return REAUTH_REQUIRED;
      if (now() >= session.deadline) return settle(session, EXPIRED);
      if (answer.pending) {
        if (answer.slowDown) session.interval = Math.min(MAX_INTERVAL, session.interval + 5);
        session.nextPollAt = now() + session.interval * 1000;
        return view(session);
      }
      if (answer.denied) return settle(session, DENIED);
      if (answer.expired) return settle(session, EXPIRED);
      if (answer.unsafe) return settle(session, UNAVAILABLE);
      // The device code is spent. From here CHECK only finishes this one grant.
      session.tokens = answer.tokens;
      session.deviceCode = null;
    }
    const seller = identity(input.sellerId, session);
    try {
      await session.grant.authorize(session.tokens, seller.verify, session.revision);
    } catch (error) {
      if (error?.code === "SUPERSEDED") return settle(session, REAUTH_REQUIRED);
      if (now() >= session.deadline) return settle(session, EXPIRED);
      if (seller.rejected()) return settle(session, REAUTH_REQUIRED);
      if (seller.wrong()) return settle(session, WRONG_SELLER);
      return UNAVAILABLE;
    }
    // A write can finish after the deadline. Never wipe a newer installation.
    if (now() >= session.deadline) {
      await serial(key, async () => {
        if (current(input, true)) await session.grant.disconnect();
      });
      return settle(session, EXPIRED);
    }
    if (sessions.get(key) !== session) return settle(session, REAUTH_REQUIRED);
    // From here the vault is the record: a later CHECK reads the stored grant instead of repeating a memory.
    sessions.delete(key);
    return verified(input.sellerId);
  }

  async function check(input) {
    if (!current(input, true)) return REAUTH_REQUIRED;
    const key = keyOf(input);
    const session = sessions.get(key);
    if (!session) {
      if (now() >= input.expiresAt) return EXPIRED;
      const result = await probe(input, EXPIRED);
      return now() >= input.expiresAt ? EXPIRED : result;
    }
    if (session.result) return session.result;
    if (session.flight) return session.flight;
    if (now() >= session.deadline) return settle(session, EXPIRED);
    if (!session.verificationUrl) return UNAVAILABLE;
    if (!session.tokens && now() < session.nextPollAt) return view(session);
    session.flight = redeem(input, key, session).finally(() => (session.flight = null));
    return session.flight;
  }

  async function inspect(input) {
    const grant = grantOf(input);
    const seller = identity(input.sellerId);
    // A late 401 must never spend a replacement installation's refresh token.
    const token = (force) => serial(keyOf(input), () => {
      if (!current(input, false)) throw new Error("superseded probe");
      return grant.accessToken({ force, verify: seller.verify, refresh: provider.refresh });
    });
    try {
      let sellerId;
      try {
        sellerId = await provider.me(await token(false));
      } catch (error) {
        if (error?.code !== "UNAUTHORIZED") throw error;
        sellerId = await provider.me(await token(true));
      }
      return sellerId === input.sellerId ? verified(sellerId) : WRONG_SELLER;
    } catch (error) {
      if (seller.rejected()) return REAUTH_REQUIRED;
      if (seller.wrong()) return WRONG_SELLER;
      if (error?.code === "NOT_CONNECTED") return MISSING;
      return NEEDS_LOGIN.includes(error?.code) ? REAUTH_REQUIRED : UNAVAILABLE;
    }
  }

  // Reads the stored grant: the vault refreshes when due and GET /me must name the exact seller. One at a time per session.
  async function probe(input, missing) {
    const key = keyOf(input) + "/" + input.epoch;
    let flight = probes.get(key);
    if (!flight) {
      flight = inspect(input).finally(() => probes.delete(key));
      probes.set(key, flight);
    }
    const result = await flight;
    if (result === MISSING) return missing;
    return current(input, false) ? result : REAUTH_REQUIRED;
  }

  const actions = {
    BEGIN: begin,
    CHECK: check,
    TEST: async (input) => (current(input, false) ? probe(input, REAUTH_REQUIRED) : REAUTH_REQUIRED),
    DISCONNECT: async (input) => ((await serial(keyOf(input), () => supersede(input, "DISCONNECT"))) ? DISCONNECTED : REAUTH_REQUIRED),
  };

  // Errors are dropped, not logged: they may quote provider answers.
  return async function handle(input) {
    try {
      return await actions[input.action](input);
    } catch {
      return UNAVAILABLE;
    }
  };
}
