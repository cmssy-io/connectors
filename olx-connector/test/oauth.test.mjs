// @ts-check
import test from "node:test";
import assert from "node:assert/strict";
import { createOAuth, OAuthError } from "../src/oauth.mjs";

const CLIENT_SECRET = "client-secret-9f3a7c";
const REDIRECT = "https://app.example.test/oauth/olx/callback";
const SESSION = "session-4d1f8a2c9b7e6035a1c4";
const SCOPE = "workspace:w1|integration:i1|seller:42";
const CODE = "auth-code-77b2";
const T0 = 1_800_000_000_000;
const TOKEN_URL = "https://www.olx.pl/api/open/oauth/token";
const GRANT = {
  access_token: "access-1",
  refresh_token: "refresh-1",
  expires_in: 86400,
  token_type: "bearer",
};

function harness(config = {}) {
  const calls = [];
  const clock = { at: T0 };
  const wire = { respond: () => Response.json(GRANT) };
  const oauth = createOAuth({
    clientId: "100200",
    clientSecret: CLIENT_SECRET,
    redirectUri: REDIRECT,
    now: () => clock.at,
    transport: async (url, init) => {
      calls.push({ url, init });
      return wire.respond();
    },
    ...config,
  });
  return { oauth, calls, clock, wire };
}

function vault(pending) {
  const box = { held: pending, takes: 0 };
  return {
    box,
    take: async () => {
      box.takes++;
      const out = box.held;
      box.held = null;
      return out;
    },
  };
}

function stateOf(url) {
  return new URL(url).searchParams.get("state");
}

function callback(url, extra = {}) {
  return new URLSearchParams({ code: CODE, state: stateOf(url), ...extra });
}

async function refuses(promise, code, why) {
  let caught = null;
  try {
    await promise;
  } catch (error) {
    caught = error;
  }
  assert.equal(
    caught instanceof OAuthError,
    true,
    why + " (not an OAuthError)",
  );
  assert.equal(caught.code, code, why);
  return caught;
}

function assertNoLeak(error, secrets, why) {
  const text = [
    error.message,
    error.stack,
    String(error.cause),
    JSON.stringify(error),
  ].join("\n");
  for (const secret of secrets)
    assert.equal(text.includes(secret), false, why + ": leaked " + secret);
}

function invalidInput(error) {
  return error instanceof OAuthError && error.code === "invalid_input";
}

test("begin builds the documented authorize URL and a secret-free pending record", () => {
  const { oauth } = harness();
  const { url, pending } = oauth.begin({ sessionId: SESSION, scope: SCOPE });
  const state = stateOf(url);
  assert.match(
    state,
    /^[A-Za-z0-9_-]{43}$/,
    "state must carry 256 bits from node:crypto, otherwise the CSRF binding is guessable",
  );
  assert.equal(
    url,
    "https://www.olx.pl/oauth/authorize/?response_type=code&client_id=100200&state=" +
      state +
      "&scope=v2+read+write&redirect_uri=https%3A%2F%2Fapp.example.test%2Foauth%2Folx%2Fcallback",
    "OLX only accepts the documented authorize parameters; the URL must never carry the client secret",
  );
  assert.deepEqual(
    Object.keys(pending).sort(),
    ["binding", "expiresAt"],
    "pending is persisted by the caller, so any extra field is a potential stored secret",
  );
  assert.match(pending.binding, /^[0-9a-f]{64}$/);
  assert.equal(
    pending.expiresAt,
    T0 + 300_000,
    "pending authorization must live exactly 5 minutes",
  );
  const stored = JSON.stringify(pending);
  for (const secret of [state, SESSION, SCOPE, CLIENT_SECRET])
    assert.equal(
      stored.includes(secret),
      false,
      "pending stores raw " + secret + " instead of a digest",
    );
  const again = oauth.begin({ sessionId: SESSION, scope: SCOPE });
  assert.notEqual(
    stateOf(again.url),
    state,
    "state must be fresh per authorization attempt",
  );
  assert.notEqual(again.pending.binding, pending.binding);
});

test("begin and createOAuth refuse weak or malformed input", () => {
  const { oauth } = harness();
  for (const input of [
    { sessionId: "short", scope: SCOPE },
    { sessionId: undefined, scope: SCOPE },
    { sessionId: SESSION, scope: "" },
    { sessionId: SESSION, scope: 42 },
    undefined,
  ])
    assert.throws(
      () => oauth.begin(input),
      invalidInput,
      "begin accepted " + JSON.stringify(input) + ", leaving the flow unbound",
    );
  for (const patch of [
    { redirectUri: "http://app.example.test/oauth/olx/callback" },
    { redirectUri: "https://user:pw@app.example.test/oauth/olx/callback" },
    { redirectUri: "https://app.example.test/oauth/olx/callback#frag" },
    { redirectUri: "not a url" },
    { redirectUri: undefined },
    { clientId: "" },
    { clientSecret: "" },
    { transport: null },
    { now: 5 },
    { timeoutMs: 0 },
  ])
    assert.throws(
      () => harness(patch),
      (error) => {
        assertNoLeak(error, [CLIENT_SECRET], "config error");
        return invalidInput(error);
      },
      "createOAuth accepted " + JSON.stringify(patch),
    );
});

test("finish exchanges the code once with the documented JSON grant", async () => {
  const { oauth, calls, clock, wire } = harness();
  const { url, pending } = oauth.begin({ sessionId: SESSION, scope: SCOPE });
  const store = vault(pending);
  wire.respond = () => {
    clock.at += 5_000;
    return Response.json({ ...GRANT, token_type: "Bearer" });
  };
  const tokens = await oauth.finish({
    params: callback(url),
    sessionId: SESSION,
    scope: SCOPE,
    take: store.take,
  });
  assert.deepEqual(
    tokens,
    {
      accessToken: "access-1",
      refreshToken: "refresh-1",
      expiresAt: T0 + 86_400_000,
    },
    "expiresAt is milliseconds counted from the request start, so latency never extends token life",
  );
  assert.equal(
    calls.length,
    1,
    "the code is single-use at OLX; exactly one exchange",
  );
  const [{ url: target, init }] = calls;
  assert.equal(target, TOKEN_URL);
  assert.equal(init.method, "POST");
  assert.equal(
    init.redirect,
    "error",
    "following a redirect would resend the client secret to another URL",
  );
  assert.equal(
    init.signal instanceof AbortSignal,
    true,
    "request must be abortable on timeout",
  );
  assert.deepEqual(init.headers, {
    "Content-Type": "application/json",
    Accept: "application/json",
  });
  assert.deepEqual(JSON.parse(init.body), {
    grant_type: "authorization_code",
    client_id: "100200",
    client_secret: CLIENT_SECRET,
    scope: "v2 read write",
    code: CODE,
    redirect_uri: REDIRECT,
  });
  assert.equal(store.box.takes, 1, "pending must be consumed exactly once");
});

test("a pending authorization is single-use, also after a refused callback", async () => {
  const { oauth, calls } = harness();
  const subject = { sessionId: SESSION, scope: SCOPE };
  const first = oauth.begin(subject);
  const used = vault(first.pending);
  await oauth.finish({
    params: callback(first.url),
    ...subject,
    take: used.take,
  });
  await refuses(
    oauth.finish({ params: callback(first.url), ...subject, take: used.take }),
    "invalid_pending",
    "replayed callback was accepted after its pending was consumed",
  );
  assert.equal(
    calls.length,
    1,
    "a replayed callback reached the token endpoint",
  );

  const second = oauth.begin(subject);
  const burned = vault(second.pending);
  const duplicated = callback(second.url);
  duplicated.append("code", "other-code");
  await refuses(
    oauth.finish({ params: duplicated, ...subject, take: burned.take }),
    "invalid_callback",
    "duplicate code parameter was accepted",
  );
  await refuses(
    oauth.finish({
      params: callback(second.url),
      ...subject,
      take: burned.take,
    }),
    "invalid_pending",
    "a refused callback must burn the pending so state cannot be probed",
  );
  assert.equal(burned.box.takes, 2);
  assert.equal(
    calls.length,
    1,
    "a refused callback reached the token endpoint",
  );
});

test("finish refuses a callback bound to another session, scope, state, app or redirect", async () => {
  const { oauth, calls } = harness();
  const otherApp = harness({ clientId: "100201" });
  const otherRedirect = harness({
    redirectUri: "https://app.example.test/oauth/olx/other",
  });
  const subject = { sessionId: SESSION, scope: SCOPE };
  const foreign = oauth.begin(subject);
  const cases = {
    "another session": (flow) =>
      oauth.finish({
        params: callback(flow.url),
        scope: SCOPE,
        sessionId: "session-0000000000000000ffff",
        take: vault(flow.pending).take,
      }),
    "another workspace/integration/seller scope": (flow) =>
      oauth.finish({
        params: callback(flow.url),
        sessionId: SESSION,
        scope: "workspace:w1|integration:i1|seller:43",
        take: vault(flow.pending).take,
      }),
    "a guessed state": (flow) =>
      oauth.finish({
        params: callback(flow.url, { state: "A".repeat(43) }),
        ...subject,
        take: vault(flow.pending).take,
      }),
    "the state of a different attempt": (flow) =>
      oauth.finish({
        params: callback(foreign.url),
        ...subject,
        take: vault(flow.pending).take,
      }),
    "a missing state": (flow) =>
      oauth.finish({
        params: new URLSearchParams({ code: CODE }),
        ...subject,
        take: vault(flow.pending).take,
      }),
    "another OLX app": (flow) =>
      otherApp.oauth.finish({
        params: callback(flow.url),
        ...subject,
        take: vault(flow.pending).take,
      }),
    "another redirect URI": (flow) =>
      otherRedirect.oauth.finish({
        params: callback(flow.url),
        ...subject,
        take: vault(flow.pending).take,
      }),
  };
  assert.equal(Object.keys(cases).length, 7);
  for (const [name, attempt] of Object.entries(cases)) {
    const error = await refuses(
      attempt(oauth.begin(subject)),
      "binding_mismatch",
      "callback for " +
        name +
        " was accepted, so tokens could attach to the wrong identity",
    );
    assertNoLeak(error, [SESSION, CODE, CLIENT_SECRET], name);
  }
  for (const side of [calls, otherApp.calls, otherRedirect.calls])
    assert.equal(
      side.length,
      0,
      "a mismatched callback reached the token endpoint",
    );
});

test("finish enforces the 5 minute TTL at its exact boundary", async () => {
  const { oauth, calls, clock } = harness();
  const subject = { sessionId: SESSION, scope: SCOPE };
  const late = oauth.begin(subject);
  clock.at = T0 + 300_000;
  await refuses(
    oauth.finish({
      params: callback(late.url),
      ...subject,
      take: vault(late.pending).take,
    }),
    "expired",
    "a callback arriving exactly at expiresAt was accepted",
  );
  assert.equal(
    calls.length,
    0,
    "an expired callback reached the token endpoint",
  );

  clock.at = T0;
  const inTime = oauth.begin(subject);
  clock.at = T0 + 299_999;
  const tokens = await oauth.finish({
    params: callback(inTime.url),
    ...subject,
    take: vault(inTime.pending).take,
  });
  assert.equal(
    tokens.expiresAt,
    T0 + 299_999 + 86_400_000,
    "a callback one millisecond before expiry must still complete",
  );
});

test("finish refuses missing or malformed pending records without calling OLX", async () => {
  const { oauth, calls } = harness();
  const subject = { sessionId: SESSION, scope: SCOPE };
  const { url, pending } = oauth.begin(subject);
  for (const stored of [
    null,
    undefined,
    {},
    { ...pending, binding: pending.binding.toUpperCase() },
    { ...pending, binding: pending.binding.slice(2) },
    { ...pending, expiresAt: String(pending.expiresAt) },
    { ...pending, expiresAt: pending.expiresAt + 1 },
  ])
    await refuses(
      oauth.finish({
        params: callback(url),
        ...subject,
        take: async () => stored,
      }),
      "invalid_pending",
      "pending " + JSON.stringify(stored) + " was trusted",
    );
  for (const input of [
    { params: callback(url).toString(), ...subject, take: vault(pending).take },
    { params: callback(url), ...subject, take: pending },
    {
      params: callback(url),
      scope: SCOPE,
      sessionId: "short",
      take: vault(pending).take,
    },
    undefined,
  ])
    await refuses(
      oauth.finish(input),
      "invalid_input",
      "malformed finish input was accepted",
    );
  assert.equal(calls.length, 0);
});

test("finish refuses duplicate parameters, provider errors and missing codes", async () => {
  const { oauth, calls } = harness();
  const subject = { sessionId: SESSION, scope: SCOPE };
  /** @type {Array<[string,(params: URLSearchParams)=>void]>} */
  const cases = [
    [
      "invalid_callback",
      (params) => params.append("state", params.get("state")),
    ],
    ["invalid_callback", (params) => params.append("code", CODE)],
    [
      "invalid_callback",
      (params) => {
        params.append("error", "access_denied");
        params.append("error", "access_denied");
      },
    ],
    ["invalid_callback", (params) => params.delete("code")],
    ["invalid_callback", (params) => params.set("code", "bad code\n")],
    [
      "denied",
      (params) => {
        params.set("error", "access_denied");
        params.set("error_description", "attacker-text-51");
      },
    ],
    [
      "binding_mismatch",
      (params) => {
        params.set("error", "access_denied");
        params.set("state", "B".repeat(43));
      },
    ],
  ];
  for (const [code, mutate] of cases) {
    const { url, pending } = oauth.begin(subject);
    const params = callback(url);
    mutate(params);
    const error = await refuses(
      oauth.finish({ params, ...subject, take: vault(pending).take }),
      code,
      "callback ?" +
        params.toString().replace(/state=[^&]+/g, "state=…") +
        " was not refused as " +
        code,
    );
    assertNoLeak(
      error,
      ["attacker-text-51", CODE, stateOf(url)],
      "callback error",
    );
  }
  assert.equal(
    calls.length,
    0,
    "a refused callback reached the token endpoint",
  );
});

test("token endpoint failures map to stable codes, once, without echoing secrets", async () => {
  const echo = {
    error: "invalid_grant",
    client_secret: CLIENT_SECRET,
    code: CODE,
  };
  /** @type {Array<[string,()=>Response]>} */
  const cases = [
    ["rejected", () => Response.json(echo, { status: 400 })],
    ["rejected", () => Response.json(echo, { status: 401 })],
    ["rejected", () => Response.json(echo, { status: 403 })],
    ["rate_limited", () => Response.json(echo, { status: 429 })],
    ["unavailable", () => Response.json(echo, { status: 500 })],
    ["unavailable", () => Response.json(GRANT, { status: 201 })],
    [
      "unavailable",
      () => {
        throw new Error("connect failed for " + CLIENT_SECRET + " " + CODE);
      },
    ],
    [
      "invalid_response",
      () => new Response("<html>" + CLIENT_SECRET, { status: 200 }),
    ],
    ["invalid_response", () => Response.json(null)],
    [
      "invalid_response",
      () => Response.json({ ...GRANT, access_token: undefined }),
    ],
    [
      "invalid_response",
      () => Response.json({ ...GRANT, access_token: "has space" }),
    ],
    [
      "invalid_response",
      () => Response.json({ ...GRANT, refresh_token: undefined }),
    ],
    ["invalid_response", () => Response.json({ ...GRANT, expires_in: 0 })],
    [
      "invalid_response",
      () => Response.json({ ...GRANT, expires_in: "86400" }),
    ],
    ["invalid_response", () => Response.json({ ...GRANT, expires_in: 1.5 })],
    [
      "invalid_response",
      () => Response.json({ ...GRANT, expires_in: 31_536_001 }),
    ],
    ["invalid_response", () => Response.json({ ...GRANT, token_type: "mac" })],
    [
      "invalid_response",
      () => Response.json({ ...GRANT, token_type: undefined }),
    ],
  ];
  assert.equal(cases.length, 18);
  for (const [index, [code, respond]] of cases.entries()) {
    const { oauth, calls, wire } = harness();
    const subject = { sessionId: SESSION, scope: SCOPE };
    const { url, pending } = oauth.begin(subject);
    wire.respond = respond;
    const error = await refuses(
      oauth.finish({
        params: callback(url),
        ...subject,
        take: vault(pending).take,
      }),
      code,
      "token failure case " + index + " was not reported as " + code,
    );
    assert.equal(
      calls.length,
      1,
      "case " + index + " retried; a code exchange is not idempotent",
    );
    assertNoLeak(
      error,
      [CLIENT_SECRET, CODE, SESSION, stateOf(url), "access-1", "refresh-1"],
      "token failure case " + index,
    );
  }
});

test("a hung token endpoint is aborted and reported as unavailable", async () => {
  const signals = [];
  const { oauth } = harness({
    timeoutMs: 20,
    transport: (url, init) => {
      signals.push(init.signal);
      return new Promise(() => {});
    },
  });
  await refuses(
    oauth.refresh("refresh-1"),
    "unavailable",
    "a transport that never settles must not hang the caller",
  );
  assert.equal(signals.length, 1, "timeout must not trigger a retry");
  assert.equal(
    signals[0].aborted,
    true,
    "the in-flight request must be aborted, not left running with the secret in transit",
  );
});

test("refresh sends the documented grant and returns the rotated refresh token", async () => {
  const { oauth, calls, wire } = harness();
  const replies = [
    {
      ...GRANT,
      access_token: "access-2",
      refresh_token: "refresh-2",
      expires_in: 3600,
    },
    { ...GRANT, access_token: "access-3", refresh_token: "refresh-3" },
  ];
  wire.respond = () => Response.json(replies.shift());
  const second = await oauth.refresh("refresh-1");
  assert.deepEqual(second, {
    accessToken: "access-2",
    refreshToken: "refresh-2",
    expiresAt: T0 + 3_600_000,
  });
  const third = await oauth.refresh(second.refreshToken);
  assert.deepEqual(third, {
    accessToken: "access-3",
    refreshToken: "refresh-3",
    expiresAt: T0 + 86_400_000,
  });
  assert.deepEqual(
    calls.map(({ url, init }) => [
      url,
      init.method,
      init.redirect,
      JSON.parse(init.body),
    ]),
    [
      [
        TOKEN_URL,
        "POST",
        "error",
        {
          grant_type: "refresh_token",
          client_id: "100200",
          client_secret: CLIENT_SECRET,
          refresh_token: "refresh-1",
        },
      ],
      [
        TOKEN_URL,
        "POST",
        "error",
        {
          grant_type: "refresh_token",
          client_id: "100200",
          client_secret: CLIENT_SECRET,
          refresh_token: "refresh-2",
        },
      ],
    ],
    "each refresh must present the latest rotated token; the previous one is dead at OLX",
  );
});

test("refresh keeps the previous grant only on a successful response without rotation", async () => {
  const { oauth, calls, wire } = harness();
  for (const token of ["", undefined, 42, "has space", "line\nbreak"])
    await refuses(
      oauth.refresh(token),
      "invalid_input",
      "refresh accepted " + String(token),
    );
  assert.equal(
    calls.length,
    0,
    "invalid refresh input reached the token endpoint",
  );

  wire.respond = () => Response.json({ ...GRANT, refresh_token: undefined });
  const unchanged = await oauth.refresh("refresh-old-5c");
  assert.equal(unchanged.refreshToken, "refresh-old-5c");
  assert.equal(unchanged.accessToken, "access-1");
  wire.respond = () => Response.json({ ...GRANT, refresh_token: null });
  await refuses(
    oauth.refresh("refresh-old-5c"),
    "invalid_response",
    "a malformed rotation must fail",
  );
  wire.respond = () =>
    Response.json(
      { error: "invalid_grant", refresh_token: "refresh-old-5c" },
      { status: 400 },
    );
  const error = await refuses(
    oauth.refresh("refresh-old-5c"),
    "rejected",
    "a revoked refresh token must surface as rejected so the caller reconnects",
  );
  assert.equal(
    error.revoked,
    true,
    "Only an explicit invalid_grant confirms revocation.",
  );
  assertNoLeak(error, ["refresh-old-5c", CLIENT_SECRET], "refresh rejection");
  assert.equal(calls.length, 3, "refresh failures must not be retried");
});
