// @ts-check
import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { loginServer } from "../src/login.mjs";
import { createSession } from "../src/session.mjs";

function setup() {
  const config = {
    workspaceId: "workspace",
    accountId: "account",
    integrationId: "integration",
    apiUrl: "offline",
  };
  const env = {
    OLX_SELLER_ID: "42",
    OLX_CLIENT_ID: "123",
    OLX_CLIENT_SECRET: "fixture-secret",
    OLX_REDIRECT_URI: "https://qa.example.org/oauth/callback",
    OLX_VAULT_KEY: randomBytes(32).toString("base64url"),
  };
  const journal = new Map(),
    grants = [];
  const flags = { time: 1700000000000, seller: 42, lose: false };
  const opts = {
    env,
    config,
    journal: { get: (k) => journal.get(k), put: (k, v) => journal.set(k, v) },
    now: () => flags.time,
    transport: async (url, init) => {
      if (url.endsWith("/users/me")) return Response.json({ id: flags.seller });
      const grant = JSON.parse(init.body);
      grants.push(grant);
      if (flags.limit) return new Response(null, { status: 429 });
      if (flags.lose) throw new Error("lost token response");
      return Response.json({
        access_token: "access-example-" + grants.length,
        refresh_token: "refresh-example-" + grants.length,
        token_type: "bearer",
        expires_in: 3600,
      });
    },
  };
  const session = createSession(opts);
  async function login() {
    const id = randomBytes(32).toString("hex");
    const start = new URL(session.begin(id));
    await session.finish(
      id,
      new URLSearchParams({
        state: start.searchParams.get("state"),
        code: "fixture-code",
      }),
    );
  }
  return { opts, flags, grants, journal, login, session };
}

test("HTTP callback requires a one-time operator start, matching cookie and state", async (t) => {
  const w = setup();
  let granted = false;
  const { start, server } = loginServer(
    w.session,
    w.opts.env.OLX_REDIRECT_URI,
    (ok) => (granted = ok),
  );
  server.listen(0, "127.0.0.1");
  t.after(() => server.close());
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string")
    throw Error("Missing test listener");
  const origin = "http://127.0.0.1:" + address.port;
  const call = (path, cookie = "") =>
    fetch(origin + path, { redirect: "manual", headers: { cookie } });
  const path = start.slice(new URL(start).origin.length);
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
  assert.equal(granted, true);
  assert.equal(w.grants.length, 1);
  assert.equal(a.headers.get("cache-control"), "no-store");
  assert.doesNotMatch(await a.text(), /access-example|fixture-code/);
  assert.equal(await w.session.accessToken(), "access-example-1");
});
test("tokens stay encrypted across restart, rotate once for concurrent readers, reject tampering", async () => {
  const w = setup();
  await w.login();
  assert.doesNotMatch(
    JSON.stringify([...w.journal]),
    /access-example|refresh-example|fixture-secret/,
  );
  w.flags.time += 3600000;
  const restored = createSession(w.opts);
  assert.deepEqual(
    await Promise.all([restored.accessToken(), restored.accessToken()]),
    ["access-example-2", "access-example-2"],
  );
  assert.equal(w.grants[1].refresh_token, "refresh-example-1");
  assert.equal(w.grants.length, 2);
  const record = [...w.journal.values()][0];
  record.data = (record.data[0] === "A" ? "B" : "A") + record.data.slice(1);
  await assert.rejects(restored.accessToken(), /authenticate/i);
});
test("wrong seller cannot overwrite or borrow a session", async () => {
  const w = setup();
  w.flags.seller = 41;
  await assert.rejects(w.login(), /seller mismatch/);
  assert.equal(w.journal.size, 0);
  w.flags.seller = 42;
  await w.login();
  const foreign = createSession({
    ...w.opts,
    config: { ...w.opts.config, workspaceId: "other" },
  });
  await assert.rejects(foreign.accessToken(), /login again/);
});
test("a lost refresh response requires login, never reuse the old grant", async () => {
  const w = setup();
  await w.login();
  w.flags.time += 3600000;
  w.flags.lose = true;
  await assert.rejects(w.session.accessToken(), /unavailable/);
  await assert.rejects(createSession(w.opts).accessToken(), /login again/);
  assert.equal(w.grants.length, 2);
});
test("a rate-limited refresh keeps the grant, rotated tokens await seller verification", async () => {
  const w = setup();
  await w.login();
  w.flags.time += 3600000;
  w.flags.limit = true;
  await assert.rejects(w.session.accessToken(), /rate limited/);
  w.flags.limit = false;
  w.flags.seller = 41;
  await assert.rejects(w.session.accessToken(), /seller mismatch/);
  w.flags.seller = 42;
  assert.equal(await createSession(w.opts).accessToken(), "access-example-3");
  assert.equal(w.grants.length, 3);
  assert.equal(w.grants[2].refresh_token, "refresh-example-1");
});

test("the login deadline cannot close the journal during an accepted callback", async (t) => {
  const w = setup();
  let notify = () => {},
    release = () => {};
  const accepted = new Promise((resolve) => {
    notify = () => resolve(undefined);
  });
  const resume = new Promise((resolve) => {
    release = () => resolve(undefined);
  });
  const results = [];
  const { start, server, expire } = loginServer(
    {
      begin: w.session.begin,
      async finish(id, params) {
        notify();
        await resume;
        await w.session.finish(id, params);
      },
    },
    w.opts.env.OLX_REDIRECT_URI,
    (ok) => results.push(ok),
  );
  server.listen(0, "127.0.0.1");
  t.after(() => server.close());
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw Error("No port");
  const origin = "http://127.0.0.1:" + address.port;
  const init = await fetch(origin + start.slice(new URL(start).origin.length), {
    redirect: "manual",
  });
  const cookie = init.headers.get("set-cookie").split(";")[0];
  const state = new URL(init.headers.get("location")).searchParams.get("state");
  const callback = fetch(origin + "/oauth/callback?code=ok&state=" + state, {
    headers: { cookie },
  });
  await accepted;
  try {
    expire();
    assert.deepEqual(results, []);
  } finally {
    release();
  }
  assert.equal((await callback).status, 200);
  assert.deepEqual(results, [true]);
  assert.equal(await w.session.accessToken(), "access-example-1");
});
