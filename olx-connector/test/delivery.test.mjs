// @ts-check
import test from "node:test";
import assert from "node:assert/strict";
import { createBody } from "../src/adverts.mjs";
import { discoveryOffer } from "../src/discovery-offer.mjs";
import { fixture, listing, profile, since } from "../src/fixture.mjs";
import { createPilotPartner, OlxRateLimit } from "../src/olx.mjs";

const settings = {
  categories: [123],
  price: { currency_constraint: [{ currency: "PLN", min: 100, max: 9000 }] },
  shipping: [
    {
      id: "A",
      parcel_options: [
        {
          id: "small",
          label: "S",
          weight: 5000,
          dimension: { x: 80, y: 600, z: 300 },
        },
      ],
    },
    {
      id: "B",
      parcel_options: [
        {
          id: "other",
          label: "S",
          weight: 3000,
          dimension: { x: 90, y: 500, z: 300 },
        },
        {
          id: "medium",
          label: "M",
          weight: 7000,
          dimension: { x: 150, y: 600, z: 400 },
        },
      ],
    },
  ],
};

async function setup(t, count = 1) {
  const w = fixture({ listingsOnly: true });
  t.after(w.close);
  await w.worker.cycle(since);
  w.operator.requestSchema("123");
  await w.worker.cycle(since);
  const parcels = [];
  for (let i = 0; i < count; i++) {
    const id = 701 + i;
    const row = {
      ...createBody({ ...listing, media: [] }, profile, "reference-" + id, 5),
      id,
      status: "active",
      delivery_change_allowed: true,
    };
    if (i !== 3) {
      delete row.ad_delivery;
      delete row.quantity;
    }
    if (i === 4) row.category_id = 124;
    if (i === 5 && count === 7)
      row.ad_delivery = { delivery_package_ids: null };
    w.rows.set(String(id), row);
    const target = {
      ...w.config,
      sellerId: "42",
      listingId: w.operator.createListing(listing),
      externalOfferId: String(id),
      sku: listing.sku,
      fingerprint: discoveryOffer(row, since).fingerprint,
      assignmentRevision: 1,
    };
    const { approval } = await w.worker.previewExisting(target);
    await w.worker.attachExisting(target, approval);
    parcels.push({
      externalOfferId: String(id),
      approval,
      weight: 3000,
      dimension: { x: 80, y: 500, z: 300 },
    });
  }
  const calls = [];
  const mock = {
    settings: structuredClone(settings),
    seller: 42,
    limit: 50,
    fault: (_path) => null,
  };
  w.partner.request = createPilotPartner({
    token: "fixture",
    sellerId: "42",
    transport: async (url, init) => {
      assert.equal(init.method, "GET");
      const u = new URL(url);
      assert.equal(u.origin, "https://olx.invalid");
      const path = u.pathname.split("/partner/")[1] + u.search;
      calls.push(path);
      const injected = mock.fault(path);
      if (injected) return injected;
      if (path === "users/me")
        return Response.json({ data: { id: mock.seller } });
      if (path === "delivery/settings") return Response.json(mock.settings);
      assert.match(path, /^adverts\?offset=\d+&limit=50$/);
      const offset = Number(u.searchParams.get("offset"));
      return Response.json({
        data: [...w.rows.values()].slice(offset, offset + mock.limit),
      });
    },
  }).request;
  const input = {
    assignmentRevision: 1,
    packageIds: ["small", "other"],
    parcels,
    priceUnit: "grosz",
  };
  return {
    w,
    calls,
    input,
    mock,
    start: () => w.worker.previewDelivery(input),
  };
}

test("classifies attached adverts against all carriers without sending edits or returning seller fields", async (t) => {
  const { w, calls, input, start } = await setup(t, 10);
  input.parcels[1].weight++;
  input.parcels[2].dimension.y++;
  w.rows.get("704").quantity = 0;
  w.rows.get("706").price.value = 90.01;
  w.rows.get("707").price.value = 0.99;
  w.rows.get("708").title = "private edit";
  w.rows.get("709").status = "removed_by_user";
  w.rows.delete("710");
  input.parcels.reverse();
  const before = structuredClone(w.journal.entries());
  const progress = await start();
  assert.deepEqual(await progress.nextPage(), {
    done: false,
    checked: 9,
    total: 10,
  });
  const codes = [
    "MATCH",
    "WEIGHT",
    "DIMENSIONS",
    "ALREADY_ENABLED",
    "CATEGORY",
    "PRICE",
    "PRICE",
    "REVIEW",
    "INACTIVE",
    "NOT_FOUND",
  ];
  assert.deepEqual(await progress.nextPage(), {
    done: true,
    checked: 9,
    total: 10,
    costMinor: null,
    counts: {
      MATCH: 1,
      WEIGHT: 1,
      DIMENSIONS: 1,
      ALREADY_ENABLED: 1,
      CATEGORY: 1,
      PRICE: 2,
      REVIEW: 1,
      INACTIVE: 1,
      NOT_FOUND: 1,
    },
    items: codes
      .map((code, i) => ({ externalOfferId: String(701 + i), code }))
      .reverse(),
  });
  await assert.rejects(progress.nextPage(), /delivery preview/);
  assert.deepEqual(calls, [
    "users/me",
    "delivery/settings",
    "users/me",
    "adverts?offset=0&limit=50",
    "users/me",
    "adverts?offset=9&limit=50",
    "users/me",
    "delivery/settings",
  ]);
  assert.deepEqual(w.journal.entries(), before);
  assert.deepEqual(w.writes, []);
});

test("rejects foreign approvals, mixed sizes, duplicate packages, ambiguous PLN and unconfirmed price units", async (t) => {
  const { input, start, calls, mock, w } = await setup(t);
  for (const change of [
    { priceUnit: null },
    { assignmentRevision: 2 },
    { parcels: [...input.parcels, ...input.parcels] },
    { parcels: [{ ...input.parcels[0], approval: "wrong" }] },
    { packageIds: ["small", "small"] },
  ]) {
    await assert.rejects(
      w.worker.previewDelivery({ ...input, ...change }),
      /delivery preview/,
    );
  }
  assert.deepEqual(calls, []);
  for (const packageIds of [["small", "medium"], ["missing"]])
    await assert.rejects(
      w.worker.previewDelivery({ ...input, packageIds }),
      /delivery preview/,
    );
  mock.settings.price.currency_constraint.push({
    currency: "PLN",
    min: 1,
    max: 50,
  });
  await assert.rejects(start(), /delivery preview/);
  assert.deepEqual(
    calls,
    Array(3).fill(["users/me", "delivery/settings"]).flat(),
  );
});

test("losing the assignment while reading a page stops the preview before the final settings call", async (t) => {
  const { w, start, mock, calls } = await setup(t, 2);
  mock.limit = 1;
  const session = await start();
  mock.fault = (path) => {
    if (path.startsWith("adverts?"))
      w.cmssy.listings.effectiveCapabilities = async () => ({
        status: "READY",
        assignmentRevision: 2,
      });
    return null;
  };
  await assert.rejects(session.nextPage(), /handoff changed/);
  assert.deepEqual(calls, [
    "users/me",
    "delivery/settings",
    "users/me",
    "adverts?offset=0&limit=50",
  ]);
});

test("retry after throttling at final validation only reads the uncommitted page again", async (t) => {
  const { mock, start, calls } = await setup(t, 2);
  mock.limit = 1;
  const session = await start();
  assert.deepEqual(await session.nextPage(), {
    done: false,
    checked: 1,
    total: 2,
  });
  mock.fault = (path) =>
    path === "delivery/settings"
      ? new Response(null, { status: 429, headers: { "retry-after": "20" } })
      : null;
  await assert.rejects(
    session.nextPage(),
    (e) => e instanceof OlxRateLimit && e.retryAfter === "20",
  );
  mock.fault = () => null;
  const result = await session.nextPage();
  assert.equal(calls.filter((s) => s === "delivery/settings").length, 3);
  assert.deepEqual(result.items, [
    { externalOfferId: "701", code: "MATCH" },
    { externalOfferId: "702", code: "MATCH" },
  ]);
  assert.deepEqual(
    calls.filter((s) => s.startsWith("adverts?")),
    [
      "adverts?offset=0&limit=50",
      "adverts?offset=1&limit=50",
      "adverts?offset=1&limit=50",
    ],
  );
});

test("withholds the result for seller, policy or content drift between pages", async (t) => {
  const { w, start, mock } = await setup(t, 2);
  mock.limit = 1;
  const session = await start();
  await session.nextPage();
  mock.seller = 43;
  await assert.rejects(session.nextPage(), /seller mismatch/);
  mock.seller = 42;
  mock.settings.price.currency_constraint[0].min = 999;
  await assert.rejects(session.nextPage(), /delivery preview/);
  mock.settings.price.currency_constraint[0].min = 100;
  const link = w.journal.get("advert:701");
  w.journal.put("advert:701", { ...link, content: "changed" });
  await assert.rejects(session.nextPage(), /delivery preview/);
});

test("rejects repeated IDs across pages, unresolved writes and revoked approvals", async (t) => {
  const { w, start, mock, calls } = await setup(t, 2);
  mock.limit = 1;
  const session = await start();
  await session.nextPage();
  mock.fault = (path) =>
    path.startsWith("adverts?")
      ? Response.json({ data: [w.rows.get("701")] })
      : null;
  await assert.rejects(session.nextPage(), /delivery preview/);
  assert.equal(calls.filter((s) => s === "delivery/settings").length, 1);
  mock.fault = () => null;
  const second = await start();
  await second.nextPage();
  const link = w.journal.get("advert:701");
  w.journal.put("advert:701", { ...link, approval: "new" });
  await assert.rejects(second.nextPage(), /delivery preview/);
  w.journal.put("advert:701", link);
  const third = await start();
  await third.nextPage();
  const { pendingAdverts } = await import("../src/handoff.mjs");
  w.journal.put("write:unknown", { link });
  pendingAdverts(w.journal).set("701", "unknown");
  await assert.rejects(third.nextPage(), /delivery preview/);
  await assert.rejects(start(), /delivery preview/);
});

test("handles small, missing and malformed measurements and checks each axis independently", async (t) => {
  const { input, start, mock, w } = await setup(t, 7);
  input.parcels[0].dimension.x = 81;
  input.parcels[1].weight = Number.NaN;
  input.parcels[2].dimension.z = 0;
  input.parcels[6].dimension.z = 301;
  mock.settings.categories.push(124);
  w.rows.get("705").price.value = 90;
  assert.deepEqual(
    (await (await start()).nextPage()).items.map((row) => row.code),
    [
      "DIMENSIONS",
      "WEIGHT",
      "DIMENSIONS",
      "ALREADY_ENABLED",
      "MATCH",
      "REVIEW",
      "DIMENSIONS",
    ],
  );
  const [carrier] = mock.settings.shipping;
  carrier.parcel_options[0].dimension.x = 0;
  await assert.rejects(start(), /delivery preview/);
  carrier.parcel_options[0].dimension.x = 80;
  carrier.parcel_options.push(carrier.parcel_options[0]);
  await assert.rejects(start(), /delivery preview/);
});

test("read-only partner limits settings to GET after seller verification", async () => {
  const { createOlxReader } = await import("../src/olx.mjs");
  const calls = [];
  const partner = createOlxReader({
    sellerId: "42",
    token: "fixture",
    transport: async (url, init) => {
      calls.push([new URL(url).pathname, init.method, init.headers.Version]);
      return Response.json(url.endsWith("/me") ? { id: 42 } : settings);
    },
  });
  assert.deepEqual(await partner.request("GET", "delivery/settings"), settings);
  await assert.rejects(
    partner.request("PUT", "delivery/settings"),
    /write disabled/,
  );
  assert.deepEqual(calls, [
    ["/api/partner/users/me", "GET", "2.0"],
    ["/api/partner/delivery/settings", "GET", "2.0"],
    ["/api/partner/users/me", "GET", "2.0"],
  ]);
});

test("equivalent settings preserve progress and a different carrier invalidates it", async (t) => {
  const { start, mock } = await setup(t);
  const session = await start();
  const { shipping, categories, price } = mock.settings;
  mock.settings = { shipping: shipping.reverse(), price, categories };
  assert.deepEqual((await session.nextPage()).counts, { MATCH: 1 });
  const lighter = await start();
  shipping[0].parcel_options[0].weight--;
  await assert.rejects(lighter.nextPage(), /delivery preview/);
  const changed = await start();
  shipping[0].id = "other carrier";
  await assert.rejects(changed.nextPage(), /delivery preview/);
});

test("unknown status needs review, distinct from a withdrawn advert", async (t) => {
  const { w, start } = await setup(t, 2);
  w.rows.get("701").status = "future_state";
  w.rows.get("702").status = "removed_by_user";
  assert.deepEqual((await (await start()).nextPage()).counts, {
    REVIEW: 1,
    INACTIVE: 1,
  });
});

test("revocation during seller verification stops the actual catalog request", async (t) => {
  const { w, start, mock, calls } = await setup(t);
  const session = await start();
  mock.fault = (path) => {
    if (path === "users/me")
      w.cmssy.listings.effectiveCapabilities = async () => ({
        status: "READY",
        assignmentRevision: 2,
      });
    return null;
  };
  await assert.rejects(session.nextPage(), /handoff changed/);
  assert.deepEqual(calls, ["users/me", "delivery/settings", "users/me"]);
});

test("concurrent page requests share one response when OLX throttles", async (t) => {
  const { mock, start, calls } = await setup(t);
  const session = await start();
  let attempts = 0;
  mock.fault = (path) =>
    path.startsWith("adverts?") && ++attempts === 1
      ? new Response(null, { status: 429, headers: { "retry-after": "20" } })
      : null;
  const errors = await Promise.allSettled([
    session.nextPage(),
    session.nextPage(),
  ]);
  assert.deepEqual(
    errors.map((r) => r.status === "rejected" && r.reason.retryAfter),
    ["20", "20"],
  );
  assert.equal(calls.filter((s) => s.startsWith("adverts?")).length, 1);
});

test("only an explicit provider grant passes, including exact lower price and complete measurements", async (t) => {
  const { start, w, input } = await setup(t, 7);
  w.rows.get("701").delivery_change_allowed = false;
  delete w.rows.get("702").delivery_change_allowed;
  w.rows.get("705").delivery_change_allowed = "false";
  w.rows.get("703").price.value = 1;
  w.rows.get("704").delivery_change_allowed = false;
  delete input.parcels[6].dimension;
  assert.deepEqual(
    (await (await start()).nextPage()).items.map((row) => row.code),
    [
      "CHANGE_BLOCKED",
      "REVIEW",
      "MATCH",
      "ALREADY_ENABLED",
      "REVIEW",
      "REVIEW",
      "DIMENSIONS",
    ],
  );
});

test("429 on initial settings returns no session, repeat start after backoff", async (t) => {
  const { mock, start, calls } = await setup(t);
  mock.fault = (path) =>
    path === "delivery/settings" ? new Response(null, { status: 429 }) : null;
  await assert.rejects(
    start(),
    (e) => e instanceof OlxRateLimit && e.retryAfter === null,
  );
  mock.fault = () => null;
  const preview = await start();
  assert.deepEqual(calls, [
    "users/me",
    "delivery/settings",
    "users/me",
    "delivery/settings",
  ]);
  assert.deepEqual((await preview.nextPage()).counts, { MATCH: 1 });
});

test("recognizes all documented inactive states", async (t) => {
  const statuses = [
    "new",
    "limited",
    "removed_by_user",
    "outdated",
    "unconfirmed",
    "unpaid",
    "moderated",
    "blocked",
    "disabled",
    "removed_by_moderator",
  ];
  const { w, start } = await setup(t, statuses.length);
  statuses.forEach((value, i) => {
    w.rows.get(String(701 + i)).status = value;
  });
  assert.deepEqual((await (await start()).nextPage()).counts, { INACTIVE: 10 });
});

test("counts unselected rows towards the 250000 limit and probes for overflow", async (t) => {
  const { mock, start } = await setup(t);
  for (const overflow of [false, true]) {
    let position = 0;
    mock.fault = (path) => {
      if (!path.startsWith("adverts?")) return null;
      const limit = position === 250000 ? 1 : 50;
      assert.equal(path, "adverts?offset=" + position + "&limit=" + limit);
      const length = limit === 1 ? Number(overflow) : 50;
      const data = Array.from({ length }, () => ({
        id: 1000 + position++,
        status: "active",
      }));
      return Response.json({ data });
    };
    const session = await start();
    for (let page = 0; page < 5000; page++) await session.nextPage();
    assert.equal(position, 250000);
    if (overflow) await assert.rejects(session.nextPage(), /delivery preview/);
    else assert.deepEqual((await session.nextPage()).counts, { NOT_FOUND: 1 });
    assert.equal(position, 250000 + Number(overflow));
  }
});
