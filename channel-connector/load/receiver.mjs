import { CHANNELS } from "./params.mjs";

// The marketplace side of one org and channel. It never reads connector state.
// It owns the ground truth the independent reader and the oracle observe, and it
// writes every observable fact to the trace: effects, sales, availability changes.
// Every call happens at the simulation time it is given; nothing is pre-applied.
export function createReceiver({ org, ch, sc, rng, model, faults = {}, emit }) {
  const name = CHANNELS[ch];
  const qty = Int32Array.from(sc.listed0[ch]);
  const active = Uint8Array.from(sc.active0[ch]);
  const sold = new Int32Array(sc.skus); // cumulative units sold per offer
  const orders = [];
  const applied = new Map(); // idempotency key -> sold counter at first apply
  const phase = Math.floor(rng() * model.windowMs);
  let window = -1;
  let used = 0;
  const off = (i) => !active[i] || qty[i] === 0;
  const inside = (span, t) => span !== undefined && t >= span.start && t < span.end;

  // Why a request was refused is part of the evidence: the fault guard counts it.
  function refuse(t) {
    if (inside(faults.outage, t)) return { st: "UNAVAILABLE", cause: "outage" };
    if (inside(faults.storm, t) && rng() < faults.storm.rate) {
      return { st: "RATE_LIMITED", retryAfterMs: 1000 + Math.floor(rng() * 4000), cause: "storm" };
    }
    const limited = inside(faults.quota, t);
    const limit = limited ? faults.quota.low : model.quota;
    const w = Math.floor((t + phase) / model.windowMs);
    if (w !== window) { window = w; used = 0; }
    if (used >= limit) return { st: "RATE_LIMITED", retryAfterMs: (w + 1) * model.windowMs - phase - t, cause: limited ? "quota" : "window" };
    used++;
    return null;
  }

  function apply(t, key, sku, kind, q) {
    if (applied.has(key)) return { st: "SUCCESS", dup: true, soldAt: applied.get(key) };
    const before = off(sku);
    if (kind === "END") active[sku] = 0;
    else { qty[sku] = q; if (q > 0) active[sku] = 1; }
    applied.set(key, sold[sku]);
    emit({ k: "EFFECT", t, org, ch: name, key, sku, op: kind, qty: q });
    if (off(sku) !== before) emit({ k: "AVAIL", t, org, ch: name, sku, off: off(sku) });
    return { st: "SUCCESS", soldAt: sold[sku] };
  }

  return {
    orderCount: () => orders.length,
    readOrders(t, cursor) {
      const refused = refuse(t);
      if (refused) return refused;
      if (cursor >= orders.length) return { st: "SUCCESS", events: [], next: cursor, more: false, asOf: t };
      const from = Math.max(0, cursor - model.orderOverlap);
      const to = Math.min(orders.length, from + model.pageSize);
      return { st: "SUCCESS", events: orders.slice(from, to), next: to, more: to < orders.length, asOf: t };
    },
    readPage(t, from) {
      const refused = refuse(t);
      if (refused) return refused;
      const to = Math.min(sc.skus, from + model.pageSize);
      return { st: "SUCCESS", from, qty: qty.slice(from, to), active: active.slice(from, to), sold: sold.slice(from, to), done: to >= sc.skus };
    },
    write(t, key, sku, kind, q) {
      // An outage can swallow the answer of a request that did apply. The caller
      // gets no reply at all: `lost` is the receiver's own record of that.
      if (inside(faults.outage, t) && rng() < model.timeoutApplied) {
        const first = apply(t, key, sku, kind, q);
        return { st: "UNAVAILABLE", lost: true, dup: first.dup === true, cause: "outage" };
      }
      return refuse(t) ?? apply(t, key, sku, kind, q);
    },
    // Read of the receipt of one earlier write, by its idempotency key.
    readback(t, key) {
      return refuse(t) ?? { st: "SUCCESS", applied: applied.has(key), soldAt: applied.get(key) };
    },
    // A customer buys from this channel only while it lists enough stock.
    purchase(t, { id, sku, qty: q }) {
      if (!active[sku] || qty[sku] < q) return false;
      const before = off(sku);
      qty[sku] -= q;
      sold[sku] += q;
      orders.push({ id, t, sku, qty: q });
      emit({ k: "SALE", t, org, ch: name, id, sku, qty: q });
      if (off(sku) !== before) emit({ k: "AVAIL", t, org, ch: name, sku, off: off(sku) });
      return true;
    },
    // The independent reader's view. It never uses quota and never fails.
    snapshot: () => ({ qty: qty.slice(), active: active.slice() }),
  };
}
