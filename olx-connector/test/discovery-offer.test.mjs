// @ts-check
import test from "node:test";
import assert from "node:assert/strict";
import { discoveryOffer } from "../src/discovery-offer.mjs";
import { OlxError } from "../src/olx.mjs";

const T1 = "2026-01-05T08:00:00Z";
const T2 = "2026-02-06T09:30:00.123Z";
const PRICE = {
  value: 29.99,
  currency: "PLN",
  trade: false,
  budget: false,
  negotiable: false,
};
const row = (extra = {}) => ({
  id: 1001,
  status: "active",
  title: "Etui QA",
  category_id: 99,
  external_id: "SKU-1",
  price: PRICE,
  ...extra,
});

test("maps active and synthetic-only paused rows to the exact contract without inventing SKU or stock", () => {
  const a = discoveryOffer(row(), T1);
  assert.match(a.fingerprint, /^[0-9a-f]{64}$/);
  assert.deepEqual(a, {
    namespace: "adverts",
    externalOfferId: "1001",
    categoryId: "99",
    state: "ACTIVE",
    sku: null,
    quantity: null,
    fingerprint: a.fingerprint,
    price: { amountMinor: 2999, currency: "PLN", observedAt: T1 },
  });
  // "paused" is accepted for the synthetic adapter only.
  assert.equal(discoveryOffer(row({ status: "paused" }), T1).state, "PAUSED");
});

test("category is null when absent, strictly positive identifier otherwise", () => {
  const rest = row();
  delete rest.category_id;
  assert.equal(discoveryOffer(rest, T1).categoryId, null);
  assert.equal(discoveryOffer(row({ category_id: null }), T1).categoryId, null);
  assert.equal(discoveryOffer(row({ category_id: "7" }), T1).categoryId, "7");
  for (const bad of [0, -1, 1.5, "abc", "", "01", {}, true])
    assert.throws(
      () => discoveryOffer(row({ category_id: bad }), T1),
      OlxError,
    );
});

test("rejects other statuses and missing or invalid identity", () => {
  for (const status of [
    "expired",
    "moderated",
    "ended",
    "ACTIVE",
    "",
    undefined,
    null,
  ])
    assert.throws(() => discoveryOffer(row({ status }), T1), OlxError);
  for (const id of [undefined, null, 0, -4, 1.2, "x", ""])
    assert.throws(() => discoveryOffer(row({ id }), T1), OlxError);
  assert.throws(() => discoveryOffer(null, T1), OlxError);
  assert.throws(() => discoveryOffer(row({ title: "  " }), T1), OlxError);
});

test("rejects non-primitive statuses with a safe generic error", () => {
  /** @type {unknown[]} */
  const coercible = [
    ["active"],
    { toString: () => "active" },
    { valueOf: () => "active" },
    new String("active"),
    {
      toString: () => {
        throw new Error("secret-leak");
      },
    },
  ];
  for (const status of coercible)
    assert.throws(
      () => discoveryOffer(row({ status }), T1),
      (e) => e instanceof OlxError && e.message === "Unsupported OLX status",
    );
});

test("price is omitted unless fixed and valid", () => {
  for (const price of [
    undefined,
    { ...PRICE, negotiable: true },
    { ...PRICE, currency: "EUR" },
    { ...PRICE, value: 0 },
  ])
    assert.equal("price" in discoveryOffer(row({ price }), T1), false);
});

test("accepts a valid leap-day observation time", () => {
  assert.equal(
    discoveryOffer(row(), "2028-02-29T12:00:00Z").price.observedAt,
    "2028-02-29T12:00:00Z",
  );
});

test("rejects invalid observation time, including impossible calendar dates", () => {
  for (const at of [
    undefined,
    null,
    "",
    "2026-01-05",
    "2026-01-05T08:00:00+01:00",
    "2026-13-45T08:00:00Z",
    "2026-02-31T12:00:00Z",
    "2026-04-31T12:00:00Z",
    "2025-02-29T12:00:00Z",
    "2026-01-05T24:00:00Z",
    "2026-01-05T08:60:00Z",
    0,
  ])
    assert.throws(() => discoveryOffer(row(), at), OlxError);
});

test("fingerprint is stable across time, contact, images and SKU hints", () => {
  const base = discoveryOffer(row(), T1).fingerprint;
  const noise = row({
    contact: { name: "Jan", phone: "123" },
    photos: [{ link: "x" }],
    external_id: "OTHER",
    description: "other",
    last_refresh_time: "not-a-documented-field",
  });
  assert.equal(discoveryOffer(noise, T2).fingerprint, base);
  assert.equal(
    discoveryOffer(row({ title: "  Etui   QA " }), T1).fingerprint,
    base,
  );
});

test("fingerprint changes with price, title, state, category, id, activated_at and valid_to", () => {
  const base = discoveryOffer(row(), T1).fingerprint;
  const variants = [
    row({ price: { ...PRICE, value: 30 } }),
    row({ price: { ...PRICE, negotiable: true } }),
    row({ title: "Etui QB" }),
    row({ status: "paused" }),
    row({ category_id: 100 }),
    row({ id: 1002 }),
    row({ activated_at: "2026-01-01T10:00:00Z" }),
    row({ activated_at: "2026-01-02T10:00:00Z" }),
    row({ valid_to: "2026-03-01T10:00:00Z" }),
    row({ valid_to: "2026-04-01T10:00:00Z" }),
    row({ activated_at: "2018-02-02 09:32:52" }),
    row({ valid_to: "2018-03-04 09:32:52" }),
  ].map((r) => discoveryOffer(r, T1).fingerprint);
  assert.equal(new Set([base, ...variants]).size, variants.length + 1);
});

test("activated_at and valid_to are normalized; invalid or non-string values are ignored", () => {
  const a = discoveryOffer(
    row({ activated_at: "2026-01-01T11:00:00+01:00" }),
    T1,
  ).fingerprint;
  assert.equal(
    discoveryOffer(row({ activated_at: "2026-01-01T10:00:00.000Z" }), T1)
      .fingerprint,
    a,
  );
  const v = discoveryOffer(
    row({ valid_to: "2026-03-01T10:00:00Z" }),
    T1,
  ).fingerprint;
  assert.equal(
    discoveryOffer(row({ valid_to: "2026-03-01T09:00:00-01:00" }), T1)
      .fingerprint,
    v,
  );
  const base = discoveryOffer(row(), T1).fingerprint;
  for (const bad of ["2026-02-31T12:00:00Z", "yesterday", 5, {}, null, ""])
    assert.equal(
      discoveryOffer(row({ valid_to: bad, activated_at: bad }), T1).fingerprint,
      base,
    );
});

test("output and errors leak no row data", () => {
  const contact = { name: "Jan Kowalski", phone: "+48600100200" };
  const out = discoveryOffer(
    row({
      contact,
      photos: ["u"],
      activated_at: "2026-01-01T10:00:00Z",
      valid_to: "2026-03-01T10:00:00Z",
    }),
    T1,
  );
  assert.doesNotMatch(
    JSON.stringify(out),
    /Kowalski|600100200|photos|2026-01-01|2026-03-01|activated|valid_to|SKU-1/,
  );
  assert.throws(
    () =>
      discoveryOffer(
        row({ status: "secret-status", contact, title: "Private title" }),
        T1,
      ),
    (e) =>
      e instanceof OlxError && !/secret|Kowalski|Private|1001/.test(e.message),
  );
});
