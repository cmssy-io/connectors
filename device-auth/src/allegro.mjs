// Allegro Sandbox only. There is no production host, callback or write call in this file.
export const VERIFICATION_ORIGIN = "https://allegro.pl.allegrosandbox.pl";
const OAUTH = VERIFICATION_ORIGIN + "/auth/oauth/";
const API = "https://api.allegro.pl.allegrosandbox.pl";
const MEDIA = "application/vnd.allegro.public.v1+json";
const DEVICE_GRANT = "urn:ietf:params:oauth:grant-type:device_code";
export const READ_SCOPES = Object.freeze(["allegro:api:profile:read", "allegro:api:sale:offers:read"]);
const NEVER_CONNECTED = ["ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED"];

// Messages are fixed text: a provider answer may quote a token or device code.
const coded = (code, message) => Object.assign(new Error(message), { code });
const filled = (value) => typeof value === "string" && value.length > 0;
const seconds = (value) => Number.isSafeInteger(value) && value > 0;

export function createAllegro({ fetch, clientId, clientSecret, now, timeoutMs = 10_000 }) {
  const basic = "Basic " + Buffer.from(clientId + ":" + clientSecret).toString("base64");

  async function call(url, init) {
    const res = await fetch(url, { ...init, redirect: "error", signal: AbortSignal.timeout(timeoutMs) });
    // A redirect could carry the client secret or a seller token to another host.
    if (res.redirected || (res.status >= 300 && res.status < 400)) throw coded("PROVIDER", "Allegro answered with a redirect");
    return { status: res.status, data: await res.json().catch(() => null) };
  }
  const oauth = (path, form) =>
    call(OAUTH + path, { method: "POST", headers: { authorization: basic, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(form).toString() });

  // The preview app is limited to these scopes; a token that can do more is never stored or used.
  function grantOf(data) {
    if (!filled(data?.access_token) || !filled(data.refresh_token) || !seconds(data.expires_in)) throw coded("PROVIDER", "malformed token response");
    const scopes = typeof data.scope === "string" ? data.scope.split(" ").filter(Boolean) : [];
    if (!READ_SCOPES.every((scope) => scopes.includes(scope)) || !scopes.every((scope) => READ_SCOPES.includes(scope))) throw coded("SCOPE", "the token is not limited to the read-only scopes");
    return { accessToken: data.access_token, refreshToken: data.refresh_token, expiresAt: now() + data.expires_in * 1000 };
  }

  return {
    async device() {
      const { status, data } = await oauth("device?client_id=" + encodeURIComponent(clientId), { scope: READ_SCOPES.join(" ") });
      if (status !== 200 || !filled(data?.device_code) || !filled(data.verification_uri_complete) || !seconds(data.expires_in)) throw coded("PROVIDER", "malformed device response");
      const url = URL.canParse(data.verification_uri_complete) ? new URL(data.verification_uri_complete) : null;
      if (url?.origin !== VERIFICATION_ORIGIN || url.username || url.password) throw coded("PROVIDER", "the verification link is not on the Sandbox origin");
      const interval = Number.isSafeInteger(data.interval) ? Math.min(120, Math.max(1, data.interval)) : 5;
      return { deviceCode: data.device_code, verificationUrl: url.href, interval, expiresIn: data.expires_in };
    },

    // Resolves to { tokens } or one flag. Throws when the outcome is unknown: the device code may be spent.
    async token(deviceCode) {
      const { status, data } = await oauth("token", { grant_type: DEVICE_GRANT, device_code: deviceCode });
      if (status === 200) {
        try {
          return { tokens: grantOf(data) };
        } catch (error) {
          if (error.code === "SCOPE") return { unsafe: true };
          throw error;
        }
      }
      if (data?.error === "authorization_pending") return { pending: true };
      if (data?.error === "slow_down") return { pending: true, slowDown: true };
      if (data?.error === "access_denied") return { denied: true };
      if (data?.error === "expired_token" || data?.error === "invalid_grant") return { expired: true };
      throw coded("PROVIDER", "unexpected token response");
    },

    // Error codes follow the vault: NOT_SENT releases the claim, REVOKED wipes the grant, anything else blocks it.
    async refresh(refreshToken) {
      let answer;
      try {
        answer = await oauth("token", { grant_type: "refresh_token", refresh_token: refreshToken });
      } catch (error) {
        // Only a connection that was never established proves the refresh token was not spent.
        if (error instanceof TypeError && NEVER_CONNECTED.includes(error.cause?.code)) throw coded("NOT_SENT", "Allegro was not reached");
        throw coded("PROVIDER", "the refresh outcome is unknown");
      }
      if (answer.status === 400 && answer.data?.error === "invalid_grant") throw coded("REVOKED", "Allegro refused the refresh token");
      if (answer.status !== 200) throw coded("PROVIDER", "unexpected refresh response");
      return grantOf(answer.data);
    },

    async me(accessToken) {
      const { status, data } = await call(API + "/me", { method: "GET", headers: { authorization: "Bearer " + accessToken, accept: MEDIA } });
      if (status === 401) throw coded("UNAUTHORIZED", "Allegro rejected the access token");
      if (status !== 200 || typeof data?.id !== "string" || !/^\d+$/.test(data.id)) throw coded("PROVIDER", "the seller could not be read");
      return data.id;
    },
  };
}
