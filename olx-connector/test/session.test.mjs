// @ts-check
import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLocalVault } from "../src/runtime.mjs";
import { loginServer } from "../src/login.mjs";
import { createSession } from "../src/session.mjs";

const redirect = "https://qa.example.org/oauth/callback";

function settings() {
  const config = {
    workspaceId: "workspace",
    accountId: "account",
    integrationId: "integration",
    apiUrl: "https://cmssy.invalid/graphql",
  };
  const env = {
    OLX_SELLER_ID: "42",
    OLX_CLIENT_ID: "123",
    OLX_CLIENT_SECRET: "fixture-secret",
    OLX_REDIRECT_URI: redirect,
    OLX_VAULT_KEY: randomBytes(32).toString("base64url"),
  };
  return { config, env };
}

function gate() {
  let entered = () => {},
    release = () => {};
  const accepted = new Promise((resolve) => {
    entered = () => resolve(undefined);
  });
  const resume = new Promise((resolve) => {
    release = () => resolve(undefined);
  });
  return {
    accepted,
    release,
    hold() {
      entered();
      return resume;
    },
  };
}

async function listener(t, session) {
  const events = [];
  const { start, server, expire } = loginServer(session, redirect, (ok) =>
    events.push(ok),
  );
  server.listen(0, "127.0.0.1");
  t.after(() => server.close());
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw Error("No port");
  const origin = "http://127.0.0.1:" + address.port;
  const call = (path, cookie = "") =>
    fetch(origin + path, { redirect: "manual", headers: { cookie } });
  return {
    events,
    expire,
    call,
    path: start.slice(new URL(start).origin.length),
  };
}

async function setup(t) {
  const { config, env } = settings();
  const grants = [],
    checks = [];
  const flags = { time: 1700000000000, seller: 42, status: 200, lose: false };
  const now = () => flags.time;
  const dir = mkdtempSync(join(tmpdir(), "olx-vault-"));
  const stores = [];
  t.after(async () => {
    for (const local of stores) await local.close();
    rmSync(dir, { recursive: true, force: true });
  });
  async function connect(settings = env) {
    const local = await openLocalVault(settings, dir, now);
    stores.push(local);
    return local.vault;
  }
  const opts = {
    env,
    config,
    vault: await connect(),
    now,
    transport: async (url, init) => {
      if (url.endsWith("/users/me")) {
        checks.push(init.headers.Authorization);
        return Response.json({ id: flags.seller });
      }
      const grant = JSON.parse(init.body);
      grants.push(grant);
      if (flags.status !== 200)
        return Response.json(
          {
            error: flags.status === 400 ? "invalid_grant" : "fixture-secret",
            error_description: "fixture-secret",
          },
          { status: flags.status },
        );
      if (flags.lose) throw new Error("lost token response: " + init.body);
      return Response.json({
        access_token: "access-example-" + grants.length,
        refresh_token: "refresh-example-" + grants.length,
        token_type: "bearer",
        expires_in: 3600,
      });
    },
  };
  const session = createSession(opts);
  async function begin(subject = session) {
    const id = randomBytes(32).toString("hex");
    const start = new URL(await subject.begin(id));
    return () =>
      subject.finish(
        id,
        new URLSearchParams({
          state: start.searchParams.get("state"),
          code: "fixture-code",
        }),
      );
  }
  const login = async (subject = session) => (await begin(subject))();
  return { opts, flags, grants, checks, begin, login, session, connect };
}

test("the hosted adapter asks the vault for the production OLX installation", () => {
  let binding;
  createSession({
    ...settings(),
    vault: {
      scope(input) {
        binding = input;
        return {};
      },
    },
  });
  assert.deepEqual(binding, {
    workspaceId: "workspace",
    integrationId: "integration",
    environment: "PRODUCTION",
    accountId: "account",
    marketplace: "olx-pl",
    sellerId: "42",
    clientId:
      "6f23877ab5b6108063e6068e0bd7754ddd3a7b9e52715f12fbb2fe5b90af37cb",
  });
});

test("a failed vault read during login never redirects or exposes its diagnostics", async (t) => {
  const { call, path, events } = await listener(t, {
    async begin() {
      throw new Error("private diagnostic");
    },
  });
  const response = await call(path);
  assert.deepEqual(events, [false]);
  assert.equal(response.status, 400);
  assert.equal(response.headers.get("location"), null);
  assert.equal(await response.text(), "Invalid OLX login request");
});

test("HTTP callback requires a one-time operator start, matching cookie and state", async (t) => {
  const w = await setup(t);
  const { call, path, events } = await listener(t, w.session);
  const init = await call(path);
  assert.equal(init.status, 302);
  assert.equal((await call(path)).status, 400);
  const set = init.headers.get("set-cookie");
  assert.match(set, /Secure; HttpOnly; SameSite=Lax/);
  const cookie = set.split(";")[0];
  const auth = new URL(init.headers.get("location"));
  assert.equal(auth.origin, "https://www.olx.pl");
  const callback =
    "/oauth/callback?code=fixture-code&state=" + auth.searchParams.get("state");
  assert.equal((await call(callback)).status, 400);
  assert.equal(w.grants.length, 0);
  const [a, b] = await Promise.all([
    call(callback, cookie),
    call(callback, cookie),
  ]);
  assert.deepEqual([a.status, b.status].sort(), [200, 400]);
  assert.deepEqual(events, [true]);
  assert.equal(w.grants.length, 1);
  assert.equal(a.headers.get("cache-control"), "no-store");
  assert.doesNotMatch(await a.text(), /access-example|fixture-code/);
  assert.equal(await w.session.accessToken(), "access-example-1");
});

test("concurrent readers rotate once and a different key cannot read the grant", async (t) => {
  const w = await setup(t);
  await w.login();
  w.flags.time += 3600000;
  const restored = createSession({ ...w.opts, vault: await w.connect() });
  assert.deepEqual(
    await Promise.all([restored.accessToken(), restored.accessToken()]),
    ["access-example-2", "access-example-2"],
  );
  assert.equal(w.grants[1].refresh_token, "refresh-example-1");
  assert.deepEqual(w.checks, [
    "Bearer access-example-1",
    "Bearer access-example-2",
  ]);
  const wrongKey = await w.connect({
    ...w.opts.env,
    OLX_VAULT_KEY: randomBytes(32).toString("base64url"),
  });
  await assert.rejects(
    createSession({ ...w.opts, vault: wrongKey }).accessToken(),
    { code: "SEAL_INVALID" },
  );
  assert.equal(w.grants.length, 2, "A failed key check spent a refresh token.");
});

test("two sellers on one application keep independent grants across disconnect", async (t) => {
  const w = await setup(t);
  await w.login();
  const other = createSession({
    ...w.opts,
    env: { ...w.opts.env, OLX_SELLER_ID: "43" },
  });
  await assert.rejects(other.accessToken(), { code: "NOT_CONNECTED" });
  w.flags.seller = 43;
  await w.login(other);
  assert.equal(await w.session.accessToken(), "access-example-1");
  assert.equal(await other.accessToken(), "access-example-2");
  await w.session.disconnect();
  await assert.rejects(createSession(w.opts).accessToken(), {
    code: "NOT_CONNECTED",
  });
  w.flags.time += 3600000;
  assert.equal(await other.accessToken(), "access-example-3");
  assert.equal(
    w.grants[2].refresh_token,
    "refresh-example-2",
    "Seller 43 spent seller 42's grant.",
  );
});

test("changing the installation, server, client or redirect cannot borrow an OLX grant", async (t) => {
  const w = await setup(t);
  await w.login();
  for (const config of [
    { workspaceId: "other" },
    { integrationId: "other" },
    { accountId: "other" },
    { apiUrl: "http://localhost:3000/graphql" },
  ]) {
    const other = createSession({
      ...w.opts,
      config: { ...w.opts.config, ...config },
    });
    await assert.rejects(other.accessToken(), { code: "NOT_CONNECTED" });
  }
  for (const env of [
    { OLX_CLIENT_ID: "456" },
    { OLX_REDIRECT_URI: "https://second.invalid/oauth/callback" },
  ]) {
    const other = createSession({ ...w.opts, env: { ...w.opts.env, ...env } });
    await assert.rejects(other.accessToken(), { code: "NOT_CONNECTED" });
  }
  assert.throws(
    () =>
      createSession({
        ...w.opts,
        config: { ...w.opts.config, environment: "SANDBOX" },
      }),
    /Invalid OLX installation/,
  );
  assert.equal(
    w.grants.length,
    1,
    "A changed scope reached the token exchange.",
  );
});

test("wrong seller cannot authorize or refresh even if the caller changes env mid-flow", async (t) => {
  const w = await setup(t);
  w.opts.env.OLX_SELLER_ID = "41";
  w.flags.seller = 41;
  await assert.rejects(w.login(), { code: "VERIFY_FAILED" });
  await assert.rejects(w.session.accessToken(), { code: "NOT_CONNECTED" });
  w.flags.seller = 42;
  await w.login();
  w.flags.time += 3600000;
  w.flags.seller = 41;
  await assert.rejects(w.session.accessToken(), { code: "VERIFY_FAILED" });
  await assert.rejects(w.session.accessToken(), { code: "VERIFY_FAILED" });
  w.flags.seller = 42;
  assert.equal(
    await w.session.accessToken(),
    "access-example-3",
    "The first successful check must use the stored rotation.",
  );
  assert.equal(
    w.grants.length,
    3,
    "Mismatch must not recover by replaying the old grant.",
  );
});

test("expired callbacks and callbacks started before disconnect cannot restore access", async (t) => {
  const w = await setup(t);
  const expired = await w.begin();
  w.flags.time += 300000;
  await assert.rejects(expired(), /expired/);
  assert.equal(w.grants.length, 0, "Expired state must never reach OLX.");
  await w.login();
  const finish = await w.begin();
  const second = createSession({ ...w.opts, vault: await w.connect() });
  await second.disconnect();
  await assert.rejects(finish(), { code: "SUPERSEDED" });
  await assert.rejects(second.accessToken(), { code: "NOT_CONNECTED" });
  assert.equal(
    w.grants.length,
    1,
    "A stale callback exchanged its authorization code.",
  );
});

test("a disconnect or expired session during code exchange cannot save a late grant", async (t) => {
  const w = await setup(t);
  const second = createSession({ ...w.opts, vault: await w.connect() });
  for (const code of ["SUPERSEDED", "expired"]) {
    const slow = createSession({
      ...w.opts,
      transport: async (url, init) => {
        if (url.endsWith("/token")) {
          if (code === "SUPERSEDED") await second.disconnect();
          else w.flags.time += 300000;
        }
        return w.opts.transport(url, init);
      },
    });
    await assert.rejects(w.login(slow), { code });
    await assert.rejects(second.accessToken(), { code: "NOT_CONNECTED" });
  }
});

test("a late refresh cannot undo a concurrent disconnect", async (t) => {
  const w = await setup(t);
  await w.login();
  w.flags.time += 3600000;
  const { accepted, release, hold } = gate();
  const slow = createSession({
    ...w.opts,
    transport: async (url, init) => {
      const response = await w.opts.transport(url, init);
      if (url.endsWith("/token")) await hold();
      return response;
    },
  });
  const second = createSession({ ...w.opts, vault: await w.connect() });
  const late = slow.accessToken();
  await accepted;
  try {
    await assert.rejects(second.accessToken(), { code: "REFRESH_UNRESOLVED" });
    await second.disconnect();
  } finally {
    release();
  }
  await assert.rejects(late, { code: "SUPERSEDED" });
  await assert.rejects(w.session.accessToken(), { code: "NOT_CONNECTED" });
  assert.equal(w.grants.length, 2, "Two owners spent the same refresh token.");
});

test("a failed DNS lookup leaves the same grant available for a later refresh", async (t) => {
  const w = await setup(t);
  await w.login();
  w.flags.time += 3600000;
  const offline = createSession({
    ...w.opts,
    transport: async () => {
      throw new TypeError("fetch failed", {
        cause: Object.assign(new Error(), { code: "ENOTFOUND" }),
      });
    },
  });
  await assert.rejects(offline.accessToken(), { code: "REFRESH_NOT_SENT" });
  assert.equal(await w.session.accessToken(), "access-example-2");
  assert.equal(w.grants[1].refresh_token, "refresh-example-1");
});

test("expiry before refresh preserves the grant and sends nothing", async (t) => {
  const w = await setup(t);
  await w.login();
  w.flags.time += 3600000;
  const expired = new Error("sample expired");
  await assert.rejects(
    w.session.discoveryToken(() => {
      throw expired;
    }),
    (e) => e === expired,
  );
  assert.equal(w.grants.length, 1);
  assert.equal(await w.session.accessToken(), "access-example-2");
  assert.equal(w.grants[1].refresh_token, "refresh-example-1");
});

test("expiry after rotation preserves the new unverified token", async (t) => {
  const w = await setup(t);
  await w.login();
  w.flags.time += 3600000;
  const expired = new Error("sample expired");
  await assert.rejects(
    w.session.discoveryToken(() => {
      if (w.grants.length === 2) throw expired;
    }),
    (e) => e === expired,
  );
  assert.equal(w.checks.length, 1);
  assert.equal(await w.session.accessToken(), "access-example-2");
  assert.equal(w.checks.length, 2);
  assert.equal(w.grants.length, 2);
});

test("revoked and uncertain refreshes require login without exposing provider diagnostics", async (t) => {
  const w = await setup(t);
  for (const status of [400, 401, 429, 200]) {
    const code = status === 400 ? "REAUTH_REQUIRED" : "REFRESH_UNRESOLVED";
    await w.login();
    w.flags.time += 3600000;
    w.flags.status = status;
    w.flags.lose = status === 200;
    const before = w.grants.length;
    await assert.rejects(w.session.accessToken(), (error) => {
      assert.ok(error instanceof Error);
      assert.doesNotMatch(
        String(error.stack) + JSON.stringify(error),
        /fixture-secret|access-example|refresh-example/,
      );
      assert.equal("code" in error && error.code, code);
      return true;
    });
    w.flags.status = 200;
    w.flags.lose = false;
    await assert.rejects(createSession(w.opts).accessToken(), { code });
    assert.equal(
      w.grants.length,
      before + 1,
      "A spent refresh token was retried.",
    );
  }
});

test("the login deadline cannot close the credential store during an accepted callback", async (t) => {
  const w = await setup(t);
  const { accepted, release, hold } = gate();
  const { call, path, events, expire } = await listener(t, {
    begin: w.session.begin,
    async finish(id, params) {
      await hold();
      await w.session.finish(id, params);
    },
  });
  const init = await call(path);
  const cookie = init.headers.get("set-cookie").split(";")[0];
  const state = new URL(init.headers.get("location")).searchParams.get("state");
  const callback = call("/oauth/callback?code=ok&state=" + state, cookie);
  await accepted;
  try {
    expire();
    assert.deepEqual(events, []);
  } finally {
    release();
  }
  assert.equal((await callback).status, 200);
  assert.deepEqual(events, [true]);
  assert.equal(await w.session.accessToken(), "access-example-1");
});
