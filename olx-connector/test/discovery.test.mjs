// @ts-check
import { test } from "node:test";
import assert from "node:assert/strict";
import { createOlxReader } from "../src/olx.mjs";
import { discover } from "../src/discovery.mjs";

const accountId = "1".repeat(24);
const scanId = "2".repeat(24);
const time = Date.parse("2026-03-01T10:00:00Z");
const base = {
  scanId,
  accountId,
  pass: 1,
  nextSequence: 0,
  cursor: null,
  status: "SCANNING",
  sessionRemaining: 20000,
  retryAt: null,
  consentExpiresAt: new Date(time + 86400000).toISOString(),
};
const ad = { id: 700, title: "Test", status: "active" };

/** @param {{ work?: () => unknown, seller?: number, data?: () => unknown, limited?: boolean }} [options] */
function shop({
  work = () => base,
  seller = 42,
  data = () => [ad],
  limited = false,
} = {}) {
  const calls = [],
    sent = [],
    waits = [];
  const reader = createOlxReader({
    token: "fixture",
    sellerId: "42",
    transport: async (url, init) => {
      assert.equal(init.method, "GET");
      calls.push(url);
      if (url.endsWith("/me")) return Response.json({ data: { id: seller } });
      if (limited)
        return new Response(null, {
          status: 429,
          headers: { "Retry-After": "120" },
        });
      return Response.json({ data: data() });
    },
  });
  const port = {
    work: (source) => {
      assert.deepEqual(source, { marketplace: "olx", account: "42" });
      return work();
    },
    defer: (id, retryAt) => {
      waits.push({ id, retryAt });
      return { ...base, retryAt };
    },
    submit: (page) => {
      sent.push(page);
      if (page.final) return { ...base, status: "VERIFYING", pass: 2 };
      return {
        ...base,
        nextSequence: 1,
        cursor: page.nextCursor,
        sessionRemaining: 19999,
      };
    },
  };
  return {
    calls,
    sent,
    waits,
    run: (options = {}) =>
      discover({
        port,
        reader,
        accountId,
        expectedActive: 1,
        maxPages: 1,
        now: () => time,
        ...options,
      }),
  };
}

test("no provider read for absent consent, closed work, or exhausted session", async () => {
  for (const [work, status] of [
    [null, "IDLE"],
    [{ ...base, status: "BLOCKED", sessionRemaining: 0 }, "BLOCKED"],
    [{ ...base, status: "COMPLETE", sessionRemaining: 0 }, "COMPLETE"],
    [
      {
        ...base,
        sessionRemaining: 0,
        retryAt: new Date(time + 1000).toISOString(),
      },
      "WAITING",
    ],
  ]) {
    const s = shop({ work: () => work });
    assert.equal((await s.run()).status, status);
    assert.deepEqual(s.calls, []);
  }
});

test("wrong key, absent source check, stale work or missing count cannot read OLX", async () => {
  for (const extra of [
    { accountId: "3".repeat(24) },
    { scanId: "bad" },
    { pass: 0 },
    { status: "unknown" },
    { consentExpiresAt: new Date(time).toISOString() },
    { consentExpiresAt: "bad" },
    { sessionRemaining: 0 },
    { sessionRemaining: 20001 },
    { retryAt: "bad" },
    { nextSequence: 1 },
    { cursor: "50" },
    { cursor: "untrusted", nextSequence: 1 },
  ]) {
    const s = shop({ work: () => ({ ...base, ...extra }) });
    await assert.rejects(s.run());
    assert.deepEqual(s.calls, []);
  }
  const denied = shop({
    work: () => {
      throw new Error("FORBIDDEN");
    },
  });
  await assert.rejects(denied.run(), /FORBIDDEN/);
  assert.deepEqual(denied.calls, []);
  const s = shop();
  for (const expectedActive of [null, undefined, -1, 1.5, "1", 250001])
    await assert.rejects(s.run({ expectedActive }));
  assert.deepEqual(s.calls, []);
});

test("mismatched seller stops before adverts", async () => {
  const s = shop({ seller: 99 });
  await assert.rejects(s.run(), /mismatch/);
  assert.equal(s.calls.length, 1);
  assert.equal(s.sent.length, 0);
});

test("provider throttle persists a wait without advancing", async () => {
  const s = shop({ limited: true });
  assert.equal((await s.run()).status, "WAITING");
  assert.deepEqual(s.waits, [
    { id: scanId, retryAt: new Date(time + 120000).toISOString() },
  ]);
  assert.equal(s.sent.length, 0);
});

test("short page never implies EOF and a checkpoint is scoped to the scan", async () => {
  const s = shop();
  assert.equal((await s.run()).status, "CONTINUE");
  const [page] = s.sent;
  assert.equal(page.final, false);
  assert.equal(page.declaredTotal, 1);
  assert.equal(page.offers.length, 1);
  for (const extra of [
    { scanId: "a".repeat(24) },
    { pass: 2 },
    { nextSequence: 2 },
  ]) {
    const wrong = shop({
      work: () => ({
        ...base,
        cursor: page.nextCursor,
        nextSequence: 1,
        ...extra,
      }),
    });
    await assert.rejects(wrong.run());
    assert.deepEqual(wrong.calls, []);
  }
});

test("provider truncation reports the independent count, never an inferred count", async () => {
  const s = shop({ data: () => [] });
  await s.run({ expectedActive: 20001 });
  assert.equal(s.sent[0].final, true);
  assert.equal(s.sent[0].declaredTotal, 20001);
  assert.deepEqual(s.sent[0].offers, []);
});

test("rejects malformed or repeated ads, unknown status, and provider overrun", async () => {
  for (const data of [
    [ad, ad],
    [{ ...ad, status: "bad" }],
    [{ ...ad, id: 0 }],
    Array.from({ length: 51 }, (_, i) => ({ ...ad, id: i + 1 })),
    null,
  ]) {
    const s = shop({ data: () => data });
    await assert.rejects(s.run());
    assert.equal(s.sent.length, 0);
  }
});

test("inactive-only spans respect the provider read budget across restarts without fabricating a submission", async () => {
  const values = new Map();
  const journal = {
    get: (key) => values.get(key),
    put: (key, value) => values.set(key, value),
  };
  const reads = [];
  const reader = createOlxReader({
    token: "fixture",
    sellerId: "42",
    transport: async (url) => {
      if (url.endsWith("/me")) return Response.json({ data: { id: 42 } });
      const offset = Number(new URL(url).searchParams.get("offset"));
      reads.push(offset);
      return Response.json({
        data: [
          {
            ...ad,
            id: offset + 1,
            status: offset === 2 ? "active" : "outdated",
          },
        ],
      });
    },
  });
  const first = shop();
  assert.equal(
    (await first.run({ reader, journal, maxPages: 2 })).status,
    "CONTINUE",
  );
  assert.deepEqual(reads, [0, 1]);
  assert.deepEqual(first.sent, []);
  const other = shop({ work: () => ({ ...base, scanId: "b".repeat(24) }) });
  await other.run({
    reader,
    journal: { get: journal.get, put: () => {} },
    maxPages: 1,
  });
  assert.deepEqual(reads, [0, 1, 0]);
  const second = shop();
  await second.run({ reader, journal });
  assert.deepEqual(reads, [0, 1, 0, 2]);
  assert.equal(second.sent[0].offers[0].externalOfferId, "3");
});

test("no-journal callers cannot loop on inactive pages after an acknowledged offer", async () => {
  const first = shop();
  await first.run();
  const next = shop({
    work: () => ({
      ...base,
      nextSequence: 1,
      cursor: first.sent[0].nextCursor,
    }),
    data: () => [{ ...ad, status: "outdated" }],
  });
  await assert.rejects(next.run({ maxPages: 2 }), /journal/);
  assert.equal(next.sent.length, 0);
  assert.equal(next.calls.length, 4);
});

test("cannot report a replacement scan as success in the same run", async () => {
  let n = 0;
  const s = shop({
    work: () =>
      n++ ? { ...base, scanId: "c".repeat(24), status: "COMPLETE" } : base,
  });
  await assert.rejects(s.run({ maxPages: 2 }), /discovery state/);
  assert.equal(s.sent.length, 1);
});

test("late throttle sealing the scan returns BLOCKED even with null retryAt", async () => {
  const port = {
    work: () => base,
    defer: () => ({
      ...base,
      sessionRemaining: 0,
      status: "BLOCKED",
      retryAt: null,
    }),
  };
  assert.deepEqual(await shop({ limited: true }).run({ port }), {
    status: "BLOCKED",
  });
});

test("one remaining slot does not force single-row reads; resume at first unconsumed offer", async () => {
  const read = [];
  const data = Array.from({ length: 52 }, (_, i) => ({
    ...ad,
    id: i + 1,
    status: i < 50 ? "removed_by_user" : "active",
  }));
  const reader = createOlxReader({
    token: "fixture",
    sellerId: "42",
    transport: async (url) => {
      if (url.endsWith("/me")) return Response.json({ data: { id: 42 } });
      const params = new URL(url).searchParams;
      const offset = Number(params.get("offset")),
        limit = Number(params.get("limit"));
      read.push([offset, limit]);
      return Response.json({ data: data.slice(offset, offset + limit) });
    },
  });
  const first = shop({ work: () => ({ ...base, sessionRemaining: 1 }) });
  await first.run({ reader, maxPages: 2, expectedActive: 2 });
  assert.deepEqual(read, [
    [0, 50],
    [50, 50],
  ]);
  assert.deepEqual(
    first.sent[0].offers.map((o) => o.externalOfferId),
    ["51"],
  );
  const next = shop({
    work: () => ({
      ...base,
      nextSequence: 1,
      cursor: first.sent[0].nextCursor,
    }),
  });
  await next.run({
    reader,
    expectedActive: 2,
    port: {
      work: () => ({
        ...base,
        nextSequence: 1,
        cursor: first.sent[0].nextCursor,
      }),
      submit: (page) => {
        assert.deepEqual(
          page.offers.map((o) => o.externalOfferId),
          ["52"],
        );
        return { ...base, nextSequence: 2, cursor: page.nextCursor };
      },
    },
  });
  assert.deepEqual(read.at(-1), [51, 50]);
});

test("consent expiring during seller verification stops before adverts", async () => {
  let t = time,
    calls = 0;
  const reader = createOlxReader({
    token: "fixture",
    sellerId: "42",
    transport: async () => {
      calls++;
      t += 86400000;
      return Response.json({ data: { id: 42 } });
    },
  });
  const s = shop();
  await assert.rejects(s.run({ reader, now: () => t }), /discovery state/);
  assert.equal(calls, 1);
  assert.equal(s.sent.length, 0);
});

test("failed defer preserves the seller cooldown locally, including delays beyond one day", async () => {
  const values = new Map();
  const journal = {
    get: (key) => values.get(key),
    put: (key, value) => values.set(key, value),
  };
  let calls = 0;
  const reader = createOlxReader({
    token: "fixture",
    sellerId: "42",
    transport: async () => {
      calls++;
      return new Response(null, {
        status: 429,
        headers: { "retry-after": "90000" },
      });
    },
  });
  const port = {
    work: () => base,
    defer: (_, at) => {
      assert.equal(at, new Date(time + 86400000).toISOString());
      throw new Error("offline");
    },
  };
  await assert.rejects(shop().run({ reader, journal, port }), /offline/);
  const retry = await shop().run({ reader, journal });
  assert.deepEqual(retry, {
    status: "WAITING",
    retryAt: new Date(time + 90000000).toISOString(),
  });
  assert.equal(calls, 1);
});

test("stale server work after an acknowledgement cannot replay the prior sequence", async () => {
  const s = shop();
  await assert.rejects(s.run({ maxPages: 2 }), /discovery state/);
  assert.equal(s.sent.length, 1);
  assert.equal(s.calls.length, 2);
});

test("a direct reader cannot silently drop a map at the pass boundary", async () => {
  const values = new Map();
  const journal = {
    get: (key) => values.get(key),
    put: (key, value) => values.set(key, value),
  };
  const page = shop();
  await page.run({ journal, loadSkuMap: () => ({ pin: "c".repeat(64), lookup: () => "CASE" }) });
  const next = shop({ work: () => ({ ...base, pass: 2, status: "VERIFYING" }) });
  await assert.rejects(next.run({ journal }), /SKU map/);
  await assert.rejects(next.run(), /persistent journal/);
  assert.deepEqual(next.calls, []);
});

test("an unacknowledged empty pass cannot authorize a stale host to resume", async () => {
  const values = new Map();
  const journal = {
    get: (key) => values.get(key),
    put: (key, value) => values.set(key, value),
  };
  const page = shop({ data: () => [] });
  const port = {
    work: () => base,
    submit: () => { throw new Error("offline"); },
  };
  await assert.rejects(page.run({ journal, port }), /offline/);
  const next = shop({ work: () => ({ ...base, pass: 2, status: "VERIFYING" }) });
  await assert.rejects(next.run({ journal }), /discovery journal/);
  assert.deepEqual(next.calls, []);

  // Acknowledged empty passes can advance.
  const empty = shop({ data: () => [] });
  assert.equal((await empty.run({ journal })).status, "CONTINUE");
  const waiting = shop({ work: () => ({ ...base, pass: 2, status: "VERIFYING" }), limited: true });
  assert.equal((await waiting.run({ journal })).status, "WAITING");
});
