// @ts-check
import { test } from "node:test";
import assert from "node:assert/strict";
import { createSimRemote, execute, newState, plan } from "../src/adoption.mjs";

function setup(price = false, rateLimitEvery = 0) {
  const account = { id: "qa", sellerId: "seller", permissions: new Set(["adverts:write"]) };
  const policy = { accounts: new Set([account.id]), categories: new Map() };
  const ads = [{ id: 1, sellerId: account.sellerId, status: "active", revision: 1,
    deliveryQty: 0, categoryId: "a", dims: null, priceMinor: 100, title: "t", description: "d" }];
  const stock = new Map([["seller:1", { availableUnits: 0, observedAt: 100, consecutiveZero: 2, sourceRevision: 7, source: "fixture" }]]);
  const request = price ? { id: "p", op: "price", patch: { priceMinor: 5000 } } : { id: "z", op: "pause", reason: "rule" };
  const p = plan({ account, policy, stock, ads, request, now: 100, limits: { maxItems: 2, maxCostMinor: 0, debounce: 2 } });
  assert.equal(p.items.length, 1);
  const remote = createSimRemote(ads, { rateLimitEvery });
  const state = newState(p);
  const options = { plan: p, approvedDigest: p.digest, state, remote, live: () => ({ account, policy, stock }),
    clock: () => 100, onCheckpoint: () => {} };
  return { options, remote, state, stock };
}

test("a throttled confirmation read retains the acknowledged pause without a second write", async () => {
  const { options, remote, state } = setup(false, 3);
  const out = await execute({ ...options, limits: { maxWritesPerRun: 1 } });
  assert.equal(out.status, "COMPLETE");
  assert.deepEqual([remote.log.writes, remote.log.throttled, state.receipts["seller:1"]?.revision], [1, 1, 2]);
});

test("even the final early skip survives a cold restart", async () => {
  const { options, state, remote, stock } = setup();
  let snapshot = JSON.stringify(state);
  const empty = { ...options.live(), stock: new Map() };
  await execute({ ...options, live: () => empty, onCheckpoint: (s) => { snapshot = JSON.stringify(s); } });
  assert.equal(state.skipped["seller:1"], "STOCK_MISSING");
  assert.equal(stock.size, 1);
  const out = await execute({ ...options, state: JSON.parse(snapshot) });
  assert.deepEqual([out.skipped, remote.log.writes], [1, 0]);
});

test("a plan restored from JSON cannot change during dispatch", async () => {
  const { options, remote } = setup(true);
  const restored = JSON.parse(JSON.stringify(options.plan));
  await execute({ ...options, plan: restored, onCheckpoint: () => { restored.request.patch.priceMinor = 1; } });
  assert.equal(remote.store.get("seller:1")?.priceMinor, 5000);
});

test("a concurrent manual pause is never ours after a negative acknowledgement", async () => {
  const { options, remote, state } = setup();
  await execute({ ...options, remote: { read: remote.read, write(w) {
    remote.write(w);
    return { applied: false, revision: 2 };
  } } });
  assert.equal(state.counters.writes, 0);
  assert.deepEqual(state.receipts, {});
});
