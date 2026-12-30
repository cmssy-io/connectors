// @ts-check
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

const AUTHORIZE_URL = "https://www.olx.pl/oauth/authorize/";
const TOKEN_URL = "https://www.olx.pl/api/open/oauth/token";
const API_SCOPE = "v2 read write";
const PENDING_TTL_MS = 300_000;
const MAX_TIMEOUT_MS = 60_000;
const MAX_LIFETIME_SECONDS = 31_536_000;
const MAX_SCOPE_LENGTH = 1024;
const MAX_STATE_LENGTH = 512;
const PRINTABLE = /^[\x21-\x7e]{1,4096}$/;
const SESSION = /^[\x21-\x7e]{22,512}$/;
const BINDING = /^[0-9a-f]{64}$/;
const STATUS_FAILURES = {
  400: ["rejected", "OLX rejected the token request"],
  401: ["rejected", "OLX rejected the token request"],
  403: ["rejected", "OLX rejected the token request"],
  429: ["rate_limited", "OLX token endpoint rate limited"],
};

export class OAuthError extends Error {
  constructor(code, message, revoked = false) {
    super(message);
    this.name = "OAuthError";
    this.code = code;
    this.revoked = revoked;
  }
}

function printable(value) {
  return typeof value === "string" && PRINTABLE.test(value);
}

function httpsRedirect(value) {
  if (!printable(value) || value.includes("#") || !URL.canParse(value))
    throw new OAuthError("invalid_input", "Invalid OLX redirect URI");
  const url = new URL(value);
  if (url.protocol !== "https:" || url.username || url.password)
    throw new OAuthError("invalid_input", "Invalid OLX redirect URI");
  return value;
}

function requireSubject(sessionId, scope) {
  if (typeof sessionId !== "string" || !SESSION.test(sessionId))
    throw new OAuthError("invalid_input", "Invalid OAuth session");
  if (
    typeof scope !== "string" ||
    !scope.length ||
    scope.length > MAX_SCOPE_LENGTH
  )
    throw new OAuthError("invalid_input", "Invalid OAuth scope binding");
}

function readTokens(body, issuedAt, previousRefreshToken) {
  const refreshToken =
    body?.refresh_token === undefined
      ? previousRefreshToken
      : body.refresh_token;
  if (
    !body ||
    typeof body !== "object" ||
    "error" in body ||
    typeof body.token_type !== "string" ||
    body.token_type.toLowerCase() !== "bearer" ||
    !printable(body.access_token) ||
    !printable(refreshToken) ||
    !Number.isSafeInteger(body.expires_in) ||
    body.expires_in <= 0 ||
    body.expires_in > MAX_LIFETIME_SECONDS
  )
    throw new OAuthError("invalid_response", "Invalid OLX token response");
  return {
    accessToken: body.access_token,
    refreshToken,
    expiresAt: issuedAt + body.expires_in * 1000,
  };
}

export function createOAuth(config) {
  const {
    clientId,
    clientSecret,
    transport = fetch,
    now = Date.now,
    timeoutMs = 12_000,
  } = config ?? {};
  const redirectUri = httpsRedirect(config?.redirectUri);
  if (!printable(clientId) || !printable(clientSecret))
    throw new OAuthError("invalid_input", "Set OLX client credentials");
  if (typeof transport !== "function" || typeof now !== "function")
    throw new OAuthError("invalid_input", "Invalid OAuth dependencies");
  if (
    !Number.isSafeInteger(timeoutMs) ||
    timeoutMs <= 0 ||
    timeoutMs > MAX_TIMEOUT_MS
  )
    throw new OAuthError("invalid_input", "Invalid OAuth timeout");

  function clock() {
    const at = now();
    if (!Number.isSafeInteger(at))
      throw new OAuthError("invalid_input", "Invalid OAuth clock");
    return at;
  }

  function bind(state, sessionId, scope) {
    return createHash("sha256")
      .update(
        JSON.stringify([
          "olx-oauth-pending-v1",
          state,
          sessionId,
          scope,
          clientId,
          redirectUri,
        ]),
      )
      .digest();
  }

  async function exchange(grant, signal) {
    let response;
    try {
      response = await transport(TOKEN_URL, {
        method: "POST",
        redirect: "error",
        signal,
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify({
          grant_type: grant.grant_type,
          client_id: clientId,
          client_secret: clientSecret,
          ...(grant.grant_type === "authorization_code" && {
            scope: API_SCOPE,
          }),
          ...grant,
        }),
      });
    } catch (error) {
      // Only a failure to establish the connection proves the grant wasn't spent.
      if (
        grant.grant_type === "refresh_token" &&
        error instanceof TypeError &&
        error.cause instanceof Error &&
        "code" in error.cause &&
        ["ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED"].includes(String(error.cause.code))
      )
        throw new OAuthError("NOT_SENT", "OLX endpoint unreachable");
      throw new OAuthError("unavailable", "OLX token endpoint unavailable");
    }
    if (response?.status !== 200) {
      const [code, message] = STATUS_FAILURES[response?.status] ?? [
        "unavailable",
        "OLX token endpoint unavailable",
      ];
      let revoked = false;
      try {
        if (grant.grant_type === "refresh_token" && code === "rejected")
          revoked = (await response.json())?.error === "invalid_grant";
        else void response?.body?.cancel().catch(() => {});
      } catch {}
      throw new OAuthError(code, message, revoked);
    }
    try {
      return await response.json();
    } catch {
      throw new OAuthError("invalid_response", "Invalid OLX token response");
    }
  }

  async function requestTokens(grant) {
    const issuedAt = clock();
    const controller = new AbortController();
    let timer;
    const deadline = new Promise((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new OAuthError("unavailable", "OLX token endpoint timed out"));
      }, timeoutMs);
    });
    try {
      const body = await Promise.race([
        exchange(grant, controller.signal),
        deadline,
      ]);
      return readTokens(body, issuedAt, grant.refresh_token);
    } finally {
      clearTimeout(timer);
    }
  }

  function begin(input) {
    const { sessionId, scope } = input ?? {};
    requireSubject(sessionId, scope);
    const state = randomBytes(32).toString("base64url");
    const url = new URL(AUTHORIZE_URL);
    url.searchParams.set("response_type", "code");
    url.searchParams.set("client_id", clientId);
    url.searchParams.set("state", state);
    url.searchParams.set("scope", API_SCOPE);
    url.searchParams.set("redirect_uri", redirectUri);
    return {
      url: url.href,
      pending: {
        binding: bind(state, sessionId, scope).toString("hex"),
        expiresAt: clock() + PENDING_TTL_MS,
      },
    };
  }

  async function finish(input) {
    const { params, sessionId, scope, take } = input ?? {};
    requireSubject(sessionId, scope);
    if (!(params instanceof URLSearchParams) || typeof take !== "function")
      throw new OAuthError("invalid_input", "Invalid OAuth callback input");
    const pending = await take();
    const at = clock();
    if (
      !pending ||
      typeof pending.binding !== "string" ||
      !BINDING.test(pending.binding) ||
      !Number.isSafeInteger(pending.expiresAt) ||
      pending.expiresAt - at > PENDING_TTL_MS
    )
      throw new OAuthError("invalid_pending", "No pending OLX authorization");
    const names = [...params.keys()];
    if (new Set(names).size !== names.length)
      throw new OAuthError("invalid_callback", "Invalid OLX callback");
    const state = params.get("state") ?? "";
    if (
      !state.length ||
      state.length > MAX_STATE_LENGTH ||
      !timingSafeEqual(
        bind(state, sessionId, scope),
        Buffer.from(pending.binding, "hex"),
      )
    )
      throw new OAuthError(
        "binding_mismatch",
        "OLX callback does not match the pending authorization",
      );
    if (at >= pending.expiresAt)
      throw new OAuthError("expired", "OLX authorization expired");
    if (params.has("error"))
      throw new OAuthError("denied", "OLX authorization was not granted");
    const code = params.get("code");
    if (!printable(code))
      throw new OAuthError("invalid_callback", "Invalid OLX callback");
    return requestTokens({
      grant_type: "authorization_code",
      code,
      redirect_uri: redirectUri,
    });
  }

  async function refresh(refreshToken) {
    if (!printable(refreshToken))
      throw new OAuthError("invalid_input", "Invalid OLX refresh token");
    return requestTokens({
      grant_type: "refresh_token",
      refresh_token: refreshToken,
    });
  }

  return { begin, finish, refresh };
}
