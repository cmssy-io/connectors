// @ts-check
import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, rmSync, mkdtempSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { digest } from "../../channel-connector/src/config.mjs";
import { openJournal, readConfig } from "../../channel-connector/src/index.mjs";
import { openLocalVault, run } from "../src/runtime.mjs";
import { createSession } from "../src/session.mjs";
import { createPilot } from "../src/pilot.mjs";
import { fixture, listing, orderId, profile, since } from "../src/fixture.mjs";

const accountId = "b".repeat(24);
const cmssyToken =
  "ci_" + "a".repeat(24) + "_" + "c".repeat(24) + "_" + "x".repeat(43);
const base = {
  CMSSY_ACCOUNT_ID: accountId,
  CMSSY_API_URL: "https://cmssy.invalid/graphql",
  CMSSY_TOKEN: cmssyToken,
  OLX_SELLER_ID: "42",
};
const TOKEN_URL = "https://www.olx.pl/api/open/oauth/token";
function network({ adverts = [] } = {}) {
  const calls = [];
  const grants = [];
  async function handler(input, init) {
    const target = new URL(String(input));
    assert.equal(
      init.redirect,
      "error",
      "Every outbound request must refuse redirects, or a bearer could follow one to another host.",
    );
    if (target.href === TOKEN_URL) {
      grants.push(JSON.parse(init.body));
      return Response.json({
        access_token: "access-rotated-" + grants.length,
        refresh_token: "refresh-rotated-" + grants.length,
        token_type: "bearer",
        expires_in: 3600,
      });
    }
    const bearer = new Headers(init.headers).get("authorization");
    if (target.origin === "https://www.olx.pl") {
      calls.push({
        to: "olx",
        method: init.method,
        path: target.pathname.replace("/api/partner/", "") + target.search,
        bearer,
      });
      if (target.pathname === "/api/partner/users/me")
        return Response.json({ id: 42 });
      if (target.pathname === "/api/partner/adverts") {
        const offset = Number(target.searchParams.get("offset"));
        return Response.json({ data: adverts.slice(offset, offset + 50) });
      }
      throw new Error("Unmocked OLX path " + target.pathname);
    }
    assert.equal(target.href, base.CMSSY_API_URL);
    const { query } = JSON.parse(init.body);
    assert.match(
      query,
      /^\s*query /,
      "A read-only run sent a non-query document to Cmssy.",
    );
    const name = query.includes("CommerceSaleCheck") ? "check" : "caps";
    calls.push({ to: "cmssy", name, bearer });
    return Response.json(
      name === "check"
        ? { data: { salesImport: { check: { accountId } } } }
        : {
            data: {
              listing: { effectiveCapabilities: { contractVersion: 1 } },
            },
          },
    );
  }
  return { calls, grants, handler };
}

test("run preview goes through global fetch and the real SDK without touching disk", async (t) => {
  const price = (value, negotiable = false) => ({
    value,
    currency: "PLN",
    trade: false,
    budget: false,
    negotiable,
  });
  const net = network({
    adverts: [
      { id: 30, status: "active", title: "Etui A", price: price(19.9) },
      { id: 7, status: "active", title: "Etui B", price: price(25, true) },
      { id: 12, status: "limited", title: "Etui C", price: price(5) },
    ],
  });
  t.mock.method(globalThis, "fetch", net.handler);
  const env = { ...base, OLX_ACCESS_TOKEN: "static-olx-token" };
  const root = mkdtempSync(join(tmpdir(), "olx-preview-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  await assert.rejects(run(env, "publish"), /Unknown OLX command/);
  assert.equal(
    net.calls.length,
    0,
    "An unknown command reached the network before being refused.",
  );
  assert.deepEqual(await run(env, "preview", root), {
    active: 2,
    skipped: 1,
    withoutFixedPrice: 1,
    sample: [
      { id: "7", price: null },
      { id: "30", price: { amountMinor: 1990, currency: "PLN" } },
    ],
  });
  const olx = net.calls.filter((c) => c.to === "olx");
  const cmssy = net.calls.filter((c) => c.to === "cmssy");
  assert.deepEqual(
    olx.map((c) => c.path),
    [
      "users/me",
      "users/me",
      "adverts?offset=0&limit=50",
      "adverts?offset=3&limit=50",
      "users/me",
      "adverts?offset=0&limit=50",
      "adverts?offset=3&limit=50",
    ],
    "Preview must verify the seller before each of the two catalog scans.",
  );
  assert.deepEqual(
    [...new Set(olx.map((c) => c.method + " " + c.bearer))],
    ["GET Bearer static-olx-token"],
    "OLX saw a write or a credential other than its own token.",
  );
  assert.deepEqual(
    cmssy.map((c) => [c.name, c.bearer]),
    [
      ["check", "Bearer " + cmssyToken],
      ["caps", "Bearer " + cmssyToken],
    ],
    "Cmssy must receive only its integration key, once per check.",
  );
  assert.equal(
    existsSync(join(root, "credentials.sqlite")),
    false,
    "A run with a supplied access token opened the credential store.",
  );
});

async function expiredSession(t) {
  const env = {
    ...base,
    OLX_CLIENT_ID: "123",
    OLX_CLIENT_SECRET: "fixture-client-secret",
    OLX_REDIRECT_URI: "https://qa.example.org/oauth/callback",
    OLX_VAULT_KEY: randomBytes(32).toString("base64url"),
  };
  const root = mkdtempSync(join(tmpdir(), "olx-session-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const now = () => Date.now() - 7200000;
  const seed = await openLocalVault(env, root, now);
  try {
    const session = createSession({
      env,
      config: readConfig(env),
      vault: seed.vault,
      now,
      transport: async (url) =>
        String(url).endsWith("/users/me")
          ? Response.json({ id: 42 })
          : Response.json({
              access_token: "access-seed",
              refresh_token: "refresh-seed",
              token_type: "bearer",
              expires_in: 3600,
            }),
    });
    const id = randomBytes(32).toString("hex");
    const start = new URL(await session.begin(id));
    await session.finish(
      id,
      new URLSearchParams({
        state: start.searchParams.get("state"),
        code: "fixture-code",
      }),
    );
  } finally {
    await seed.close();
  }
  return { env, root };
}

test("run refreshes an expired disk session once and later restarts reuse it", async (t) => {
  const { env, root } = await expiredSession(t);
  const net = network();
  t.mock.method(globalThis, "fetch", net.handler);
  const verified = {
    sellerVerified: true,
    accountVerified: true,
    contractVersion: 1,
  };
  assert.deepEqual(await run(env, "doctor", root), verified);
  assert.deepEqual(
    net.grants,
    [
      {
        grant_type: "refresh_token",
        client_id: env.OLX_CLIENT_ID,
        client_secret: "fixture-client-secret",
        refresh_token: "refresh-seed",
      },
    ],
    "An expired stored session must spend the stored refresh token exactly once.",
  );
  assert.deepEqual(await run(env, "doctor", root), verified);
  assert.equal(
    net.grants.length,
    1,
    "The second process refreshed again, so the rotated tokens were not recovered from disk.",
  );
  assert.deepEqual(
    [...new Set(net.calls.filter((c) => c.to === "olx").map((c) => c.bearer))],
    ["Bearer access-rotated-1"],
    "OLX was called with the expired seed token or a token other than the rotated one.",
  );
  assert.doesNotMatch(
    readFileSync(join(root, "credentials.sqlite"), "utf8"),
    /access-|refresh-|fixture-client-secret|fixture-code/,
    "The credential store holds a plaintext credential.",
  );
  const prior = net.calls.length;
  assert.deepEqual(await run(env, "disconnect", root), { disconnected: true });
  await assert.rejects(run(env, "doctor", root), { code: "NOT_CONNECTED" });
  assert.equal(
    net.calls.length,
    prior,
    "Disconnected sessions must not dispatch.",
  );
  assert.equal(net.grants.length, 1, "Disconnected sessions must not refresh.");
});

test("OAuth cannot be bypassed by a static token or the old local journal", async (t) => {
  const net = network();
  t.mock.method(globalThis, "fetch", net.handler);
  const env = {
    ...base,
    OLX_CLIENT_ID: "123",
    OLX_CLIENT_SECRET: "fixture-client-secret",
    OLX_REDIRECT_URI: "https://qa.example.org/oauth/callback",
    OLX_VAULT_KEY: randomBytes(32).toString("base64url"),
  };
  const root = mkdtempSync(join(tmpdir(), "olx-old-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const config = readConfig(env);
  const scope = digest([
    "olx-pl",
    config.apiUrl,
    config.workspaceId,
    config.integrationId,
    config.accountId,
    env.OLX_SELLER_ID,
    env.OLX_CLIENT_ID,
    env.OLX_REDIRECT_URI,
  ]);
  const dir = join(root, scope);
  const old = openJournal({ dir, scope });
  old.put("tokens:" + scope, { data: "obsolete-session" });
  old.close();
  await assert.rejects(run(env, "doctor", root), { code: "NOT_CONNECTED" });
  for (const mode of ["login", "disconnect", "doctor", "preview", "orders"]) {
    await assert.rejects(
      run({ ...env, OLX_ACCESS_TOKEN: "static-olx-token" }, mode, root),
      /Remove OLX_ACCESS_TOKEN/,
    );
  }
  assert.deepEqual(
    net.calls,
    [],
    "Legacy credentials reached a seller endpoint.",
  );
  assert.deepEqual(net.grants, [], "Legacy grants must never be refreshed.");
  assert.match(
    readFileSync(join(dir, "journal.jsonl"), "utf8"),
    /obsolete-session/,
  );
});

function restartable(t) {
  const w = fixture();
  let journal = w.journal;
  t.after(() => {
    journal.close();
    rmSync(w.dir, { recursive: true, force: true });
  });
  const pilot = (store) =>
    createPilot({
      partner: w.partner,
      config: w.config,
      cmssy: w.cmssy,
      clock: w.clock,
      journal: store,
      profile,
      policy: {
        prices: "unit-grosz",
        importStatuses: ["ACCEPTED"],
        vatBySku: new Map([["CASE-1", 23]]),
      },
      available: (sku) => w.operator.onHand(sku),
      approveIncrease: () => false,
    });
  function restart() {
    journal.close();
    journal = openJournal({ dir: w.dir, scope: "fixture" });
    return { journal, worker: pilot(journal) };
  }
  return { w, pilot, restart };
}

test("an order imported just before a crash is replayed from disk without a second sale", async (t) => {
  const { w, pilot, restart } = restartable(t);
  await w.publish();
  w.buy();
  const cursor = w.journal.get("feed:orders");
  const dying = pilot({
    ...w.journal,
    put(key, entry) {
      if (key.startsWith("order:"))
        throw new Error("process died before the receipt");
      return w.journal.put(key, entry);
    },
  });
  await assert.rejects(dying.orders(since), /process died before the receipt/);
  assert.equal(
    w.operator.onHand(listing.sku),
    3,
    "Setup: the sale must already be booked in Cmssy when the worker dies.",
  );
  const next = restart();
  assert.equal(next.journal.get("order:" + orderId), undefined);
  assert.deepEqual(
    next.journal.get("feed:orders"),
    cursor,
    "The feed cursor moved past an order whose receipt was never written.",
  );
  assert.deepEqual(await next.worker.orders(since), {
    pages: 1,
    processed: 1,
    hasMore: false,
    review: 0,
  });
  assert.equal(
    w.operator.onHand(listing.sku),
    3,
    "The replayed order was booked a second time and stock dropped twice.",
  );
  assert.equal(next.journal.get("order:" + orderId).stage, "IMPORTED");
  const again = restart();
  assert.equal(
    again.worker.marketplace.binding("500").sku,
    "CASE-1",
    "The advert binding did not survive reopening the journal.",
  );
  await assert.rejects(
    again.worker.marketplace.sales(),
    /need reconciliation/,
    "A fresh process trusted reconciliation done by a previous one.",
  );
  assert.equal((await again.worker.orders(since)).processed, 0);
  assert.deepEqual(await again.worker.marketplace.sales(), [{ id: orderId }]);
  assert.equal((await again.worker.cycle(since)).paused, false);
  assert.equal(w.operator.onHand(listing.sku), 3);
  assert.equal(w.writes.length, 1);
});

test("a publish whose response was lost before a crash is adopted after restart, never re-posted", async (t) => {
  const { w, restart } = restartable(t);
  await w.worker.orders(since);
  w.operator.setOnHand(listing.sku, 2);
  const action = { type: "CREATE", offer: { ...listing, media: [] } };
  w.flags.loseResponse = true;
  await assert.rejects(
    w.worker.marketplace.apply("publish-once", action),
    /OLX unavailable/,
  );
  assert.equal(w.writes.length, 1);
  const next = restart();
  assert.equal(
    next.journal.get("write:publish-once").result,
    undefined,
    "Setup: the intent must be on disk without a receipt.",
  );
  const receipt = { namespace: "adverts", externalOfferId: "500" };
  assert.deepEqual(
    await next.worker.marketplace.apply("publish-once", action),
    receipt,
  );
  assert.equal(
    w.writes.length,
    1,
    "The restarted worker sent a second POST for an advert OLX already holds.",
  );
  assert.equal(w.rows.size, 1);
  await assert.rejects(
    next.worker.marketplace.apply("publish-once", {
      ...action,
      offer: { ...action.offer, title: "Other" },
    }),
    /Conflicting OLX command/,
  );
  const disk = openJournal({ dir: w.dir, scope: "fixture", readOnly: true });
  assert.deepEqual(disk.get("write:publish-once").result, receipt);
  assert.equal(disk.get("advert:500").sku, "CASE-1");
  assert.equal(
    disk.get("advert:500").externalId,
    w.rows.get("500").external_id,
  );
});

test("the CLI exits 1 with a safe one-line reason and prints nothing to stdout", () => {
  const cwd = fileURLToPath(new URL("..", import.meta.url));
  const cli = (mode, env) =>
    spawnSync(
      process.execPath,
      [
        "--import=data:text/javascript," +
          encodeURIComponent(
            "globalThis.fetch = async () => { throw Error('offline') }",
          ),
        "src/cli.mjs",
        mode,
      ],
      {
        cwd,
        env,
        encoding: "utf8",
        timeout: 20000,
      },
    );
  const valid = { ...base, OLX_ACCESS_TOKEN: "static-olx-token" };
  const cases = [
    ["publish", valid, "Unknown OLX command\n"],
    [
      "doctor",
      { ...valid, OLX_CLIENT_SECRET: "fixture-private-app-secret" },
      "Remove OLX_ACCESS_TOKEN before using OAuth\n",
    ],
    [
      "doctor",
      { ...valid, CMSSY_TOKEN: "ci_private-but-malformed" },
      "Set CMSSY_TOKEN to an integration key (ci_)\n",
    ],
    [
      "doctor",
      { ...valid, CMSSY_API_URL: "https://user:hunter2@cmssy.invalid/graphql" },
      "CMSSY_API_URL must not carry credentials\n",
    ],
  ];
  for (const [mode, env, message] of cases) {
    const result = cli(mode, env);
    assert.equal(result.stderr, message);
    assert.equal(result.stdout, "");
    assert.equal(
      result.status,
      1,
      "A refused command must fail the shell, or a scheduler reads it as success.",
    );
  }
});

test("lost import response recovers the sale through result after a restart", async (t) => {
  const { w, restart } = restartable(t);
  await w.publish();
  w.buy();
  const sales = w.cmssy.sales;
  const send = sales.import;
  const query = sales.result;
  const calls = [];
  sales.import = async (input) => {
    calls.push("import");
    await send(input);
    throw new Error("response dropped");
  };
  sales.result = async (input) => {
    calls.push("result");
    assert.equal(input.saleId, orderId);
    assert.deepEqual(input.source, { marketplace: "olx", account: "42" });
    assert.equal(input.offerSource, true);
    return query(input);
  };
  await assert.rejects(w.worker.orders(since), /response dropped/);
  const next = restart();
  assert.equal((await next.worker.orders(since)).review, 0);
  assert.deepEqual(calls, ["import", "result"]);
  assert.equal(next.journal.get("order:" + orderId).stage, "IMPORTED");
  assert.equal(w.operator.onHand(listing.sku), 3);
});

test("discover CLI resumes an inactive run from disk and sends no OLX data before consent", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "olx-discover-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const env = {
    ...base,
    OLX_ACCESS_TOKEN: "fixture",
    OLX_EXPECTED_ACTIVE: "1",
  };
  const work = {
    scanId: "d".repeat(24),
    accountId,
    pass: 1,
    nextSequence: 0,
    cursor: null,
    status: "SCANNING",
    sessionRemaining: 20000,
    retryAt: null,
    consentExpiresAt: new Date(Date.now() + 86400000).toISOString(),
  };
  const offsets = [];
  let consent = false;
  let submits = 0;
  let olxCalls = 0;
  t.mock.method(globalThis, "fetch", async (url, init) => {
    const u = new URL(url);
    assert.equal(init.redirect, "error");
    if (u.origin === "https://cmssy.invalid") {
      const { query, variables } = JSON.parse(init.body);
      if (query.includes("discoveryWork")) {
        assert.deepEqual(variables.source, {
          marketplace: "olx",
          account: "42",
        });
        return Response.json({
          data: { listing: { discoveryWork: consent ? work : null } },
        });
      }
      assert.match(query, /submitDiscoveryPage/);
      assert.equal(variables.declaredTotal, 1);
      assert.equal(variables.offers[0].externalOfferId, "21");
      submits++;
      return Response.json({
        data: {
          listing: {
            submitDiscoveryPage: {
              ...work,
              nextSequence: 1,
              cursor: variables.nextCursor,
              sessionRemaining: 0,
              retryAt: new Date(Date.now() + 60000).toISOString(),
            },
          },
        },
      });
    }
    assert.equal(u.origin, "https://www.olx.pl");
    assert.equal(init.method, "GET");
    olxCalls++;
    if (u.pathname.endsWith("/me")) return Response.json({ data: { id: 42 } });
    const offset = Number(u.searchParams.get("offset"));
    offsets.push(offset);
    return Response.json({
      data: [
        {
          id: offset + 1,
          title: "Cover",
          status: offset === 20 ? "active" : "removed_by_user",
        },
      ],
    });
  });
  await assert.rejects(
    run({ ...env, OLX_EXPECTED_ACTIVE: "" }, "discover", root),
    /OLX_EXPECTED_ACTIVE/,
  );
  assert.equal((await run(env, "discover", root)).status, "IDLE");
  assert.equal(olxCalls, 0);
  consent = true;
  assert.equal((await run(env, "discover", root)).status, "CONTINUE");
  assert.equal(offsets.length, 20);
  assert.equal(submits, 0);
  assert.equal((await run(env, "discover", root)).status, "WAITING");
  assert.deepEqual(
    offsets,
    Array.from({ length: 21 }, (_, i) => i),
  );
  assert.equal(olxCalls, 42);
  assert.equal(submits, 1);
});

for (const event of [
  "disconnect after page",
  "throttle",
  "disconnect at profile",
  "disconnect at adverts",
  "expiry at refresh",
])
  test("OAuth discovery " + event, async (t) => {
    const { env, root } = await expiredSession(t);
    const input = { ...env, OLX_EXPECTED_ACTIVE: "2" };
    const limited = event === "throttle";
    let clock = Date.now(),
      submissions = 0;
    t.mock.method(Date, "now", () => clock);
    let consent = false,
      verified = 0,
      grants = 0,
      ads = 0,
      deferred = 0;
    let work = {
      scanId: "f".repeat(24),
      accountId,
      pass: 1,
      nextSequence: 0,
      cursor: null,
      status: "SCANNING",
      sessionRemaining: 20000,
      retryAt: null,
      consentExpiresAt: new Date(Date.now() + 60000).toISOString(),
    };
    t.mock.method(globalThis, "fetch", async (url, init) => {
      const u = new URL(url);
      if (u.origin === "https://cmssy.invalid") {
        const { query, variables } = JSON.parse(init.body);
        if (query.includes("discoveryWork"))
          return Response.json({
            data: { listing: { discoveryWork: consent ? work : null } },
          });
        if (query.includes("deferDiscovery")) {
          deferred++;
          const delay = Date.parse(variables.retryAt) - Date.now();
          assert.ok(delay >= 110000 && delay <= 120000);
          work = { ...work, retryAt: variables.retryAt };
          return Response.json({
            data: { listing: { deferDiscovery: work } },
          });
        }
        assert.match(query, /submitDiscoveryPage/);
        submissions++;
        work = {
          ...work,
          nextSequence: 1,
          cursor: variables.nextCursor,
          sessionRemaining: 19999,
        };
        await run(env, "disconnect", root);
        return Response.json({
          data: { listing: { submitDiscoveryPage: work } },
        });
      }
      if (String(url) === TOKEN_URL) {
        grants++;
        if (event === "expiry at refresh") clock += 61000;
        return Response.json({
          access_token: "access-example",
          refresh_token: "refresh-example",
          token_type: "bearer",
          expires_in: 3600,
        });
      }
      assert.equal(init.method, "GET");
      if (u.pathname.endsWith("/me")) {
        verified++;
        if (event === "disconnect at profile" && verified === 2)
          await run(env, "disconnect", root);
        if (limited)
          return new Response("sensitive", {
            status: 429,
            headers: { "retry-after": "120" },
          });
        return Response.json({ data: { id: 42 } });
      }
      ads++;
      if (event === "disconnect at adverts") await run(env, "disconnect", root);
      return Response.json({
        data: [{ id: ads, title: "Cover", status: "active" }],
      });
    });
    assert.equal((await run(input, "discover", root)).status, "IDLE");
    assert.equal(grants + ads + verified, 0);
    consent = true;
    if (limited) {
      assert.equal((await run(input, "discover", root)).status, "WAITING");
      assert.equal((await run(input, "discover", root)).status, "WAITING");
      assert.deepEqual([deferred, verified, ads], [1, 1, 0]);
    } else if (event === "expiry at refresh") {
      await assert.rejects(run(input, "discover", root));
      assert.deepEqual([verified, ads, submissions], [0, 0, 0]);
    } else if (event.startsWith("disconnect at")) {
      await assert.rejects(run(input, "discover", root), {
        code: "SUPERSEDED",
      });
      assert.equal(ads, event === "disconnect at adverts" ? 1 : 0);
      assert.equal(submissions, 0);
    } else {
      await assert.rejects(run(input, "discover", root), {
        code: "NOT_CONNECTED",
      });
      assert.equal(ads, 1);
    }
    assert.equal(grants, 1);
  });
