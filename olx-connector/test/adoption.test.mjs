// @ts-check
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  adopt,
  bindingKey,
  createSimRemote,
  execute,
  newState,
  plan,
  planDigest,
  qualify,
  resumeVerdict,
  withdrawnBy,
  facts,
} from "../src/adoption.mjs";

/** @typedef {import("../src/adoption.mjs").Ad} Ad */
/** @typedef {import("../src/adoption.mjs").Grants} Grants */
/** @typedef {import("../src/adoption.mjs").Plan} Plan */
/** @typedef {import("../src/adoption.mjs").State} State */

const SELLER = "s1";
const NOW = 1_700_000_000_000;
const CAT = { minPriceMinor: 100, maxPriceMinor: 100000, maxDims: [60, 40, 30] };
const policy = { accounts: new Set(["acc"]), categories: new Map([["c1", CAT], ["c2", CAT]]) };
const account = { id: "acc", sellerId: SELLER, permissions: new Set(["adverts:write"]) };
const limits = { maxItems: 50000, maxCostMinor: 10000, debounce: 2 };

/** @param {number} id @param {Partial<Ad>} [over] @returns {Ad} */
const mk = (id, over = {}) => ({
  id, sellerId: SELLER, externalId: "ext-" + id, status: "active", deliveryQty: 5, revision: 1,
  categoryId: "c1", priceMinor: 2999, dims: [10, 10, 10], title: "t", description: "d", ...over,
});
/** Externally confirmed stock evidence, not Przesyłki quantity. @param {number[]} ids @param {number} units @param {object} [over] */
const stockOf = (ids, units, over = {}) =>
  new Map(ids.map((id) => [bindingKey(SELLER, id), { availableUnits: units, observedAt: NOW, sourceRevision: 10, source: "erp", consecutiveZero: 2, ...over }]));
/** @param {Partial<Grants>} [over] @returns {Grants} */
const grantsOf = (over = {}) => ({ account, policy, ...over });
/** @param {string} op @param {Ad[]} ads @param {object} [req] @param {object} [extra] */
const planOf = (op, ads, req = {}, extra = {}) =>
  plan({ request: { id: "r1", op, ...req }, ads, policy, account, limits, now: NOW, ...extra });
const codes = (/** @type {Plan} */ p) => Object.fromEntries(p.exceptions.map((e) => [e.key, e.code]));
/** @param {Plan} p @param {any} remote @param {State} state @param {object} [extra] */
const run = (p, remote, state, extra = {}) =>
  execute({ plan: p, approvedDigest: p.digest, remote, state, live: () => grantsOf(), clock: () => NOW, onCheckpoint: () => {}, ...extra });
const free = { costPerItemMinor: 0 };
/** Simulated durable store: every checkpoint is serialized at that instant, like a disk write. */
const durable = () => {
  /** @type {string[]} */ const snaps = [];
  return { snaps, onCheckpoint: (/** @type {State} */ s) => { snaps.push(JSON.stringify(s)); } };
};
/** Account holding only the delivery grant. */
const dAcc = { ...account, permissions: new Set(["delivery:write"]) };
const A = (/** @type {any} */ remote, /** @type {number} */ id, seller = SELLER) => {
  const a = remote.store.get(bindingKey(seller, id));
  assert.ok(a);
  return /** @type {Ad} */ (a);
};
const diff = (/** @type {Ad} */ a, /** @type {Ad} */ b) =>
  Object.keys(b).filter((k) => JSON.stringify(/** @type {any} */ (a)[k]) !== JSON.stringify(/** @type {any} */ (b)[k])).sort();
const err = (/** @type {number} */ status, extra = {}) => Object.assign(new Error(String(status)), { status, ...extra });

/** Pause ads by rule through the executor; returns remote + journal holding read-back receipts. */
async function pausedByRule(/** @type {number[]} */ ids, remoteOpts = {}) {
  const ads = ids.map((i) => mk(i));
  const remote = createSimRemote(ads, remoteOpts);
  const p = planOf("pause", ads, { reason: "rule" }, { stock: stockOf(ids, 0) });
  const state = newState(p);
  assert.equal((await run(p, remote, state, { live: () => grantsOf({ stock: stockOf(ids, 0) }) })).status, "COMPLETE");
  return { remote, state };
}
const current = (/** @type {any} */ remote) => [...remote.store.values()].map((a) => ({ ...a }));
const resumeReq = { costPerItemMinor: 0 };
test("no network: fetch is never touched", async (t) => {
  const original = globalThis.fetch;
  globalThis.fetch = () => {
    throw new Error("network used");
  };
  t.after(() => (globalThis.fetch = original));
  const remote = createSimRemote([mk(1)]);
  const p = planOf("price", [mk(1)], { patch: { priceMinor: 3500 } });
  await run(p, remote, newState(p));
  assert.equal(A(remote, 1).priceMinor, 3500);
});
test("adoption binds seller+id, no external_id SKU, discards foreign/invalid and EVERY duplicate copy", () => {
  const { bindings, rejected } = adopt({
    sellerId: SELLER,
    adverts: [mk(1), mk(2, { sellerId: "other" }), mk(1), mk(3), mk(3, { sellerId: "other" }), mk(-4), mk(5.5), mk(6, { sellerId: "a:b" })],
    skuByBinding: new Map([[bindingKey(SELLER, 3), "SKU-3"]]),
  });
  assert.deepEqual([...bindings.keys()], ["s1:3"]);
  assert.equal(bindings.get("s1:3")?.sku, "SKU-3");
  assert.deepEqual(rejected.map((r) => r.reason), ["DUPLICATE", "FOREIGN_SELLER", "DUPLICATE", "FOREIGN_SELLER", "INVALID_ID", "INVALID_ID", "INVALID_ID"]);
  assert.throws(() => adopt({ sellerId: "bad:id", adverts: [] }), /Invalid seller/);
});
test("adoption without any SKU map: bindings exist, sku stays null, external_id is never promoted", () => {
  const { bindings, rejected } = adopt({ sellerId: SELLER, adverts: [mk(1), mk(2, { externalId: "SKU-LOOKALIKE" }), mk(3, { externalId: undefined })] });
  assert.deepEqual(rejected, []);
  assert.deepEqual([...bindings.values()].map((b) => [b.key, b.sku]), [["s1:1", null], ["s1:2", null], ["s1:3", null]]);
  // A map entry for another seller's binding does not leak onto ours.
  const other = adopt({ sellerId: SELLER, adverts: [mk(1)], skuByBinding: new Map([[bindingKey("other", 1), "X"]]) });
  assert.equal(other.bindings.get("s1:1")?.sku, null);
});
test("qualification: account, seller, category, min/max price, dimensions; delivery separate from permission", () => {
  const rows = /** @type {[Ad, any, boolean, boolean][]} */ ([
    [mk(1), account, true, true],
    [mk(1), { ...account, id: "nope" }, false, true],
    [mk(1), { ...account, sellerId: "s2" }, false, true],
    [mk(1, { categoryId: "zz" }), account, true, false],
    [mk(1, { priceMinor: 100001 }), account, true, false],
    [mk(1, { priceMinor: 100000 }), account, true, true],
    [mk(1, { priceMinor: 99 }), account, true, false],
    [mk(1, { priceMinor: 100 }), account, true, true],
    [mk(1, { priceMinor: 1.5 }), account, true, false],
    [mk(1, { dims: [61, 1, 1] }), account, true, false],
    [mk(1, { dims: [60, 40, 30] }), account, true, true],
    [mk(1, { dims: null }), account, true, false],
    [mk(1, { dims: [0, 1, 1] }), account, true, false],
  ]);
  for (const [ad, acc, permitted, delivery] of rows) {
    const q = qualify(ad, policy, acc);
    assert.equal(q.permitted, permitted, JSON.stringify([ad, acc.id]));
    assert.equal(q.deliveryEligible, delivery, JSON.stringify(ad));
  }
});
test("status, Przesyłki quantity and confirmed stock are three separate facts", () => {
  const f = facts(mk(1, { deliveryQty: 0 }), stockOf([1], 7).get("s1:1"));
  assert.deepEqual([f.status, f.deliveryQty, f.availableUnits, f.stockRevision], ["active", 0, 7, 10]);
  assert.equal(withdrawnBy(mk(1, { deliveryQty: 0 })), null);
  // deliveryQty 0 but stock confirmed positive: never withdrawn.
  assert.deepEqual(codes(planOf("pause", [mk(1, { deliveryQty: 0 })], { reason: "rule" }, { stock: stockOf([1], 7) })), { "s1:1": "QTY_NOT_ZERO" });
  // deliveryQty positive but stock confirmed zero: withdrawn.
  assert.equal(planOf("pause", [mk(1, { deliveryQty: 9 })], { reason: "rule" }, { stock: stockOf([1], 0) }).items.length, 1);
  // Przesyłki quantity zero with NO stock evidence: not withdrawn either.
  assert.deepEqual(codes(planOf("pause", [mk(1, { deliveryQty: 0 })], { reason: "rule" })), { "s1:1": "STOCK_MISSING" });
});
test("rule pause needs fresh, valid, debounced stock evidence", () => {
  const ids = [1, 2, 3, 4, 5, 6, 7, 8];
  const base = stockOf(ids, 0);
  const put = (/** @type {number} */ id, /** @type {object} */ over) => base.set(bindingKey(SELLER, id), { ...base.get(bindingKey(SELLER, id)), ...over });
  put(2, { consecutiveZero: 1 });
  put(3, { observedAt: NOW - 6 * 60 * 1000 });
  put(4, { availableUnits: -1 });
  put(5, { availableUnits: 0.5 });
  put(6, { observedAt: NOW + 1000 });
  put(7, { source: " " });
  base.delete(bindingKey(SELLER, 8));
  const p = planOf("pause", ids.map((i) => mk(i)), { reason: "rule" }, { stock: base });
  assert.deepEqual(p.items.map((i) => i.key), ["s1:1"]);
  assert.deepEqual(codes(p), {
    "s1:2": "ZERO_NOT_CONFIRMED", "s1:3": "STOCK_STALE", "s1:4": "STOCK_INVALID",
    "s1:5": "STOCK_INVALID", "s1:6": "STOCK_INVALID", "s1:7": "STOCK_INVALID", "s1:8": "STOCK_MISSING",
  });
  assert.equal(p.items[0].stockRevision, 10);
});
test("scoped by seller in dry run and at write: foreign and duplicate ads are never touched", async () => {
  const remote = createSimRemote([mk(1), mk(1, { sellerId: "other" }), mk(2)]);
  const ads = [mk(1), mk(1, { sellerId: "other" }), mk(2), mk(2), mk(3, { id: NaN })];
  const p = planOf("price", ads, { patch: { priceMinor: 4000 } });
  assert.deepEqual(p.items.map((i) => i.key), ["s1:1"]);
  assert.deepEqual(p.exceptions.map((e) => [e.key, e.code]), [["other:1", "FOREIGN_SELLER"], ["s1:2", "DUPLICATE"], ["s1:2", "DUPLICATE"], ["s1:NaN", "INVALID_ID"]]);
  await run(p, remote, newState(p));
  assert.equal(A(remote, 1).priceMinor, 4000);
  assert.equal(A(remote, 1, "other").priceMinor, 2999);
  assert.equal(A(remote, 2).priceMinor, 2999);
  // A misbehaving remote that answers with another seller's advert: no write.
  const wrongSeller = { read: () => ({ ...A(remote, 1, "other") }), write: remote.write };
  const p2 = planOf("price", [mk(1, { revision: 2 })], { id: "r2", patch: { priceMinor: 4100 } });
  const s2 = newState(p2);
  const writes = remote.log.writes;
  await run(p2, wrongSeller, s2);
  assert.deepEqual(s2.skipped, { "s1:1": "FOREIGN_SELLER" });
  assert.equal(remote.log.writes, writes);
});
test("resume only rule-withdrawn, read-back receipt, unchanged, free, fresh newer stock", async () => {
  const ids = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
  const { remote, state } = await pausedByRule(ids);
  // The receipt comes from an independent read-back of the remote, not from the write reply.
  const rc = state.receipts["s1:1"];
  assert.deepEqual([rc.sellerId, rc.adId, rc.reason, rc.inactiveVerified, rc.stockUnits], ["s1", 1, "rule", true, 0]);
  assert.equal(rc.revision, A(remote, 1).revision);
  assert.equal(A(remote, 1).status, "paused");
  A(remote, 2).revision++; // manual edit after receipt -> drift
  A(remote, 4).status = "moderated";
  A(remote, 5).status = "expired";
  state.receipts["s1:6"].inactiveVerified = false;
  const stock = stockOf(ids, 3, { sourceRevision: 11 });
  stock.set("s1:3", { ...stock.get("s1:3"), availableUnits: 0 });
  stock.set("s1:8", { ...stock.get("s1:8"), sourceRevision: 10 }); // not newer than the zero we acted on
  stock.delete("s1:9");
  stock.set("s1:10", { ...stock.get("s1:10"), observedAt: NOW - 10 * 60 * 1000 });
  const knownCauses = new Map([["s1:7", "paid"]]);
  const grants = grantsOf({ receipts: state.receipts, knownCauses, stock });
  const p = planOf("resume", current(remote), resumeReq, { receipts: state.receipts, knownCauses, stock });
  assert.deepEqual(p.items.map((i) => i.key), ["s1:1"]);
  assert.deepEqual(codes(p), {
    "s1:2": "DRIFT", "s1:3": "STILL_ZERO", "s1:4": "NOT_RULE_moderation", "s1:5": "NOT_RULE_expired",
    "s1:6": "NO_ZERO_RECEIPT", "s1:7": "NOT_RULE_paid", "s1:8": "STOCK_NOT_NEWER", "s1:9": "STOCK_MISSING", "s1:10": "STOCK_STALE",
  });
  const out = await run(p, remote, newState(p), { live: () => grants });
  assert.equal(out.done, 1);
  assert.equal(A(remote, 1).status, "active");
  for (const i of [2, 3, 6, 7, 8, 9, 10]) assert.equal(A(remote, i).status, "paused");
});
test("no auto-resume for manual, moderation, paid, expired, unknown or forged receipts", async () => {
  const { remote, state } = await pausedByRule([1, 2, 3, 4]);
  const good = state.receipts["s1:1"];
  state.receipts["s1:2"] = { ...good, sellerId: "other" };
  state.receipts["s1:3"] = { ...good, adId: 99 };
  state.receipts["s1:4"] = { ...good, reason: "manual" };
  const stock = stockOf([1, 2, 3, 4, 5, 6], 5, { sourceRevision: 11 });
  const knownCauses = new Map([["s1:1", "manual"]]);
  const ads = [...current(remote), mk(5, { status: "paused" }), mk(6, { status: "paused" })];
  const p = planOf("resume", ads, resumeReq, { receipts: state.receipts, knownCauses: new Map([...knownCauses, ["s1:6", "rule"]]), stock });
  assert.deepEqual(p.items, []);
  assert.deepEqual(codes(p), {
    "s1:1": "NOT_RULE_manual", "s1:2": "NOT_RULE_unknown", "s1:3": "NOT_RULE_unknown", "s1:4": "NOT_RULE_unknown",
    "s1:5": "NOT_RULE_unknown", "s1:6": "NOT_RULE_unknown", // a claimed cause "rule" is not evidence
  });
  assert.equal(withdrawnBy(mk(1, { status: "paused" }), undefined), "unknown");
  assert.equal(withdrawnBy(mk(1, { status: "paused" }), { ...good, adId: 1 }, "paid"), "paid");
  // manual pause through the executor leaves no receipt, so it can never be resumed by rule.
  const m = createSimRemote([mk(1)]);
  const mp = planOf("pause", [mk(1)], { reason: "manual" });
  const ms = newState(mp);
  await run(mp, m, ms);
  assert.deepEqual(ms.receipts, {});
  assert.equal(resumeVerdict(A(m, 1), { request: planOf("resume", [], resumeReq).request, account, policy, now: NOW, limits: { maxItems: 1, maxCostMinor: null, debounce: 2, stockMaxAgeMs: 1000 } }).code, "NOT_RULE_unknown");
});
test("auto-resume fails closed on absent, nonzero, negative or invalid cost; cost limit blocks", async () => {
  const { remote, state } = await pausedByRule([1, 2]);
  const stock = stockOf([1, 2], 4, { sourceRevision: 11 });
  const tryCost = (/** @type {unknown} */ c) =>
    planOf("resume", current(remote), c === undefined ? {} : { costPerItemMinor: c }, { receipts: state.receipts, stock });
  const expect = /** @type {[unknown, string][]} */ ([[undefined, "COST_UNKNOWN"], [null, "COST_UNKNOWN"], ["0", "COST_INVALID"], [500, "COST_NONZERO"], [-1, "COST_INVALID"], [NaN, "COST_INVALID"], [0.5, "COST_INVALID"], [Infinity, "COST_INVALID"]]);
  for (const [c, code] of expect) {
    const p = tryCost(c);
    assert.equal(p.items.length, 0, String(c));
    assert.deepEqual(Object.values(codes(p)), [code, code], String(c));
  }
  const free = tryCost(0);
  assert.equal(free.items.length, 2);
  assert.equal(free.costMinor, 0);
  const capped = planOf("resume", current(remote), resumeReq, { receipts: state.receipts, stock, limits: { ...limits, maxCostMinor: -1 } });
  assert.deepEqual(capped.limitBreaches, ["MAX_COST"]);
  const writes = remote.log.writes;
  await assert.rejects(run(capped, remote, newState(capped)), /exceeds limits/);
  assert.equal(remote.log.writes, writes);
});
test("delivery enabling: its own bulk action, gated on account, permission, category, price, dimensions, stock", () => {
  const ads = [
    mk(1), mk(2, { priceMinor: 50 }), mk(3, { priceMinor: 100001 }), mk(4, { dims: [61, 1, 1] }), mk(5, { categoryId: "zz" }),
    mk(6), mk(7), mk(8, { deliveryEnabled: true }), mk(9, { status: "paused" }), mk(10, { status: "moderated" }), mk(11, { priceMinor: 100 }),
  ];
  const stock = stockOf(ads.map((a) => a.id), 4);
  stock.set("s1:6", { ...stock.get("s1:6"), availableUnits: 0 });
  stock.delete("s1:7");
  const dAccount = dAcc;
  const p = planOf("delivery", ads, free, { stock, account: dAccount });
  assert.deepEqual(p.items.map((i) => i.key), ["s1:1", "s1:9", "s1:11"]);
  // Delivery may be paid: no cost given is an exception for every advert, never a guessed zero.
  assert.deepEqual(new Set(Object.values(codes(planOf("delivery", [mk(1), mk(2)], {}, { stock, account: dAccount })))), new Set(["COST_UNKNOWN"]));
  assert.deepEqual(Object.values(codes(planOf("delivery", [mk(1)], { costPerItemMinor: -1 }, { stock, account: dAccount }))), ["COST_INVALID"]);
  assert.deepEqual(Object.values(codes(planOf("delivery", [mk(1)], { costPerItemMinor: 1.5 }, { stock, account: dAccount }))), ["COST_INVALID"]);
  // A known delivery cost is counted and limited (unlike resume, which must be free).
  const paid = planOf("delivery", [mk(1), mk(2)], { costPerItemMinor: 300 }, { stock, account: dAccount, limits: { ...limits, maxCostMinor: 500 } });
  assert.deepEqual([paid.items.length, paid.costMinor, paid.limitBreaches], [2, 600, ["MAX_COST"]]);
  assert.deepEqual(codes(p), {
    "s1:2": "DELIVERY_PRICE", "s1:3": "DELIVERY_PRICE", "s1:4": "DELIVERY_DIMENSIONS", "s1:5": "DELIVERY_CATEGORY",
    "s1:6": "STOCK_ZERO", "s1:7": "STOCK_MISSING", "s1:8": "NO_CHANGE", "s1:10": "STATUS_MODERATED",
  });
  // Grants are not interchangeable: write permission is not delivery permission and vice versa.
  assert.deepEqual(Object.values(codes(planOf("delivery", [mk(1)], {}, { stock }))), ["MISSING_PERMISSION"]);
  assert.deepEqual(Object.values(codes(planOf("resume", [mk(1, { status: "paused" })], resumeReq, { account: dAccount }))), ["MISSING_PERMISSION"]);
  assert.deepEqual(Object.values(codes(planOf("delivery", [mk(1)], {}, { stock, account: { ...dAccount, id: "x" } }))), ["ACCOUNT"]);
  assert.deepEqual(Object.values(codes(planOf("delivery", [mk(1)], {}, { stock, account: { ...dAccount, sellerId: "s2" } }))), ["FOREIGN_SELLER"]);
});
test("delivery write is rechecked, enables delivery only and never resumes", async () => {
  const dAccount = { ...account, permissions: new Set(["delivery:write"]) };
  const ads = [mk(1), mk(2), mk(3, { categoryId: "c2" }), mk(4, { status: "paused" })];
  const remote = createSimRemote(ads);
  const stock = stockOf([1, 2, 3, 4], 4);
  const p = planOf("delivery", ads, free, { stock, account: dAccount });
  assert.equal(p.items.length, 4);
  const live = stockOf([1, 2, 3, 4], 4);
  live.set("s1:2", { ...live.get("s1:2"), availableUnits: 0 }); // stock gone since the dry run
  const livePolicy = { ...policy, categories: new Map([["c1", CAT]]) }; // c2 no longer allowed
  const state = newState(p);
  const out = await run(p, remote, state, { live: () => ({ account: dAccount, policy: livePolicy, stock: live }) });
  assert.equal(out.status, "COMPLETE");
  assert.deepEqual(state.skipped, { "s1:2": "STOCK_ZERO", "s1:3": "DELIVERY_CATEGORY" });
  assert.equal(A(remote, 1).deliveryEnabled, true);
  assert.equal(A(remote, 2).deliveryEnabled, undefined);
  assert.equal(A(remote, 4).deliveryEnabled, true);
  assert.equal(A(remote, 4).status, "paused");
  // Another grant (adverts:write) does not stand in for delivery:write: the run stops, nothing written.
  const r2 = createSimRemote([mk(1)]);
  const p2 = planOf("delivery", [mk(1)], free, { stock, account: dAccount });
  const out2 = await run(p2, r2, newState(p2), { live: () => ({ account: { ...dAccount, permissions: new Set(["adverts:write"]) }, policy, stock }) });
  assert.deepEqual([out2.status, r2.log.writes], ["REVOKED", 0]);
});
test("content patch is whitelisted and bounded; simulated remote ignores extra fields", () => {
  for (const [op, patch] of /** @type {[string, object][]} */ ([
    ["content", { title: "n", description: "m", status: "ended" }],
    ["content", { title: "n", description: "m", sellerId: "x" }],
    ["price", { priceMinor: 5, revision: 9 }],
    ["pause", { status: "active" }],
    ["delivery", { deliveryEnabled: true }],
  ])) assert.throws(() => planOf(op, [mk(1)], { patch }), /Unknown patch field/, op);
  const remote = createSimRemote([mk(1)]);
  remote.write({ sellerId: SELLER, adId: 1, op: "content", patch: { title: "x", status: "ended", sellerId: "zz", revision: 99 }, expectedRevision: 1 });
  const a = A(remote, 1);
  assert.deepEqual([a.title, a.status, a.sellerId, a.revision, a.description], ["x", "active", "s1", 2, "d"]);
  const c = (/** @type {object} */ patch) => codes(planOf("content", [mk(1)], { patch }));
  assert.deepEqual(c({ title: "x".repeat(71), description: "m" }), { "s1:1": "BAD_CONTENT" });
  assert.deepEqual(c({ title: "n", description: "m".repeat(9001) }), { "s1:1": "BAD_CONTENT" });
  assert.deepEqual(c({ title: "n" }), { "s1:1": "BAD_CONTENT" });
  assert.deepEqual(c({ title: 5, description: "m" }), { "s1:1": "BAD_CONTENT" });
  assert.deepEqual(c({ title: "t", description: "d" }), { "s1:1": "NO_CHANGE" });
  assert.equal(planOf("content", [mk(1)], { patch: { title: "x".repeat(70), description: "m".repeat(9000) } }).items.length, 1);
});
test("unmapped raw provider statuses never grant permission to edit or end", () => {
  for (const status of ["removed_by_user", "unknown", "moderated"]) {
    const ads = [mk(1, { status })];
    const plans = [
      planOf("price", ads, { patch: { priceMinor: 5 } }),
      planOf("content", ads, { patch: { title: "n", description: "m" } }),
      planOf("delivery", ads, free, { stock: stockOf([1], 4), account: dAcc }),
      planOf("end", ads),
    ];
    assert.deepEqual(plans.map((p) => p.items.length), [0, 0, 0, 0], status);
  }
});

test("price, content, pause, resume, end, delivery each change only their own fields", async () => {
  const changed = async (/** @type {string} */ op, /** @type {object} */ req, /** @type {Ad} */ ad = mk(1), /** @type {Partial<Grants>} */ g = {}) => {
    const remote = createSimRemote([ad]);
    const before = { ...A(remote, 1) };
    const p = planOf(op, [ad], req, { receipts: g.receipts, stock: g.stock, account: g.account ?? account });
    assert.equal(p.items.length, 1, JSON.stringify(codes(p)));
    await run(p, remote, newState(p), { live: () => grantsOf(g) });
    return diff(before, A(remote, 1));
  };
  assert.deepEqual(await changed("price", { patch: { priceMinor: 4000 } }), ["priceMinor", "revision"]);
  assert.deepEqual(await changed("content", { patch: { title: "n", description: "m" } }), ["description", "revision", "title"]);
  assert.deepEqual(await changed("pause", { reason: "manual" }), ["revision", "status"]);
  assert.deepEqual(await changed("end", {}), ["revision", "status"]);
  assert.deepEqual(await changed("end", {}, mk(1, { status: "paused" })), ["revision", "status"]);
  assert.deepEqual(await changed("delivery", free, mk(1), { account: dAcc, stock: stockOf([1], 3) }), ["deliveryEnabled", "revision"]);
  const { remote, state } = await pausedByRule([1]);
  const before = { ...A(remote, 1) };
  const stock = stockOf([1], 3, { sourceRevision: 11 });
  const p = planOf("resume", current(remote), resumeReq, { receipts: state.receipts, stock });
  await run(p, remote, newState(p), { live: () => grantsOf({ receipts: state.receipts, stock }) });
  assert.deepEqual(diff(before, A(remote, 1)), ["revision", "status"]);
  // Preconditions per op.
  assert.deepEqual(codes(planOf("price", [mk(1)], { patch: { priceMinor: 2999 } })), { "s1:1": "NO_CHANGE" });
  assert.deepEqual(codes(planOf("price", [mk(1)], { patch: { priceMinor: -1 } })), { "s1:1": "BAD_PRICE" });
  assert.deepEqual(codes(planOf("price", [mk(1, { deliveryEnabled: true })], { patch: { priceMinor: 100001 } })), { "s1:1": "PRICE_BREAKS_DELIVERY" });
  assert.equal(planOf("price", [mk(1)], { patch: { priceMinor: 100001 } }).items.length, 1);
  assert.deepEqual(codes(planOf("end", [mk(1, { status: "expired" })])), { "s1:1": "ALREADY_FINAL" });
  assert.deepEqual(codes(planOf("pause", [mk(1, { status: "paused" })])), { "s1:1": "NOT_ACTIVE" });
  assert.deepEqual(codes(planOf("price", [mk(1, { status: "moderated" })], { patch: { priceMinor: 5 } })), { "s1:1": "STATUS_MODERATED" });
  assert.throws(() => planOf("republish", [mk(1)]), /Unknown operation/);
  assert.throws(() => planOf("pause", [mk(1)], { reason: "paid" }), /Invalid pause reason/);
  assert.throws(() => planOf("end", [mk(1)], { id: "bad id!" }), /Invalid request id/);
});

test("drift between plan and write is skipped, not overwritten", async () => {
  const ads = [mk(1), mk(2)];
  const remote = createSimRemote(ads);
  const p = planOf("price", ads, { patch: { priceMinor: 5000 } });
  A(remote, 2).priceMinor = 1234;
  A(remote, 2).revision++;
  const state = newState(p);
  const out = await run(p, remote, state);
  assert.equal(out.status, "COMPLETE");
  assert.equal(state.skipped["s1:2"], "DRIFT");
  assert.equal(A(remote, 2).priceMinor, 1234);
  assert.equal(A(remote, 1).priceMinor, 5000);
  // Compare-and-set on the request revision also protects a write racing the read.
  const racing = { read: remote.read, write: (/** @type {any} */ w) => { A(remote, 1).revision++; return remote.write(w); } };
  const p2 = planOf("price", [mk(1, { revision: 2 })], { id: "r2", patch: { priceMinor: 6000 } });
  const s2 = newState(p2);
  await run(p2, racing, s2);
  assert.deepEqual(s2.skipped, { "s1:1": "DRIFT" });
  assert.equal(A(remote, 1).priceMinor, 5000);
});

test("journal is bound to one sealed plan: same request id with other payload cannot drop work", async () => {
  const ads = [mk(1), mk(2), mk(3)];
  const remote = createSimRemote(ads);
  const a = planOf("price", ads, { patch: { priceMinor: 5000 } });
  const b = planOf("price", ads, { patch: { priceMinor: 6000 } });
  assert.equal(a.id, b.id);
  assert.notEqual(a.digest, b.digest);
  const state = newState(a);
  assert.equal((await run(a, remote, state, { limits: { maxWritesPerRun: 2 } })).status, "BATCH_LIMIT");
  await assert.rejects(run(b, remote, state), /another plan/);
  assert.equal(A(remote, 3).priceMinor, 2999);
  const mine = newState(b);
  const fresh = await run(b, createSimRemote(ads), mine);
  assert.equal(fresh.done, 3);
  // Another seller or another policy snapshot is another plan too.
  const other = plan({ request: { id: "r1", op: "price", patch: { priceMinor: 5000 } }, ads: ads.map((x) => ({ ...x, sellerId: "s2" })), policy, account: { ...account, sellerId: "s2" }, limits, now: NOW });
  assert.notEqual(other.digest, a.digest);
  await assert.rejects(run(other, remote, state), /another plan/);
  const narrower = planOf("price", ads, { patch: { priceMinor: 5000 } }, { policy: { ...policy, categories: new Map([["c1", { ...CAT, maxPriceMinor: 5 }]]) } });
  assert.notEqual(narrower.digest, a.digest);
  // Progress counts only this plan's items; keys of other sellers/plans in a journal never inflate it.
  state.done["other:9"] = 3;
  state.skipped["s2:1"] = "X";
  const out = await run(a, remote, state);
  assert.deepEqual([out.status, out.done, out.skipped, out.pending], ["COMPLETE", 3, 0, 0]);
});

test("approved plan cannot be mutated or forged", async () => {
  const ads = [mk(1), mk(2)];
  const remote = createSimRemote(ads);
  const p = planOf("price", ads, { patch: { priceMinor: 5000 } });
  assert.throws(() => p.items.push({ key: "s1:99", adId: 99, expectedRevision: 1, costMinor: 0, stockRevision: null, stockSource: null }), TypeError);
  assert.throws(() => { /** @type {any} */ (p.request.patch).priceMinor = 1; }, TypeError);
  assert.throws(() => { /** @type {any} */ (p).withinLimits = false; }, TypeError);
  const evil = { key: "s1:2", adId: 2, expectedRevision: 1, costMinor: 0, stockRevision: null, stockSource: null };
  const stale = { ...p, request: { ...p.request, patch: { priceMinor: 1 } } }; // content swapped, digest kept
  await assert.rejects(run(stale, remote, newState(p)), /digest mismatch/);
  const { digest: _drop, ...body } = { ...p, items: [...p.items, evil], request: { ...p.request, patch: { priceMinor: 1 } } };
  const resealed = { ...body, digest: planDigest(body) }; // self-consistent forgery, never approved
  await assert.rejects(run(resealed, remote, newState(resealed), { approvedDigest: p.digest }), /not approved/);
  await assert.rejects(run(p, remote, newState(p), { approvedDigest: "0".repeat(64) }), /not approved/);
  assert.equal(remote.log.writes, 0);
  assert.equal((await run(p, remote, newState(p))).done, 2);
  // Sealing the plan must not freeze the caller's own policy arrays.
  const dims = [60, 40, 30];
  const sealed = planOf("end", [mk(1)], {}, { policy: { ...policy, categories: new Map([["c1", { ...CAT, maxDims: dims }]]) } });
  assert.deepEqual([Object.isFrozen(sealed), Object.isFrozen(dims)], [true, false]);
});

test("rate limit: backoff then rerun, no duplicate writes", async () => {
  const ads = Array.from({ length: 30 }, (_, i) => mk(i + 1));
  const remote = createSimRemote(ads, { rateLimitEvery: 3 });
  const p = planOf("end", ads);
  const sleeps = /** @type {number[]} */ ([]);
  const out = await run(p, remote, newState(p), { sleep: async (ms) => { sleeps.push(ms); } });
  assert.equal(out.status, "COMPLETE");
  assert.ok(sleeps.length > 0 && sleeps.every((ms) => ms >= 10));
  assert.equal(remote.log.writes, 30);
  const remote2 = createSimRemote(ads, { rateLimitEvery: 3 });
  const state2 = newState(p);
  let last;
  for (let i = 0; i < 200; i++) {
    last = await run(p, remote2, state2, { maxRetries: 0 });
    if (last.status === "COMPLETE") break;
    assert.equal(last.status, "RATE_LIMITED");
  }
  assert.equal(last?.status, "COMPLETE");
  assert.equal(remote2.log.writes, 30);
});

test("retry budget is bounded and backs off exponentially", async () => {
  const remote = createSimRemote([mk(1)], { rateLimitEvery: 1 });
  const p = planOf("end", [mk(1)]), state = newState(p);
  const sleeps = /** @type {number[]} */ ([]);
  const out = await run(p, remote, state, { maxRetries: 2, sleep: async (ms) => { sleeps.push(ms); } });
  assert.deepEqual([out.status, sleeps, state.counters.rateLimited, remote.log.writes], ["RATE_LIMITED", [10, 20], 3, 0]);
});

test("after 429 the kill switch and grants are rechecked before anything is written", async () => {
  const throttleOnce = (/** @type {any} */ remote) => {
    let hit = false;
    return { read: (/** @type {string} */ s, /** @type {number} */ i) => { if (!hit) { hit = true; throw err(429, { retryAfterMs: 5 }); } return remote.read(s, i); }, write: remote.write };
  };
  const kill = createSimRemote([mk(1)]);
  const pk = planOf("end", [mk(1)]);
  let killed = false;
  const slept = /** @type {number[]} */ ([]);
  const ko = await run(pk, throttleOnce(kill), newState(pk), { killed: () => killed, sleep: async (ms) => { slept.push(ms); killed = true; } });
  assert.equal(ko.status, "KILLED");
  assert.equal(kill.log.writes, 0);
  const rev = createSimRemote([mk(1)]);
  let revoked = false;
  const sleptR = /** @type {number[]} */ ([]);
  const live = () => grantsOf({ account: revoked ? { ...account, permissions: new Set() } : account });
  const ro = await run(pk, throttleOnce(rev), newState(pk), { live, sleep: async (ms) => { sleptR.push(ms); revoked = true; } });
  assert.equal(ro.status, "REVOKED");
  assert.equal(sleptR.length, 1);
  assert.equal(rev.log.writes, 0);
  // Already revoked when the 429 arrives: do not even sleep.
  const pre = createSimRemote([mk(1)]);
  let n = 0;
  const preSleeps = /** @type {number[]} */ ([]);
  const out = await run(pk, throttleOnce(pre), newState(pk), { live: () => grantsOf({ account: ++n > 1 ? { ...account, permissions: new Set() } : account }), sleep: async (ms) => { preSleeps.push(ms); } });
  assert.equal(out.status, "REVOKED");
  assert.deepEqual(preSleeps, []);
  assert.equal(pre.log.writes, 0);
  // The approved stock revision is rechecked after the wait as well.
  const stock = stockOf([1], 4);
  const pd = planOf("delivery", [mk(1)], free, { stock, account: dAcc });
  const throttledWrite = createSimRemote([mk(1)], { rateLimitEvery: 2 });
  let moved = { account: dAcc, policy, stock };
  const sd = newState(pd);
  const od = await run(pd, throttledWrite, sd, { live: () => moved, sleep: async () => { moved = { ...moved, stock: stockOf([1], 4, { sourceRevision: 12 }) }; } });
  assert.deepEqual([od.status, sd.skipped, throttledWrite.log.writes], ["COMPLETE", { "s1:1": "STOCK_CHANGED" }, 0]);
});

test("403 stops the run, keeps the journal and resumes after the grant is restored", async () => {
  const ads = Array.from({ length: 6 }, (_, i) => mk(i + 1));
  const faults = new Map([["read:s1:3", "forbidden"], ["write:s1:5", "forbidden"]]);
  const remote = createSimRemote(ads, { faults });
  const p = planOf("end", ads);
  const state = newState(p);
  const first = await run(p, remote, state);
  assert.deepEqual([first.status, first.done, first.pending], ["FORBIDDEN", 2, 4]);
  assert.equal(A(remote, 4).status, "active"); // nothing after the 403 was attempted
  const second = await run(p, remote, state);
  assert.deepEqual([second.status, second.done], ["FORBIDDEN", 4]);
  assert.deepEqual(state.pending, {});
  assert.equal(A(remote, 5).status, "active");
  const third = await run(p, remote, state);
  assert.deepEqual([third.status, third.done], ["COMPLETE", 6]);
  assert.equal(remote.log.writes, 6);
  assert.equal(state.counters.forbidden, 2);
});

test("uncertain writes are decided by read-back, never assumed", async () => {
  const ads = [mk(1), mk(2), mk(3)];
  // Applied but the reply was lost: adopted from read-back, not rewritten.
  const r1 = createSimRemote(ads, { faults: new Map([["write:s1:2", "timeout-after"]]) });
  const p = planOf("price", ads, { patch: { priceMinor: 7000 } });
  const s1 = newState(p);
  assert.equal((await run(p, r1, s1)).status, "COMPLETE");
  assert.equal(r1.log.writes, 3);
  assert.deepEqual([Object.keys(s1.done).length, s1.skipped, s1.review], [3, {}, {}]);
  // Unchanged after a timeout does NOT prove the request never arrived: quarantine, never resend.
  const r2 = createSimRemote(ads, { faults: new Map([["write:s1:2", "timeout-before"]]) });
  const s2 = newState(p);
  const stopped = await run(p, r2, s2);
  assert.deepEqual([stopped.status, stopped.done, s2.pending, s2.review], ["WRITE_UNCERTAIN", 1, {}, { "s1:2": "DISPATCH_UNKNOWN" }]);
  const after = await run(p, r2, s2);
  assert.deepEqual([after.status, after.done, after.review], ["NEEDS_REVIEW", 2, 1]);
  assert.equal(r2.log.writes, 2); // advert 2 was never sent a second time
  assert.equal(A(r2, 2).priceMinor, 2999);
  // Changed by someone else while the reply was lost: human review, not done.
  const r3 = createSimRemote(ads);
  const meddling = { read: r3.read, write: (/** @type {any} */ w) => { r3.write(w); if (w.adId === 2) { A(r3, 2).priceMinor = 1; A(r3, 2).revision++; } throw err(504); } };
  const s3 = newState(p);
  const review = await run(p, meddling, s3);
  assert.deepEqual([review.status, review.review, review.done], ["NEEDS_REVIEW", 1, 2]);
  assert.equal(s3.review["s1:2"], "READBACK_MISMATCH");
  // A remote claiming success without changing anything is not believed.
  const r4 = createSimRemote(ads);
  const lying = { read: r4.read, write: (/** @type {any} */ w) => ({ applied: true, sellerId: w.sellerId, adId: w.adId, revision: w.expectedRevision + 1 }) };
  const s4 = newState(p);
  const liar = await run(p, lying, s4);
  assert.deepEqual([liar.status, liar.done], ["NEEDS_REVIEW", 0]);
  assert.equal(s4.review["s1:1"], "READBACK_UNCHANGED");
  assert.equal(A(r4, 1).priceMinor, 2999);
});

test("a contradictory reply cannot prove authorship even after a matching read-back", async () => {
  const ads = [mk(1), mk(2)];
  const inner = createSimRemote(ads);
  const lyingRevision = { read: inner.read, write: (/** @type {any} */ w) => { return { ...inner.write(w), revision: 999 }; } };
  const stock = stockOf([1, 2], 0);
  const p = planOf("pause", ads, { reason: "rule" }, { stock });
  const state = newState(p);
  await run(p, lyingRevision, state, { live: () => grantsOf({ stock }) });
  assert.deepEqual(state.receipts, {});
  assert.equal(A(inner, 1).status, "paused");
  // A reply "applied" while the advert is still active yields no receipt at all.
  const noop = createSimRemote(ads);
  const s2 = newState(p);
  await run(p, { read: noop.read, write: () => ({ revision: 2 }) }, s2, { live: () => grantsOf({ stock }) });
  assert.deepEqual(s2.receipts, {});
});

test("crash after write before journal: rerun settles by read-back without rewriting", async () => {
  const ads = Array.from({ length: 5 }, (_, i) => mk(i + 1));
  const remote = createSimRemote(ads);
  const p = planOf("price", ads, { patch: { priceMinor: 7000 } });
  const state = newState(p);
  const disk = durable();
  await assert.rejects(run(p, remote, state, { ...disk, onAfterWrite: (key) => { if (key === "s1:3") throw new Error("crash"); } }), /crash/);
  // Cold restart: process memory (`state`) is gone; only the last pre-dispatch snapshot survives.
  const survived = /** @type {State} */ (JSON.parse(disk.snaps.at(-1) ?? ""));
  assert.ok(survived.pending["s1:3"], "intent was durable before dispatch");
  assert.equal(Object.keys(survived.done).length, 2);
  assert.equal(A(remote, 3).revision, 2); // written, journal never learned
  const out = await run(p, remote, survived);
  assert.deepEqual([out.status, remote.log.writes, A(remote, 3).revision, survived.skipped, survived.pending, out.done], ["COMPLETE", 5, 2, {}, {}, 5]);
  for (const a of remote.store.values()) assert.equal(a.priceMinor, 7000);
  // Crash after the intent is durable but before dispatch: unknown, so quarantine, never resend.
  const r2 = createSimRemote([mk(1)]);
  const p2 = planOf("price", [mk(1)], { patch: { priceMinor: 8000 } });
  const s2 = newState(p2), d2 = durable();
  let reads = 0; // process dies on the settle read that follows the (never sent) write
  const dying = { read: (/** @type {string} */ s, /** @type {number} */ i) => { if (++reads > 1) throw new Error("crash before send"); return r2.read(s, i); }, write: () => { throw new Error("socket closed"); } };
  await assert.rejects(run(p2, dying, s2, d2), /crash before send/);
  const cold = /** @type {State} */ (JSON.parse(d2.snaps.at(-1) ?? ""));
  const out2 = await run(p2, r2, cold);
  assert.deepEqual([out2.status, out2.review, cold.review["s1:1"], r2.log.writes], ["NEEDS_REVIEW", 1, "DISPATCH_UNKNOWN", 0]);
});

test("intent is checkpointed before dispatch; a failing checkpoint dispatches nothing", async () => {
  const remote = createSimRemote([mk(1), mk(2)]);
  const p = planOf("end", [mk(1), mk(2)]);
  const state = newState(p);
  /** @type {boolean[]} */ const pendingSeenAtWrite = [];
  const spy = { read: remote.read, write: (/** @type {any} */ w) => { pendingSeenAtWrite.push(!!JSON.parse(disk.snaps.at(-1) ?? "{}").pending?.["s1:" + w.adId]); return remote.write(w); } };
  const disk = durable();
  await run(p, spy, state, disk);
  assert.deepEqual(pendingSeenAtWrite, [true, true]);
  const r2 = createSimRemote([mk(1), mk(2)]);
  const s2 = newState(p);
  const out = await run(p, r2, s2, { onCheckpoint: () => { throw new Error("disk full"); } });
  assert.equal(out.status, "CHECKPOINT_FAILED");
  assert.equal(r2.log.writes, 0);
  assert.deepEqual(s2.pending, {});
  const noCp = /** @type {any} */ ({ plan: p, approvedDigest: p.digest, remote: r2, state: newState(p), live: () => grantsOf(), clock: () => NOW });
  await assert.rejects(execute(noCp), /onCheckpoint required/);
});

test("unacknowledged rule pause never mints a receipt, even when read-back matches", async () => {
  const ads = [mk(1), mk(2)];
  const stock = stockOf([1, 2], 0);
  const p = planOf("pause", ads, { reason: "rule" }, { stock });
  const live = () => grantsOf({ stock });
  // (a) crash after the write landed (same end state as a seller's manual pause); cold restart.
  const remote = createSimRemote(ads);
  const disk = durable();
  await assert.rejects(run(p, remote, newState(p), { ...disk, live, onAfterWrite: (k) => { if (k === "s1:1") throw new Error("crash"); } }), /crash/);
  const cold = /** @type {State} */ (JSON.parse(disk.snaps.at(-1) ?? ""));
  await run(p, remote, cold, { live });
  assert.deepEqual([Object.keys(cold.receipts), A(remote, 1).status], [["s1:2"], "paused"]); // only the acknowledged one
  const rp = planOf("resume", current(remote), free, { receipts: cold.receipts, stock: stockOf([1, 2], 3, { sourceRevision: 11 }) });
  assert.deepEqual([rp.items.map((i) => i.key), codes(rp)], [["s1:2"], { "s1:1": "NOT_RULE_unknown" }]);
  // (b) reply lost (timeout-after): applied and read back, but never acknowledged.
  const r2 = createSimRemote(ads, { faults: new Map([["write:s1:1", "timeout-after"]]) });
  const s2 = newState(p);
  await run(p, r2, s2, { live });
  assert.deepEqual([Object.keys(s2.receipts), s2.done["s1:1"]], [["s1:2"], 2]);
  // (c) acknowledged, but the revision jumped by more than one: someone else edited too.
  const r3 = createSimRemote(ads);
  const bumping = { read: r3.read, write: (/** @type {any} */ w) => { const out = r3.write(w); A(r3, w.adId).revision++; return out; } };
  const s3 = newState(p);
  await run(p, bumping, s3, { live });
  assert.deepEqual(s3.receipts, {});
});

test("receipt carries source and account; another account or source cannot reactivate", async () => {
  const { remote, state } = await pausedByRule([1]);
  const rc = state.receipts["s1:1"];
  assert.deepEqual([rc.source, rc.accountId], ["erp", "acc"]);
  const stock = stockOf([1], 3, { sourceRevision: 11 });
  const other = { ...account, id: "acc2" }; // same seller, different account
  const asOther = planOf("resume", current(remote), free, { receipts: state.receipts, stock, account: other, policy: { ...policy, accounts: new Set(["acc", "acc2"]) } });
  assert.deepEqual([asOther.items, codes(asOther)], [[], { "s1:1": "NOT_RULE_unknown" }]);
  const wrongSource = stockOf([1], 3, { sourceRevision: 11, source: "wms" });
  assert.deepEqual(codes(planOf("resume", current(remote), free, { receipts: state.receipts, stock: wrongSource })), { "s1:1": "STOCK_SOURCE_CHANGED" });
  for (const field of ["source", "accountId"]) {
    const broken = { ...state.receipts, "s1:1": { ...rc, [field]: "" } };
    assert.deepEqual(codes(planOf("resume", current(remote), free, { receipts: broken, stock })), { "s1:1": field === "source" ? "NO_ZERO_RECEIPT" : "NOT_RULE_unknown" }, field);
  }
  // Cause "unknown" (or any non-rule claim) blocks even a valid receipt.
  for (const cause of ["unknown", "manual", "paid", "garbage"])
    assert.equal(codes(planOf("resume", current(remote), free, { receipts: state.receipts, stock, knownCauses: new Map([["s1:1", cause]]) }))["s1:1"], "NOT_RULE_" + (cause === "garbage" ? "unknown" : cause));
});

test("write-time recheck: stock revision, source, grants and kill switch after the awaits", async () => {
  const dStock = (/** @type {object} */ over = {}) => stockOf([1], 4, over);
  const p = planOf("delivery", [mk(1)], free, { stock: dStock(), account: dAcc });
  const attempt = async (/** @type {(trip:()=>void)=>object} */ arrange) => {
    const remote = createSimRemote([mk(1)]);
    let live = { account: dAcc, policy, stock: dStock() };
    const state = newState(p);
    const out = await run(p, remote, state, { ...arrange((o) => { live = { ...live, ...o }; }), live: () => live });
    return { out, state, remote };
  };
  // Each hook fires from the checkpoint, i.e. after every awaited read and before the write.
  const cases = /** @type {[string, (set:(o:object)=>void)=>object, string, string|null][]} */ ([
    ["newer stock revision", (set) => ({ onCheckpoint: () => set({ stock: dStock({ sourceRevision: 11 }) }) }), "COMPLETE", "STOCK_CHANGED"],
    ["other stock source", (set) => ({ onCheckpoint: () => set({ stock: dStock({ source: "wms" }) }) }), "COMPLETE", "STOCK_CHANGED"],
    ["stock went to zero", (set) => ({ onCheckpoint: () => set({ stock: dStock({ availableUnits: 0 }) }) }), "COMPLETE", "STOCK_ZERO"],
    ["grant revoked", (set) => ({ onCheckpoint: () => set({ account: { ...dAcc, permissions: new Set() } }) }), "REVOKED", null],
    ["account disabled", (set) => ({ onCheckpoint: () => set({ policy: { ...policy, accounts: new Set() } }) }), "REVOKED", null],
    ["seller changed", (set) => ({ onCheckpoint: () => set({ account: { ...dAcc, sellerId: "s2" } }) }), "REVOKED", null],
  ]);
  for (const [name, arrange, status, code] of cases) {
    const { out, state, remote } = await attempt(arrange);
    assert.equal(out.status, status, name);
    assert.equal(remote.log.writes, 0, name);
    assert.equal(state.skipped["s1:1"] ?? null, code, name);
    assert.deepEqual(state.pending, {}, name);
  }
  let killed = false;
  const k = await attempt(() => ({ onCheckpoint: () => { killed = true; }, killed: () => killed }));
  assert.deepEqual([k.out.status, k.remote.log.writes, k.state.pending], ["KILLED", 0, {}]);
  assert.equal((await attempt(() => ({}))).remote.log.writes, 1);
});

test("per-run limit counts attempts before the await, even when the reply is lost", async () => {
  const ads = [mk(1), mk(2), mk(3)];
  const remote = createSimRemote(ads, { faults: new Map([["write:s1:1", "timeout-after"], ["write:s1:2", "timeout-after"]]) });
  const p = planOf("price", ads, { patch: { priceMinor: 7000 } });
  const state = newState(p);
  const out = await run(p, remote, state, { limits: { maxWritesPerRun: 1 } });
  assert.deepEqual([out.status, state.counters.attempts, remote.log.writes, A(remote, 2).priceMinor], ["BATCH_LIMIT", 1, 1, 2999]);
  // A throttled attempt spends the budget too (the 2nd remote call is the write).
  const throttled = createSimRemote([mk(1), mk(2)], { rateLimitEvery: 2 });
  const p2 = planOf("end", [mk(1), mk(2)]), s2 = newState(p2);
  const o2 = await run(p2, throttled, s2, { limits: { maxWritesPerRun: 1 } });
  assert.deepEqual([o2.status, s2.counters.attempts, throttled.log.writes], ["BATCH_LIMIT", 1, 0]);
});

test("price and content guards hold again at write time", async () => {
  const ads = [mk(1, { deliveryEnabled: true }), mk(2), mk(3)];
  const remote = createSimRemote(ads);
  const price = planOf("price", ads.slice(0, 1), { patch: { priceMinor: 90000 } });
  const content = planOf("content", ads.slice(1), { patch: { title: "n".repeat(70), description: "m".repeat(9000) } });
  assert.equal(price.items.length + content.items.length, 3);
  const narrow = { ...policy, categories: new Map([["c1", { ...CAT, maxPriceMinor: 50000 }]]) };
  const sp = newState(price), sc = newState(content);
  await run(price, remote, sp, { live: () => grantsOf({ policy: narrow }) });
  A(remote, 3).status = "expired"; // same revision, state flipped under us
  await run(content, remote, sc);
  assert.deepEqual([sp.skipped, sc.skipped, A(remote, 1).priceMinor], [{ "s1:1": "PRICE_BREAKS_DELIVERY" }, { "s1:3": "STATUS_EXPIRED" }, 2999]);
  assert.deepEqual([A(remote, 2).title.length, A(remote, 2).description.length], [70, 9000]);
});

test("kill switch and batch limit stop work; progress is reported", async () => {
  const ads = Array.from({ length: 10 }, (_, i) => mk(i + 1));
  const remote = createSimRemote(ads);
  const p = planOf("end", ads), state = newState(p);
  assert.deepEqual(await run(p, remote, state, { limits: { maxWritesPerRun: 4 } }), { status: "BATCH_LIMIT", total: 10, done: 4, skipped: 0, review: 0, pending: 6 });
  assert.equal((await run(p, remote, state, { killed: () => true })).status, "KILLED");
  assert.equal(remote.log.writes, 4);
  const done = await run(p, remote, state);
  assert.deepEqual([done.status, done.done], ["COMPLETE", 10]);
});

test("20k+ synthetic adverts: mixed plans, chunked resumable pause, delivery and resume", async () => {
  const N = 20500;
  const ads = Array.from({ length: N }, (_, i) =>
    mk(i + 1, { priceMinor: i % 10 === 0 ? 999999 : 2999, dims: i % 7 === 0 ? [99, 1, 1] : [10, 10, 10] }),
  );
  const stockWith = (/** @type {(i:number)=>number} */ units, /** @type {number} */ rev) =>
    new Map(ads.map((a, i) => [bindingKey(SELLER, a.id), { availableUnits: units(i), observedAt: NOW, sourceRevision: rev, source: "erp", consecutiveZero: 2 }]));
  const { bindings } = adopt({ sellerId: SELLER, adverts: ads });
  assert.equal(bindings.size, N);
  const zero = stockWith((i) => (i % 4 === 0 ? 0 : 3), 10);
  // Cap enforcement on a realistic ceiling.
  // 20 000 is a local simulation ceiling, not an OLX limit.
  const capped = planOf("delivery", ads, free, { stock: zero, account: dAcc, limits: { ...limits, maxItems: 20000 } });
  assert.deepEqual(capped.limitBreaches, []); // many ads are not eligible, so the plan fits
  const tooMany = planOf("end", ads, {}, { limits: { ...limits, maxItems: 20000 } });
  assert.deepEqual(tooMany.limitBreaches, ["MAX_ITEMS"]);
  await assert.rejects(run(tooMany, createSimRemote([]), newState(tooMany)), /exceeds limits/);
  const eligible = ads.filter((a, i) => qualify(a, policy, account).deliveryEligible && i % 4 !== 0).length;
  assert.deepEqual([capped.items.length, capped.items.length + capped.exceptions.length], [eligible, N]);
  // Pause by rule, chunked, with throttling.
  const p = planOf("pause", ads, { reason: "rule" }, { stock: zero });
  assert.equal(p.items.length, ads.filter((_, i) => i % 4 === 0).length);
  const remote = createSimRemote(ads, { rateLimitEvery: 997 });
  const state = newState(p);
  const drain = async (/** @type {Plan} */ plan0, /** @type {State} */ st, /** @type {Partial<Grants>} */ g) => {
    let runs = 0, out;
    do {
      out = await run(plan0, remote, st, { limits: { maxWritesPerRun: 1500 }, live: () => grantsOf(g) });
      runs++;
    } while (out.status !== "COMPLETE" && runs < 100);
    return { out, runs };
  };
  const paused = await drain(p, state, { stock: zero });
  assert.ok(paused.out.status === "COMPLETE" && paused.runs > 1);
  assert.equal(Object.keys(state.receipts).length, p.items.length);
  assert.equal([...remote.store.values()].filter((a) => a.status === "paused").length, p.items.length);
  // Stock returns: resume only what the rule paused and that is still deliverable and free.
  const back = stockWith(() => 5, 11);
  const rp = planOf("resume", current(remote), resumeReq, { receipts: state.receipts, stock: back });
  const deliverable = ads.filter((a, i) => i % 4 === 0 && a.priceMinor === 2999 && a.dims?.[0] === 10).length;
  assert.equal(rp.items.length, deliverable);
  assert.ok(rp.exceptions.some((e) => e.code === "NOT_DELIVERABLE"));
  const resumed = await drain(rp, newState(rp), { stock: back, receipts: state.receipts });
  assert.equal(resumed.out.status, "COMPLETE");
  assert.equal([...remote.store.values()].filter((a) => a.status === "active").length, N - p.items.length + deliverable);
  // Shipment (delivery) action is EXECUTED too, in chunks, under its own grant and a known cost.
  const dp = planOf("delivery", current(remote), free, { stock: back, account: dAcc, limits: { ...limits, maxItems: 20000 } });
  const shippable = ads.filter((a, i) => i % 10 !== 0 && i % 7 !== 0).length;
  assert.equal(dp.items.length, shippable);
  assert.ok(dp.exceptions.every((e) => e.code === "DELIVERY_PRICE" || e.code === "DELIVERY_DIMENSIONS"));
  const shipped = await drain(dp, newState(dp), { stock: back, account: dAcc });
  assert.ok(shipped.out.status === "COMPLETE" && shipped.runs > 1);
  const enabled = [...remote.store.values()].filter((a) => a.deliveryEnabled === true);
  assert.equal(enabled.length, shippable);
  assert.ok(enabled.every((a) => a.status === "active" && a.priceMinor === 2999));
  assert.equal(remote.store.size, N);
});
