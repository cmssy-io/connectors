import { CHANNELS, MODEL } from "./params.mjs";

// Independent check of a finished run. It reads only the scenario, the receiver
// trace, the connector's final claims and the final full scan. It never reuses
// connector code and it never takes the connector's word for a shortage, an
// allocation or a lost answer: it recomputes each from the events.
const EXAMPLES = 3;
const KINDS = ["EFFECT", "SALE", "ALLOC", "RESTOCK", "REQ", "AVAIL", "COMMIT", "LEDGER"];

function group(trace) {
  const byOrg = new Map();
  for (const event of trace) {
    if (!byOrg.has(event.org)) byOrg.set(event.org, Object.fromEntries(KINDS.map((k) => [k, []])));
    const data = byOrg.get(event.org);
    data[event.k]?.push(event);
    if (event.k === "ALLOC" || event.k === "RESTOCK") data.LEDGER.push(event); // commit order
  }
  return byOrg;
}

const offAt = (history, initial, t) => {
  let off = initial;
  for (const h of history ?? []) { if (h.t > t) break; off = h.off; }
  return off;
};

// Any value of the sorted list inside (from, to]?
function between(sorted, from, to) {
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (sorted[mid] <= from) lo = mid + 1; else hi = mid; }
  return lo < sorted.length && sorted[lo] <= to;
}

// Sale-out episodes and the first independent read that saw both channels closed.
// Physical stock never goes below zero: a sale beyond the stock leaves nothing,
// and a later restock opens the offer again, as the ledger sees it.
// A read starts at tStart + k * cadence, takes `controlReadCostMs`, and counts only
// if its answer arrives before the run ends plus a bounded final window.
export function episodes(sc, sales, avail, model, endMs) {
  const cadence = model.controlReadMs ?? MODEL.controlReadMs;
  const cost = model.controlReadCostMs ?? MODEL.controlReadCostMs;
  const limit = endMs + (model.finalObserveMs ?? MODEL.finalObserveMs);
  const bySku = new Map();
  const add = (sku, entry) => { if (!bySku.has(sku)) bySku.set(sku, []); bySku.get(sku).push(entry); };
  for (const s of sales) add(s.sku, { t: s.t, d: -s.qty, sale: true });
  for (const r of sc.restocks) add(r.sku, { t: r.t, d: r.qty, sale: false });
  const hist = new Map();
  for (const a of avail) {
    const key = CHANNELS.indexOf(a.ch) * sc.skus + a.sku;
    if (!hist.has(key)) hist.set(key, []);
    hist.get(key).push(a);
  }
  const initial = (c, i) => sc.listed0[c][i] === 0 || sc.active0[c][i] === 0;
  const out = [];
  for (const [sku, list] of bySku) {
    list.sort((a, b) => a.t - b.t || Number(b.sale) - Number(a.sale));
    let truth = sc.stock0[sku];
    let open = null;
    const close = (until) => { if (open) { out.push({ ...open, until }); open = null; } };
    for (const e of list) {
      const before = truth;
      truth = Math.max(0, truth + e.d);
      if (e.sale && before > 0 && truth <= 0) open = { sku, tStart: e.t };
      else if (!e.sale && truth > 0) close(e.t);
    }
    close(Infinity);
  }
  return out.map((ep) => {
    const { sku, tStart, until } = ep;
    const finite = Number.isFinite(until);
    const h = [0, 1].map((c) => hist.get(c * sc.skus + sku));
    const stop = finite ? until : limit;
    const stamps = [...new Set(h.flatMap((x) => (x ?? []).map((a) => a.t).filter((t) => t > tStart && t < stop)))].sort((a, b) => a - b);
    const bounds = [tStart, ...stamps, stop];
    const mode = sc.zeroMode[sku] === 1 ? "END_LISTING" : "QTY_ZERO";
    for (let n = 0; n < bounds.length - 1; n++) {
      if (!offAt(h[0], initial(0, sku), bounds[n]) || !offAt(h[1], initial(1, sku), bounds[n])) continue;
      const k = Math.max(1, Math.ceil((bounds[n] - tStart) / cadence));
      const readAt = tStart + k * cadence;
      // Seen before the state changes or the offer is restocked; for the last stretch
      // of an open episode the answer must also arrive inside the final window.
      const seen = !finite && n === bounds.length - 2 ? readAt + cost <= limit : readAt < bounds[n + 1];
      if (seen) return { sku, mode, tStart, outcome: "CONFIRMED", ms: k * cadence + cost, reads: k };
    }
    return { sku, mode, tStart, outcome: finite ? "SUPERSEDED" : "UNCONFIRMED", ms: null, reads: Math.max(0, Math.floor((stop - tStart) / cadence)) };
  });
}

// What each requested fault actually did, counted from the trace alone.
export function exposureOf(trace) {
  const count = { storm: 0, outage: 0, quota: 0, kills: 0, restarts: 0, lostAnswers: 0 };
  for (const e of trace) {
    if (e.k === "REQ") {
      if (e.org === "main" && e.ch === "A" && e.cause in count) count[e.cause]++;
      if (e.lost) count.lostAnswers++;
    } else if (e.k === "KILL" && e.cause !== "RESTART") count.kills++;
    else if (e.k === "RESTART") count.restarts++;
  }
  return count;
}

const NEEDS = { RATE_LIMIT: ["storm"], OUTAGE: ["outage"], QUOTA: ["quota"], KILL: ["kills"], RESTART: ["restarts"], ALL: ["storm", "outage", "quota", "kills", "restarts"] };
const TARGETS_MAIN = new Set(["storm", "outage", "quota"]); // these hit channel A of the main org only

// A fault that touched nothing proves nothing. When it applies and left no mark, the run fails.
export function exposureGuard(config, exposure) {
  const layout = config.layout ?? "shared";
  const required = (NEEDS[config.fault] ?? []).filter((name) => layout !== "control" || !TARGETS_MAIN.has(name));
  return { required, missing: required.filter((name) => exposure[name] === 0) };
}

// The independent read of every write request: which of them belong to one intent.
// A retry reuses its key. A request with another key for the same offer and the
// same payload, with no sale or restock of the SKU in between, is the same intent.
function intents(writes, touch) {
  const byKey = new Map();
  const last = new Map();
  let n = 0;
  for (const r of writes) {
    const offer = `${r.ch}|${r.sku}`;
    const prev = last.get(offer);
    let id;
    if (byKey.has(r.key)) id = byKey.get(r.key);
    else if (prev && prev.wk === r.wk && prev.wq === r.wq && !between(touch.get(r.sku) ?? [], prev.t, r.t)) id = prev.id;
    else id = ++n;
    byKey.set(r.key, id);
    last.set(offer, { id, wk: r.wk, wq: r.wq, t: r.t });
  }
  return { count: n, byKey };
}

function checkOrg(org, data, run, report) {
  const { sc, claims, scan } = org;
  const bad = (code, detail) => report.push({ code, org: org.id, detail });
  const prefix = `${org.id}|`;
  const sub = `${org.id}:`;
  const owns = (key) => { const parts = String(key).split("|"); return parts[0] === org.id || parts[1] === org.id; };
  const inRange = (sku) => sku >= 0 && sku < sc.skus;

  // Duplicate effects: by key, and by the intent behind the key.
  const keys = new Map();
  for (const e of data.EFFECT) {
    keys.set(e.key, (keys.get(e.key) ?? 0) + 1);
    if (!e.key.startsWith(prefix) || e.org !== org.id || !inRange(e.sku)) bad("CROSS_ORG", `effect ${e.key}`);
  }
  for (const r of data.REQ) if (r.org !== org.id || !owns(r.key)) bad("CROSS_ORG", `request ${r.key}`);
  const dups = [...keys].filter(([, n]) => n > 1);
  if (dups.length) bad("DUP_EFFECT", `${dups.length} keys, e.g. ${dups.slice(0, EXAMPLES).map(([k, n]) => `${k} x${n}`).join(", ")}`);

  const touch = new Map(); // sorted times at which the true stock of a SKU changed
  for (const s of data.SALE) { if (!touch.has(s.sku)) touch.set(s.sku, []); touch.get(s.sku).push(s.t); }
  for (const r of sc.restocks) { if (!touch.has(r.sku)) touch.set(r.sku, []); touch.get(r.sku).push(r.t); }
  for (const list of touch.values()) list.sort((a, b) => a - b);
  const byTime = (a, b) => a.t - b.t; // stable: a genuine trace is already in this order
  const lastEffect = new Map();
  const repeated = [];
  for (const e of [...data.EFFECT].sort(byTime)) {
    const offer = `${e.ch}|${e.sku}`;
    const prev = lastEffect.get(offer);
    if (prev && prev.op === e.op && prev.qty === e.qty && !between(touch.get(e.sku) ?? [], prev.t, e.t)) repeated.push(`${offer} ${e.key}`);
    lastEffect.set(offer, e);
  }
  if (repeated.length) bad("DUP_INTENT", `${repeated.length} effects repeat an earlier one, e.g. ${repeated.slice(0, EXAMPLES).join(", ")}`);

  // Orders: one allocation per sale, none without a sale.
  const sales = new Map(data.SALE.map((s) => [s.id, s]));
  const allocs = new Map();
  const doubled = [];
  for (const a of data.ALLOC) {
    if (allocs.has(a.id)) doubled.push(a.id);
    else allocs.set(a.id, a);
    if (!a.id.startsWith(sub) || !inRange(a.sku)) bad("CROSS_ORG", `allocation ${a.id}`);
    if (!(a.alloc >= 0 && a.alloc <= a.qty && a.alloc + a.short === a.qty)) bad("DOUBLE_ALLOC", `bad split ${a.id}`);
  }
  if (doubled.length) bad("DOUBLE_ALLOC", `${doubled.length} orders, e.g. ${doubled.slice(0, EXAMPLES).join(", ")}`);
  const missing = [...sales.keys()].filter((id) => !allocs.has(id));
  if (missing.length) bad("ALLOC_MISSING", `${missing.length} orders, e.g. ${missing.slice(0, EXAMPLES).join(", ")}`);
  const phantom = [...allocs.values()].filter((a) => sales.get(a.id)?.qty !== a.qty || sales.get(a.id)?.sku !== a.sku || a.t < sales.get(a.id)?.t);
  if (phantom.length) bad("ALLOC_PHANTOM", `${phantom.length} orders, e.g. ${phantom.slice(0, EXAMPLES).map((a) => a.id).join(", ")}`);

  const applied = new Map();
  const credits = new Map(sc.restocks.map(r => [r.id, r]));
  for (const r of data.RESTOCK) {
    applied.set(r.id, (applied.get(r.id) ?? 0) + 1);
    const expected = credits.get(r.id);
    if (!expected || expected.qty !== r.qty || expected.sku !== r.sku || r.t < expected.t)
      bad("RESTOCK", "Restock does not match the source event " + r.id);
  }
  const restockBad = sc.restocks.filter((r) => applied.get(r.id) !== 1);
  if (restockBad.length || applied.size !== sc.restocks.length) bad("RESTOCK", `${restockBad.length} restocks not applied exactly once`);

  // Per-order truth, recomputed: the stock authority works through the committed
  // allocations and restocks in commit order. What an order gets is what is left
  // (never the connector's own report of it). Whatever it is short is the truth
  // for interventions and for the final state of every offer, short or not.
  const stock = Int32Array.from(sc.stock0);
  const doneAlloc = new Set();
  const doneRestock = new Set();
  const shortTruth = new Map();
  const wrong = [];
  for (const e of data.LEDGER) {
    if (!inRange(e.sku)) continue;
    if (e.k === "RESTOCK") {
      if (doneRestock.has(e.id)) continue;
      doneRestock.add(e.id);
      const credit = credits.get(e.id);
      if (credit) stock[credit.sku] += credit.qty;
    } else {
      if (doneAlloc.has(e.id)) continue;
      doneAlloc.add(e.id);
      const asked = sales.get(e.id)?.qty ?? e.qty;
      const give = Math.min(asked, stock[e.sku]);
      stock[e.sku] -= give;
      if (asked > give) shortTruth.set(e.id, asked - give);
      if (e.alloc !== give || e.short !== asked - give) wrong.push(`${e.id} reported ${e.alloc}/${e.short}, truth ${give}/${asked - give}`);
    }
  }
  if (wrong.length) bad("ALLOC_WRONG", `${wrong.length} orders, e.g. ${wrong.slice(0, EXAMPLES).join("; ")}`);

  const unbalanced = [];
  for (let i = 0; i < sc.skus; i++) if (stock[i] !== claims.ledger[i] || claims.ledger[i] < 0) unbalanced.push(i);
  if (unbalanced.length) bad("CONSERVATION", `${unbalanced.length} SKUs, e.g. ${unbalanced.slice(0, EXAMPLES).join(", ")}`);

  // A person is called for exactly the orders that are really short, by the amount they are short.
  const claimed = new Map();
  let clones = 0;
  for (const iv of claims.interventions) { if (claimed.has(iv.id)) clones++; claimed.set(iv.id, iv.short); }
  const off = [...shortTruth].filter(([id, short]) => claimed.get(id) !== short).map(([id]) => id)
    .concat([...claimed.keys()].filter((id) => !shortTruth.has(id)));
  if (off.length || clones) bad("INTERVENTIONS", `${off.length + clones} interventions do not match the orders that are short, e.g. ${off.slice(0, EXAMPLES).join(", ")}`);

  // Final state of every offer of both channels against the recomputed stock, short or not.
  let drift = 0;
  const examples = [];
  for (let i = 0; i < sc.skus; i++) {
    for (const c of [0, 1]) {
      const closed = !scan[c].active[i] || scan[c].qty[i] === 0;
      if (stock[i] > 0 ? closed || scan[c].qty[i] !== stock[i] : !closed) {
        drift++;
        if (examples.length < EXAMPLES) examples.push(`${CHANNELS[c]}:${i} qty ${scan[c].qty[i]} active ${scan[c].active[i]} expected ${stock[i]}`);
      }
    }
  }
  if (drift) bad("STATE_MISMATCH", `${drift} offers, e.g. ${examples.join("; ")}`);

  // Billing: unique operations, counted by intent and not by the key the connector chose.
  const writes = data.REQ.filter((r) => r.op === "WRITE").sort(byTime);
  const { count: writeIntents } = intents(writes, touch);
  const logical = new Set([...data.REQ.filter((r) => r.op !== "WRITE" && r.op !== "READBACK").map((r) => r.key), ...[...allocs.keys()].map((id) => `order|${id}`), ...data.RESTOCK.map((r) => `restock|${r.id}`)]);
  if (claims.meterUnits !== logical.size + writeIntents) bad("METER", `meter ${claims.meterUnits}, unique operations ${logical.size + writeIntents}`);

  // An applied request whose answer never reached the commit is `lost`, and nothing else is.
  const commits = new Map(data.COMMIT.map((c) => [c.turn, c]));
  const effectAt = new Set(data.EFFECT.map((e) => `${e.key}@${e.t}`));
  const unflagged = data.REQ.filter((r) => {
    const commit = commits.get(r.turn);
    const expect = !commit || commit.lost === true;
    const silentApply = effectAt.has(`${r.key}@${r.t}`) && !r.dup && r.st !== "SUCCESS";
    return r.lost !== (expect || silentApply);
  });
  if (unflagged.length) bad("LOST_FLAG", `${unflagged.length} requests, e.g. ${unflagged.slice(0, EXAMPLES).map((r) => r.key).join(", ")}`);

  // No commit may land after the lease it was made under has run out.
  const late = data.COMMIT.filter((c) => c.claimEnd !== undefined && c.t >= c.claimEnd);
  if (late.length) bad("LEASE_COMMIT", `${late.length} commits after the lease, e.g. ${late.slice(0, EXAMPLES).map((c) => c.turn).join(", ")}`);

  if (!claims.converged) bad("UNCONVERGED", "connector still has work");

  const found = episodes(sc, data.SALE, data.AVAIL, run.model, run.simEndMs);
  const open = found.filter((e) => e.outcome === "UNCONFIRMED");
  if (open.length) bad("ZERO_UNCONFIRMED", `${open.length} sale-outs, e.g. sku ${open.slice(0, EXAMPLES).map((e) => e.sku).join(", ")}`);
  return { episodes: found };
}

export function verifyRun(run) {
  const violations = [];
  const byOrg = group(run.trace);
  const result = { episodes: {} };
  if (!run.converged) violations.push({ code: "UNCONVERGED", org: "*", detail: `no convergence by ${run.simEndMs} ms` });
  for (const org of run.orgs) {
    const data = byOrg.get(org.id) ?? Object.fromEntries(KINDS.map((k) => [k, []]));
    result.episodes[org.id] = checkOrg(org, data, run, violations).episodes;
  }
  const ids = new Set(run.orgs.map((o) => o.id));
  for (const event of run.trace) if (event.org !== undefined && !ids.has(event.org)) violations.push({ code: "CROSS_ORG", org: event.org, detail: "unknown org in trace" });
  const exposure = exposureOf(run.trace);
  const guard = exposureGuard(run.config, exposure);
  if (guard.missing.length) violations.push({ code: "FAULT_UNEXPOSED", org: "*", detail: `fault ${run.config.fault} left no trace: ${guard.missing.join(", ")}` });
  return { violations, exposure: { ...exposure, required: guard.required, missing: guard.missing }, ...result };
}

// Deliberately planted faults. The oracle must flag every one, or a zero
// elsewhere proves nothing. Each returns a corrupted copy; the run is untouched.
// A control that cannot be planted in the given run throws: it never passes silently.
const first = (run, kind, test = () => true) => {
  const found = run.trace.find((e) => e.k === kind && test(e));
  if (!found) throw new Error(`NOT_PLANTABLE no ${kind} to corrupt`);
  return found;
};
const withTrace = (run, trace) => ({ ...run, trace });
const noOrg = (run) => run.orgs.find((o) => o.id === "main") ?? run.orgs[0];
const mapOrg = (run, change) => ({ ...run, orgs: run.orgs.map((o) => (o !== noOrg(run) ? o : change(o))) });
const live = (org) => [...org.scan[0].qty.keys()].find((i) => org.scan[0].qty[i] > 0 && org.scan[0].active[i]);
const lostWrite = (run) => first(run, "REQ", (e) => e.op === "WRITE" && e.lost && e.org === noOrg(run).id && run.trace.some((x) => x.k === "EFFECT" && x.key === e.key));
const quiet = (run, req, at) => !run.trace.some((e) => e.k === "SALE" && e.org === req.org && e.sku === req.sku && e.t > req.t && e.t <= at)
  && !run.orgs.find((o) => o.id === req.org).sc.restocks.some((r) => r.sku === req.sku && r.t > req.t && r.t <= at);

export const NEGATIVE_CONTROLS = Object.freeze({
  DUP_EFFECT: { expect: ["DUP_EFFECT"], plant: (run) => withTrace(run, [...run.trace, { ...first(run, "EFFECT") }]) },
  DOUBLE_ALLOC: { expect: ["DOUBLE_ALLOC"], plant: (run) => withTrace(run, [...run.trace, { ...first(run, "ALLOC") }]) },
  CROSS_ORG: {
    expect: ["CROSS_ORG"],
    plant: (run) => {
      const target = first(run, "EFFECT");
      const other = run.orgs.find((o) => o.id !== target.org)?.id ?? "stranger";
      return withTrace(run, run.trace.map((e) => (e === target ? { ...e, org: other } : e)));
    },
  },
  ALLOC_MISSING: { expect: ["ALLOC_MISSING"], plant: (run) => { const gone = first(run, "ALLOC"); return withTrace(run, run.trace.filter((e) => e !== gone)); } },
  STATE_MISMATCH: {
    expect: ["STATE_MISMATCH"],
    plant: (run) => mapOrg(run, (o) => {
      const sku = live(o);
      return { ...o, scan: [{ ...o.scan[0], qty: o.scan[0].qty.map((q, i) => (i === sku ? q + 1 : q)) }, o.scan[1]] };
    }),
  },
  // A SKU that went short is not excused from the final comparison.
  STATE_MISMATCH_SHORT: {
    expect: ["STATE_MISMATCH"],
    plant: (run) => {
      const short = first(run, "ALLOC", (e) => e.short > 0 && e.org === noOrg(run).id);
      return mapOrg(run, (o) => ({ ...o, scan: [o.scan[0], { qty: o.scan[1].qty.map((q, i) => (i === short.sku ? q + 1 : q)), active: o.scan[1].active.map((a, i) => (i === short.sku ? 1 : a)) }] }));
    },
  },
  CONSERVATION: { expect: ["CONSERVATION"], plant: (run) => mapOrg(run, (o) => ({ ...o, claims: { ...o.claims, ledger: o.claims.ledger.map((q, i) => (i ? q : q + 1)) } })) },
  METER: { expect: ["METER"], plant: (run) => mapOrg(run, (o) => ({ ...o, claims: { ...o.claims, meterUnits: o.claims.meterUnits + 1 } })) },
  ZERO_UNCONFIRMED: {
    expect: ["ZERO_UNCONFIRMED"],
    plant: (run) => {
      const org = noOrg(run);
      return withTrace(run, [...run.trace, { k: "SALE", t: run.simEndMs + 1, org: org.id, ch: "A", id: `${org.id}:planted`, sku: live(org), qty: 1_000_000 }]);
    },
  },
  // Both channels do close, but only after the final observation window: not a confirmation.
  CONFIRM_BEYOND_END: {
    expect: ["ZERO_UNCONFIRMED"],
    plant: (run) => {
      const org = noOrg(run);
      const sku = live(org);
      const late = run.simEndMs + (run.model.finalObserveMs ?? MODEL.finalObserveMs) + 500;
      return withTrace(run, [...run.trace,
        { k: "SALE", t: run.simEndMs - 10, org: org.id, ch: "A", id: `${org.id}:late`, sku, qty: 1_000_000 },
        { k: "AVAIL", t: late, org: org.id, ch: "A", sku, off: true }, { k: "AVAIL", t: late, org: org.id, ch: "B", sku, off: true }]);
    },
  },
  // The answer was lost, the write was applied, and the connector wrote again under a new key.
  DUP_INTENT: {
    expect: ["DUP_INTENT", "METER"],
    plant: (run) => {
      const req = lostWrite(run);
      const at = req.t + 1;
      if (!quiet(run, req, at)) throw new Error("NOT_PLANTABLE a sale or restock in between");
      const key = `${req.key}#again`;
      return withTrace(mapOrg(run, (o) => ({ ...o, claims: { ...o.claims, meterUnits: o.claims.meterUnits + 1 } })), [...run.trace,
        { ...req, t: at, key, turn: "planted", lost: true, st: "SUCCESS" },
        { k: "EFFECT", t: at, org: req.org, ch: req.ch, key, sku: req.sku, op: req.wk, qty: req.wq }]);
    },
  },
  // A refused request retried under a new key is still one operation, and must be billed once.
  NEW_KEY_RETRY: {
    expect: ["METER"],
    plant: (run) => {
      const req = first(run, "REQ", (e) => e.op === "WRITE" && e.st !== "SUCCESS" && !e.lost && e.cause && e.org === noOrg(run).id);
      const at = req.t + 1;
      if (!quiet(run, req, at)) throw new Error("NOT_PLANTABLE a sale or restock in between");
      return withTrace(mapOrg(run, (o) => ({ ...o, claims: { ...o.claims, meterUnits: o.claims.meterUnits + 1 } })), [...run.trace,
        { ...req, t: at, key: `${req.key}#new`, turn: "planted", lost: true, st: "UNAVAILABLE", cause: undefined }]);
    },
  },
  // The connector hides a shortage: full allocation, no intervention.
  ALLOC_WRONG: {
    expect: ["ALLOC_WRONG"],
    plant: (run) => {
      const target = first(run, "ALLOC", (e) => e.short > 0 && e.org === noOrg(run).id);
      return withTrace(run, run.trace.map((e) => (e === target ? { ...e, alloc: e.qty, short: 0 } : e)));
    },
  },
  INTERVENTION_WRONG: {
    expect: ["INTERVENTIONS"],
    plant: (run) => {
      const org = noOrg(run);
      const fine = first(run, "ALLOC", (e) => e.short === 0 && e.org === org.id);
      return mapOrg(run, (o) => ({ ...o, claims: { ...o.claims, interventions: [...o.claims.interventions, { reason: "OVERSOLD_ORDER", id: fine.id, sku: fine.sku, short: 1 }] } }));
    },
  },
  // An applied write reported as an ordinary answer.
  LOST_FLAG: {
    expect: ["LOST_FLAG"],
    plant: (run) => { const target = lostWrite(run); return withTrace(run, run.trace.map((e) => (e === target ? { ...e, lost: false } : e))); },
  },
  // A commit that landed once the lease had run out.
  LEASE_COMMIT: {
    expect: ["LEASE_COMMIT"],
    plant: (run) => {
      const target = first(run, "COMMIT", (e) => e.org === noOrg(run).id);
      return withTrace(run, run.trace.map((e) => (e === target ? { ...e, claimEnd: e.t } : e)));
    },
  },
  // The requested fault left no mark at all.
  FAULT_UNEXPOSED: {
    expect: ["FAULT_UNEXPOSED"],
    plant: (run) => {
      first(run, "REQ", (e) => e.cause === "storm");
      return withTrace(run, run.trace.filter((e) => !(e.k === "REQ" && e.cause === "storm")));
    },
  },
});
