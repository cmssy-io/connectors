// Offline stand-in for Allegro Sandbox OAuth and GET /me. Synthetic tokens only; nothing here opens a socket.
const OAUTH = "https://allegro.pl.allegrosandbox.pl/auth/oauth/";
const ME = "https://api.allegro.pl.allegrosandbox.pl/me";
export const READ_ONLY = "allegro:api:profile:read allegro:api:sale:offers:read";

const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/**
 * fake.fetch is the injected fetch. fake.calls lists every request as "device" | "token" | "refresh" | "me".
 * fake.approve(sellerId) / fake.deny() / fake.expire() settle the latest device code.
 * fake.once(route, hook) runs hook before the next matching answer; it may await, throw or return a Response.
 * fake.settings: scope, verificationUrl, interval, expiresIn, tokenTtl (seconds) are read on every answer.
 */
export function fakeAllegro({ clientId, clientSecret }) {
  const basic = "Basic " + Buffer.from(clientId + ":" + clientSecret).toString("base64");
  const settings = { scope: READ_ONLY, verificationUrl: null, interval: 5, expiresIn: 3600, tokenTtl: 43200 };
  const calls = [];
  const violations = [];
  const hooks = [];
  const devices = new Map();
  const access = new Map();
  const refresh = new Map();
  const issued = [];
  let serial = 0;
  let latest = null;

  function issue(sellerId) {
    const n = ++serial;
    const tokens = { access_token: `fake-access-${n}`, refresh_token: `fake-refresh-${n}` };
    access.set(tokens.access_token, sellerId);
    refresh.set(tokens.refresh_token, sellerId);
    issued.push(tokens.access_token, tokens.refresh_token);
    return json(200, { ...tokens, token_type: "bearer", expires_in: settings.tokenTtl, scope: settings.scope });
  }

  function answer(route, url, init) {
    if (route === "me") {
      const sellerId = access.get(String(init.headers.authorization).replace(/^Bearer /, ""));
      return sellerId === undefined ? json(401, { error: "invalid_token" }) : json(200, { id: sellerId, login: "synthetic" });
    }
    if (init.headers.authorization !== basic) return json(401, { error: "invalid_client" });
    const form = new URLSearchParams(init.body);
    if (route === "device") {
      const code = `fake-device-${++serial}`;
      devices.set(code, { status: "pending", sellerId: null });
      latest = code;
      return json(200, {
        device_code: code,
        user_code: `USER${serial}`,
        verification_uri: "https://allegro.pl.allegrosandbox.pl/skojarz-aplikacje",
        verification_uri_complete: settings.verificationUrl ?? `https://allegro.pl.allegrosandbox.pl/skojarz-aplikacje?code=USER${serial}`,
        expires_in: settings.expiresIn,
        interval: settings.interval,
      });
    }
    if (route === "refresh") {
      const token = form.get("refresh_token");
      const sellerId = refresh.get(token);
      if (sellerId === undefined) return json(400, { error: "invalid_grant" });
      refresh.delete(token);
      return issue(sellerId);
    }
    const device = devices.get(form.get("device_code"));
    if (!device || device.status === "spent") return json(400, { error: "invalid_grant" });
    if (device.status === "pending") return json(400, { error: "authorization_pending" });
    if (device.status === "denied") return json(400, { error: "access_denied" });
    if (device.status === "expired") return json(400, { error: "expired_token" });
    device.status = "spent";
    return issue(device.sellerId);
  }

  async function fetch(input, init = {}) {
    const url = new URL(input);
    const grant = init.body ? new URLSearchParams(init.body).get("grant_type") : null;
    const route =
      url.href === ME && init.method === "GET" ? "me"
      : url.href.startsWith(OAUTH + "device?") && init.method === "POST" ? "device"
      : url.href === OAUTH + "token" && grant === "refresh_token" ? "refresh"
      : url.href === OAUTH + "token" && grant === "urn:ietf:params:oauth:grant-type:device_code" ? "token"
      : null;
    if (!route) {
      violations.push(`unexpected request ${init.method} ${url.origin}${url.pathname}`);
      return json(404, {});
    }
    if (init.redirect !== "error") violations.push(`${route} would follow a redirect`);
    if (!(init.signal instanceof AbortSignal)) violations.push(`${route} has no timeout`);
    if (route === "device" && new URLSearchParams(init.body).get("scope") !== READ_ONLY) violations.push("device scope mismatch");
    calls.push(route);
    const at = hooks.findIndex((hook) => hook.route === route);
    if (at >= 0) {
      const replaced = await hooks.splice(at, 1)[0].run();
      if (replaced) return replaced;
    }
    return answer(route, url, init);
  }

  const settle = (status, sellerId = null) => Object.assign(devices.get(latest), { status, sellerId });
  return {
    fetch,
    calls,
    violations,
    issued,
    settings,
    count: (route) => calls.filter((call) => call === route).length,
    approve: (sellerId) => settle("approved", sellerId),
    deny: () => settle("denied"),
    expire: () => settle("expired"),
    once: (route, run) => hooks.push({ route, run }),
    // The marketplace forgets the seller's tokens: access tokens answer 401, refresh tokens invalid_grant.
    revoke: ({ accessOnly = false } = {}) => {
      access.clear();
      if (!accessOnly) refresh.clear();
    },
    // The next refresh hands out tokens of another seller.
    reassign: (sellerId) => {
      for (const token of refresh.keys()) refresh.set(token, sellerId);
    },
  };
}
