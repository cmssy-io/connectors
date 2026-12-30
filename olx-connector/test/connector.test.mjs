// @ts-check
import test from "node:test";
import assert from "node:assert/strict";
import { inspect } from "../src/connector.mjs";
const accountId = "b".repeat(24);
const env = {
  CMSSY_ACCOUNT_ID: accountId,
  CMSSY_API_URL: "https://cmssy.invalid/graphql",
  CMSSY_TOKEN:
    "ci_" + "a".repeat(24) + "_" + "c".repeat(24) + "_" + "x".repeat(43),
  OLX_SELLER_ID: "42",
  OLX_ACCESS_TOKEN: "fixture",
};

function fixture({ assigned = accountId, contractVersion = 1 } = {}) {
  const calls = [];
  async function transport(url, init) {
    const target = new URL(url);
    assert.equal(init.redirect, "error");
    if (target.origin === "https://www.olx.pl") {
      assert.equal(init.method, "GET");
      assert.equal(init.headers.Authorization, "Bearer fixture");
      assert.equal(init.headers.Version, "2.0");
      calls.push(target.pathname);
      if (target.pathname === "/api/partner/users/me")
        return Response.json({ id: 42 });
      if (target.pathname === "/api/partner/adverts")
        return Response.json({ data: [] });
      throw new Error("unexpected OLX path");
    }
    assert.equal(target.href, env.CMSSY_API_URL);
    assert.equal(
      new Headers(init.headers).get("authorization"),
      "Bearer " + env.CMSSY_TOKEN,
    );
    const { query, variables } = JSON.parse(init.body);
    assert.match(query, /^\s*query /);
    if (query.includes("CommerceSaleCheck")) {
      calls.push("check");
      assert.deepEqual(variables.document.source, {
        marketplace: "olx",
        account: "42",
      });
      return Response.json({
        data: { salesImport: { check: { accountId: assigned } } },
      });
    }
    assert.match(query, /CommerceListingCapabilitiesGet/);
    assert.deepEqual(variables, { accountId });
    calls.push("caps");
    return Response.json({
      data: { listing: { effectiveCapabilities: { contractVersion } } },
    });
  }
  return { transport, calls };
}
test("doctor uses real SDK query documents and keeps credentials separate", async () => {
  const { calls, transport } = fixture();
  assert.deepEqual(await inspect(env, false, transport), {
    sellerVerified: true,
    accountVerified: true,
    contractVersion: 1,
  });
  assert.deepEqual(calls, ["/api/partner/users/me", "check", "caps"]);
});
test("preview reads adverts only after assignment and contract checks", async () => {
  const { calls, transport } = fixture();
  assert.deepEqual(await inspect(env, true, transport), {
    active: 0,
    skipped: 0,
    withoutFixedPrice: 0,
    sample: [],
  });
  assert.deepEqual(calls, [
    "/api/partner/users/me",
    "check",
    "caps",
    "/api/partner/users/me",
    "/api/partner/adverts",
    "/api/partner/users/me",
    "/api/partner/adverts",
  ]);
});
test("wrong account or version stops before reading any adverts", async () => {
  for (const failure of [
    { assigned: "e".repeat(24) },
    { contractVersion: 2 },
  ]) {
    const { calls, transport } = fixture(failure);
    await assert.rejects(
      inspect(env, true, transport),
      /identity does not match|Incompatible Cmssy/,
    );
    assert.deepEqual(
      calls,
      failure.assigned
        ? ["/api/partner/users/me", "check"]
        : ["/api/partner/users/me", "check", "caps"],
    );
  }
});
test("moving pages cannot silently drop an active advert between scans", async () => {
  const { transport } = fixture();
  let reads = 0;
  const changing = async (url, init) => {
    if (String(url).includes("/adverts?") && ++reads === 1)
      return Response.json({
        data: [{ id: 12, status: "active", title: "QA" }],
      });
    return transport(url, init);
  };
  await assert.rejects(inspect(env, true, changing), /catalog changed/);
});
test("read-only order preview never submits sales or returns buyer details", async () => {
  const { transport } = fixture();
  const id = "e3fc9521-4fa7-40b9-bc0c-84358b1f5598";
  const since = "2026-01-02T00:00:00Z";
  const sample = async (url, init) => {
    const path = new URL(url).pathname;
    if (path.includes("/status/orders"))
      return Response.json({ data: [id], nextCursor: "next", hasMore: true });
    if (path.endsWith("/orders/" + id))
      return Response.json({
        id,
        status: "PAYOUT_BLOCKED",
        created_at: since,
        updated_at: since,
        buyer_invoice: { name: "PRIVATE" },
      });
    return transport(url, init);
  };
  assert.deepEqual(
    await inspect({ ...env, OLX_SINCE: since }, false, sample, true),
    { pages: 1, processed: 1, hasMore: true, statuses: { PAYOUT_BLOCKED: 1 } },
  );
});
