// @ts-check
import { test } from "node:test";
import assert from "node:assert/strict";
import { createCommerceApi } from "@cmssy/core/commerce";
import { discoveryPort } from "../../channel-connector/src/discovery-wire.mjs";

const source = { marketplace: "olx", account: "42" };
const WORK = {
  accountId: "a1",
  scanId: "s1",
  pass: 1,
  nextSequence: 3,
  cursor: "c2",
  status: "SCANNING",
  sessionRemaining: 19000,
  retryAt: null,
  consentExpiresAt: "2027-02-01T00:00:00Z",
};

/** Real SDK, fake transport; `reply` maps a request body to a response. */
function harness(/** @type {(body: any) => Response} */ reply) {
  /** @type {any[]} */ const calls = [];
  const sdk = createCommerceApi({
    apiUrl: "https://offline.invalid/graphql",
    token: "fixture",
    retry: "interactive",
    fetch: async (_, init) => {
      const body = JSON.parse(String(init?.body));
      calls.push(body);
      return reply(body);
    },
  });
  return { port: discoveryPort(sdk), calls };
}
const ok = (/** @type {any} */ data) => Response.json({ data });

test("work returns server work exactly, or null", async () => {
  const a = harness(() => ok({ listing: { discoveryWork: WORK } }));
  assert.deepEqual(await a.port.work(source), WORK);
  assert.match(a.calls[0].query, /discoveryWork\(source:\s*\$source\)/);
  assert.deepEqual(a.calls[0].variables, { source });
  assert.match(a.calls[0].query, /consentExpiresAt/);
  const b = harness(() => ok({ listing: { discoveryWork: null } }));
  assert.equal(await b.port.work(source), null);
});

test("submit sends only page fields and returns work", async () => {
  const { port, calls } = harness(() =>
    ok({ listing: { submitDiscoveryPage: WORK } }),
  );
  const page = {
    scanId: "s1",
    pass: 1,
    sequence: 3,
    cursor: "c2",
    nextCursor: "c3",
    declaredTotal: 50000,
    final: false,
    offers: [{ id: "o1" }],
    extra: "x",
  };
  assert.deepEqual(await port.submit(page), WORK);
  const { query, variables } = calls[0];
  assert.match(query, /submitDiscoveryPage/);
  assert.deepEqual(variables, {
    scanId: "s1",
    pass: 1,
    sequence: 3,
    cursor: "c2",
    nextCursor: "c3",
    declaredTotal: 50000,
    final: false,
    offers: [{ id: "o1" }],
  });
});

test("defer sends scan and time", async () => {
  const { port, calls } = harness(() =>
    ok({ listing: { deferDiscovery: { ...WORK, status: "DEFERRED" } } }),
  );
  assert.equal(
    (await port.defer("s1", "2027-01-02T00:00:00Z")).status,
    "DEFERRED",
  );
  assert.match(calls[0].query, /deferDiscovery/);
  assert.deepEqual(calls[0].variables, {
    scanId: "s1",
    retryAt: "2027-01-02T00:00:00Z",
  });
});

test("malformed envelopes are rejected, never coerced", async () => {
  for (const data of [
    {},
    { listing: null },
    { listing: {} },
    { listing: { discoveryWork: "x" } },
    { listing: { discoveryWork: { scanId: 1 } } },
  ])
    await assert.rejects(harness(() => ok(data)).port.work(source), TypeError);
  await assert.rejects(
    harness(() => ok({ listing: { submitDiscoveryPage: null } })).port.submit({
      scanId: "s1",
    }),
    TypeError,
  );
  await assert.rejects(
    harness(() => ok({ listing: { deferDiscovery: null } })).port.defer(
      "s1",
      "t",
    ),
    TypeError,
  );
  await assert.rejects(harness(() => ok({})).port.submit(null), TypeError);
});

test("errors propagate and mutations are sent once", async () => {
  const gql = harness(() => Response.json({ errors: [{ message: "boom" }] }));
  await assert.rejects(gql.port.submit({ scanId: "s1" }), /boom/);
  assert.equal(gql.calls.length, 1);
  const down = harness(
    () => new Response("no", { status: 503, headers: { "retry-after": "0" } }),
  );
  await assert.rejects(down.port.defer("s1", "t"));
  assert.equal(down.calls.length, 1);
  const net = harness(() => {
    throw new TypeError("offline");
  });
  await assert.rejects(net.port.submit({ scanId: "s1" }));
  assert.equal(net.calls.length, 1);
});
