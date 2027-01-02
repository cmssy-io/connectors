// @ts-check
// Offline rehearsal of adopting existing adverts and running ONE bulk operation.
// Pure simulation: no HTTP, no credentials. Nothing here proves real OLX behavior.
// Assumed (unverified) about OLX: no remote idempotency key, revision-like compare-and-set
// may not exist. All limits below (title/description sizes, stock age) are LOCAL SIMULATION
// POLICY, not OLX rules. Every write is read back; an unacknowledged or unchanged outcome is
// quarantined for a human, never blindly resent.
import { createHash } from "node:crypto";

/** @typedef {"price"|"content"|"pause"|"resume"|"end"|"delivery"} Op */
/** @typedef {{id:number, sellerId:string, externalId?:string, status:string, deliveryQty:number, deliveryEnabled?:boolean, revision:number, categoryId:string, priceMinor:number, dims:number[]|null, title:string, description:string}} Ad */
/** @typedef {{availableUnits:number, observedAt:number, sourceRevision:number, source:string, consecutiveZero?:number}} Stock */
/** @typedef {{minPriceMinor?:number, maxPriceMinor:number, maxDims:number[]}} Category */
/** @typedef {{accounts:Set<string>, categories:Map<string,Category>}} Policy */
/** @typedef {{id:string, sellerId:string, permissions:Set<string>}} Account */
/** @typedef {{id:string, op:string, reason?:string|null, patch?:Record<string,unknown>, costPerItemMinor?:number|null}} RawRequest */
/** @typedef {{id:string, op:Op, reason:string|null, patch:Record<string,unknown>, costPerItemMinor:number|null}} Request */
/** @typedef {{sellerId:string, adId:number, reason:string, planDigest:string, revision:number, inactiveVerified:boolean, stockRevision:number|null, stockUnits:number, source:string, accountId:string, verifiedAt:number}} Receipt */
/** @typedef {{maxItems:number, maxCostMinor?:number|null, debounce?:number, stockMaxAgeMs?:number}} Limits */
/** @typedef {{maxItems:number, maxCostMinor:number|null, debounce:number, stockMaxAgeMs:number}} NormLimits */
/** @typedef {{request:Request, account:Account, policy:Policy, receipt?:Receipt, cause?:string, stock?:Stock, now:number, limits:NormLimits}} Env */
/** @typedef {{key:string, adId:number, expectedRevision:number, costMinor:number, stockRevision:number|null, stockSource:string|null}} Item */
/** @typedef {{key:string, code:string}} Exception */
/** @typedef {{id:string, sellerId:string, accountId:string, grants:string[], policy:unknown, limits:NormLimits, request:Request, createdAt:number, items:Item[], exceptions:Exception[], costMinor:number, limitBreaches:string[], withinLimits:boolean}} PlanBody */
/** @typedef {PlanBody & {digest:string}} Plan */
/** @typedef {{status:string, priceMinor:number, title:string, description:string, deliveryEnabled:boolean}} Tracked */
/** @typedef {{op:Op, expectedRevision:number, before:Tracked, stockRevision:number|null, stockSource:string|null, accountId:string, at:number}} Pending */
/** @typedef {{planDigest:string, planId:string, sellerId:string, done:Record<string,number>, skipped:Record<string,string>, review:Record<string,string>, pending:Record<string,Pending>, receipts:Record<string,Receipt>, counters:{attempts:number, writes:number, rateLimited:number, forbidden:number}}} State */
/** @typedef {{sellerId:string, adId:number, op:Op, patch:Record<string,unknown>, expectedRevision:number}} WriteRequest */
/** @typedef {{read:(sellerId:string, adId:number)=>Promise<Ad|null>|Ad|null, write:(w:WriteRequest)=>Promise<unknown>|unknown}} Remote */
/** @typedef {{account:Account, policy:Policy, receipts?:Record<string,Receipt>, knownCauses?:Map<string,string>, stock?:Map<string,Stock>}} Grants */
/** @typedef {{plan:Plan, approvedDigest:string, remote:Remote, state:State, live:()=>Grants, limits?:{maxWritesPerRun?:number}, sleep?:(ms:number)=>Promise<unknown>, killed?:()=>boolean, clock?:()=>number, onCheckpoint:(state:State)=>Promise<unknown>|unknown, onAfterWrite?:(key:string)=>unknown, maxRetries?:number}} ExecuteOptions */

export const OPS = /** @type {Op[]} */ (["price", "content", "pause", "resume", "end", "delivery"]);
export const REASONS = ["rule", "manual", "moderation", "expired", "paid"];
/** Delivery enabling is its own grant: it never allows resuming, and vice versa. */
export const PERMISSION = {
  price: "adverts:write",
  content: "adverts:write",
  pause: "adverts:write",
  resume: "adverts:write",
  end: "adverts:write",
  delivery: "delivery:write",
};
/** LOCAL SIMULATION POLICY (not OLX rules): text size limits and stock freshness. */
export const TITLE_MAX = 70;
export const DESCRIPTION_MAX = 9000;
export const DEFAULT_STOCK_MAX_AGE_MS = 5 * 60 * 1000;
const MAX_BACKOFF_MS = 60_000;
const PATCH_FIELDS = /** @type {Record<string,string[]>} */ ({
  price: ["priceMinor"],
  content: ["title", "description"],
});
/** Potentially paid: a missing cost is an exception, never a guess of zero. */
const PAID_OPS = new Set(["resume", "delivery"]);
const EDITABLE = new Set(["active", "paused"]);
const ID_PART = /^[\w-]{1,64}$/;
const REQUEST_ID = /^[\w.-]{1,64}$/;
const has = (/** @type {object} */ o, /** @type {string} */ k) => Object.hasOwn(o, k);

// ---- identity -------------------------------------------------------------------------

export const validSeller = (/** @type {unknown} */ s) => typeof s === "string" && ID_PART.test(s);
export const validAdId = (/** @type {unknown} */ n) => typeof n === "number" && Number.isSafeInteger(n) && n > 0;
/** Stable binding: seller + advert id. external_id is never an SKU. */
export const bindingKey = (/** @type {string} */ sellerId, /** @type {number} */ adId) => `${sellerId}:${adId}`;
const rawKey = (/** @type {any} */ ad) => `${ad?.sellerId}:${ad?.id}`;

/**
 * Keep only own, valid adverts. A key seen more than once is discarded in EVERY copy:
 * conflicting duplicates cannot be trusted, so none is written.
 * @param {string} sellerId @param {Ad[]} ads
 */
export function scopeAds(sellerId, ads) {
  const counts = new Map();
  for (const ad of ads) counts.set(rawKey(ad), (counts.get(rawKey(ad)) ?? 0) + 1);
  /** @type {Ad[]} */ const own = [];
  /** @type {{key:string, adId:number, code:string}[]} */ const rejected = [];
  for (const ad of ads) {
    const key = rawKey(ad);
    const code =
      !validSeller(ad?.sellerId) || !validAdId(ad?.id) ? "INVALID_ID"
      : ad.sellerId !== sellerId ? "FOREIGN_SELLER"
      : counts.get(key) > 1 ? "DUPLICATE"
      : null;
    if (code) rejected.push({ key, adId: ad?.id, code });
    else own.push(ad);
  }
  return { ads: own, rejected };
}

/** Read-only adoption. Returns bindings and rejects. SKU only from explicit map. */
export function adopt({ sellerId, adverts, skuByBinding = new Map() }) {
  if (!validSeller(sellerId)) throw new Error("Invalid seller");
  const { ads, rejected } = scopeAds(sellerId, adverts);
  const bindings = new Map();
  for (const ad of ads) {
    const key = bindingKey(sellerId, ad.id);
    bindings.set(key, { key, adId: ad.id, sku: skuByBinding.get(key) ?? null });
  }
  return { bindings, rejected: rejected.map((r) => ({ id: r.adId, key: r.key, reason: r.code })) };
}

// ---- facts, stock, qualification --------------------------------------------------------

/** Three separate facts: ad status, Przesyłki quantity, externally confirmed stock. @param {Ad} ad @param {Stock} [ev] */
export const facts = (ad, ev) => ({
  status: ad.status,
  deliveryQty: ad.deliveryQty,
  deliveryEnabled: ad.deliveryEnabled === true,
  revision: ad.revision,
  availableUnits: ev ? ev.availableUnits : null,
  stockRevision: ev ? ev.sourceRevision : null,
});

/**
 * Externally confirmed stock only; Przesyłki quantity is never consulted.
 * @param {{stock?:Stock,now:number,limits:{stockMaxAgeMs:number}}} env
 * @returns {{code:string, ev?:undefined}|{code?:undefined, ev:Stock}}
 */
export function freshStock(env) {
  const ev = env.stock;
  if (!ev) return { code: "STOCK_MISSING" };
  const ok =
    Number.isSafeInteger(ev.availableUnits) && ev.availableUnits >= 0 &&
    Number.isSafeInteger(ev.sourceRevision) && Number.isFinite(ev.observedAt) &&
    typeof ev.source === "string" && ev.source.trim() !== "" && ev.observedAt <= env.now;
  if (!ok) return { code: "STOCK_INVALID" };
  if (env.now - ev.observedAt > env.limits.stockMaxAgeMs) return { code: "STOCK_STALE" };
  return { ev };
}

const priceFits = (/** @type {number} */ price, /** @type {Category|undefined} */ cat) =>
  !!cat && Number.isSafeInteger(price) && price >= (cat.minPriceMinor ?? 1) && price <= cat.maxPriceMinor;

/**
 * Qualification per account, category, price and dimensions; delivery kept separate from permission.
 * @param {Ad} ad @param {Policy} policy @param {Account} account
 */
export function qualify(ad, policy, account) {
  const reasons = [];
  if (!policy.accounts.has(account.id)) reasons.push("ACCOUNT");
  if (account.sellerId !== ad.sellerId) reasons.push("SELLER");
  const cat = policy.categories.get(ad.categoryId);
  const delivery = [];
  if (!cat) delivery.push("CATEGORY");
  else {
    if (!priceFits(ad.priceMinor, cat)) delivery.push("PRICE");
    const d = ad.dims;
    if (!Array.isArray(d) || d.length !== 3 || d.some((v, i) => !(v > 0) || v > cat.maxDims[i]))
      delivery.push("DIMENSIONS");
  }
  return { permitted: reasons.length === 0, reasons, deliveryEligible: delivery.length === 0, deliveryReasons: delivery };
}

// ---- resume gate ------------------------------------------------------------------------

/** A receipt is bound to seller, advert AND the account that paused it. @param {Receipt|undefined} r @param {Ad} ad @param {string} [accountId] */
const receiptMatches = (r, ad, accountId) =>
  !!r && r.reason === "rule" && r.sellerId === ad.sellerId && r.adId === ad.id && typeof accountId === "string" && r.accountId === accountId;

/** @param {Receipt|undefined} r @returns {r is Receipt} */
const receiptComplete = (r) =>
  !!r && r.inactiveVerified === true && r.stockUnits === 0 && Number.isSafeInteger(r.stockRevision) &&
  typeof r.source === "string" && r.source !== "" && typeof r.accountId === "string" && r.accountId !== "" &&
  Number.isSafeInteger(r.revision) && typeof r.planDigest === "string" && r.planDigest !== "";

/**
 * Why was this advert withdrawn? Only a read-back receipt of ours says "rule".
 * Any known cause other than "rule" (manual, paid, unknown, garbage) blocks reactivation.
 * @param {Ad} ad @param {Receipt} [receipt] @param {string} [cause] @param {string} [accountId]
 */
export function withdrawnBy(ad, receipt, cause, accountId) {
  if (ad.status === "active") return null;
  if (ad.status === "expired") return "expired";
  if (ad.status === "moderated") return "moderation";
  if (cause && cause !== "rule") return REASONS.includes(cause) ? cause : "unknown";
  if (ad.status === "paused" && receiptMatches(receipt, ad, accountId)) return "rule";
  return "unknown";
}

/** A cost, when given, is a non-negative integer; potentially paid ops must give it. @param {unknown} c @param {boolean} required */
export function costProblem(c, required) {
  if (c === null || c === undefined) return required ? "COST_UNKNOWN" : null;
  return typeof c === "number" && Number.isSafeInteger(c) && c >= 0 ? null : "COST_INVALID";
}

/** Auto-resume costs must be KNOWN and exactly zero. @param {unknown} c */
export function costCode(c) {
  return costProblem(c, true) ?? (/** @type {number} */ (c) > 0 ? "COST_NONZERO" : null);
}

/** Resume only: rule-withdrawn, read-back receipt, unchanged, free, fresh newer stock. @param {Ad} ad @param {Env} env */
export function resumeVerdict(ad, env) {
  const no = (/** @type {string} */ code) => ({ ok: false, code });
  const q = qualify(ad, env.policy, env.account);
  if (!q.permitted) return no("NOT_PERMITTED");
  if (!q.deliveryEligible) return no("NOT_DELIVERABLE");
  const by = withdrawnBy(ad, env.receipt, env.cause, env.account.id);
  if (by !== "rule") return no("NOT_RULE_" + (by ?? "ACTIVE"));
  const r = env.receipt;
  if (!receiptComplete(r)) return no("NO_ZERO_RECEIPT");
  if (r.revision !== ad.revision) return no("DRIFT");
  const cost = costCode(env.request.costPerItemMinor);
  if (cost) return no(cost);
  const s = freshStock(env);
  if (s.code) return no(s.code);
  if (s.ev.source !== r.source) return no("STOCK_SOURCE_CHANGED"); // revisions of two sources are not comparable
  if (!(s.ev.availableUnits > 0)) return no("STILL_ZERO");
  if (!(s.ev.sourceRevision > /** @type {number} */ (r.stockRevision))) return no("STOCK_NOT_NEWER");
  return { ok: true, code: null };
}

// ---- per-operation judgement (shared by dry run and by the write-time recheck) ----------

function blocked(/** @type {Ad} */ ad) {
  if (EDITABLE.has(ad.status)) return null;
  switch (ad.status) {
    case "moderated": return "STATUS_MODERATED";
    case "expired": return "STATUS_EXPIRED";
    case "ended": return "STATUS_ENDED";
    default: return "STATUS_UNKNOWN";
  }
}
const okText = (/** @type {unknown} */ s, /** @type {number} */ max) =>
  typeof s === "string" && s.trim() !== "" && s.length <= max;

/** @type {Record<Op, (ad:Ad, env:Env)=>string|null>} */
const JUDGES = {
  price(ad, env) {
    const p = env.request.patch.priceMinor;
    if (blocked(ad)) return blocked(ad);
    if (typeof p !== "number" || !Number.isSafeInteger(p) || p <= 0) return "BAD_PRICE";
    if (p === ad.priceMinor) return "NO_CHANGE";
    if (ad.deliveryEnabled && !priceFits(p, env.policy.categories.get(ad.categoryId))) return "PRICE_BREAKS_DELIVERY";
    return null;
  },
  content(ad, env) {
    const { title, description } = env.request.patch;
    if (blocked(ad)) return blocked(ad);
    if (!okText(title, TITLE_MAX) || !okText(description, DESCRIPTION_MAX)) return "BAD_CONTENT";
    return title === ad.title && description === ad.description ? "NO_CHANGE" : null;
  },
  pause(ad, env) {
    if (ad.status !== "active") return "NOT_ACTIVE";
    if (env.request.reason !== "rule") return null;
    const s = freshStock(env);
    if (s.code) return s.code;
    if (s.ev.availableUnits !== 0) return "QTY_NOT_ZERO";
    return (s.ev.consecutiveZero ?? 0) < env.limits.debounce ? "ZERO_NOT_CONFIRMED" : null;
  },
  resume: (ad, env) => resumeVerdict(ad, env).code,
  end: (ad) => (ad.status === "ended" || ad.status === "expired" ? "ALREADY_FINAL" : blocked(ad)),
  delivery(ad, env) {
    if (blocked(ad)) return blocked(ad);
    if (ad.deliveryEnabled === true) return "NO_CHANGE";
    const q = qualify(ad, env.policy, env.account);
    if (!q.deliveryEligible) return "DELIVERY_" + q.deliveryReasons[0];
    const s = freshStock(env);
    if (s.code) return s.code;
    return s.ev.availableUnits > 0 ? null : "STOCK_ZERO";
  },
};

/** Single source of truth: null = may be written now. @param {Ad} ad @param {Env} env */
export function judge(ad, env) {
  const { request, account, policy } = env;
  if (!validAdId(ad.id) || ad.sellerId !== account.sellerId) return "FOREIGN_SELLER";
  if (!account.permissions.has(PERMISSION[request.op])) return "MISSING_PERMISSION";
  if (!policy.accounts.has(account.id)) return "ACCOUNT";
  // Every op honors a known cost; delivery and resume may cost money, so theirs is mandatory.
  // Resume additionally demands exactly zero inside resumeVerdict.
  if (request.op !== "resume") {
    const bad = costProblem(request.costPerItemMinor, PAID_OPS.has(request.op));
    if (bad) return bad;
  }
  return JUDGES[request.op](ad, env);
}

// ---- request, plan, digest --------------------------------------------------------------

/** @template T @param {T} o @returns {T} */
function deepFreeze(o) {
  if (o && typeof o === "object" && !Object.isFrozen(o)) {
    Object.freeze(o);
    for (const v of Object.values(o)) deepFreeze(v);
  }
  return o;
}

const canon = (/** @type {unknown} */ v) =>
  JSON.stringify(v, (_, x) =>
    x && typeof x === "object" && !Array.isArray(x)
      ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : x,
  );

/** Whitelist: unknown patch fields are rejected, never copied. @param {Op} op @param {Record<string,unknown>} patch */
function pickPatch(op, patch) {
  const allowed = PATCH_FIELDS[op] ?? [];
  const extra = Object.keys(patch).filter((k) => !allowed.includes(k));
  if (extra.length) throw new Error("Unknown patch field: " + extra.join(","));
  return Object.fromEntries(allowed.filter((k) => has(patch, k)).map((k) => [k, patch[k]]));
}

/** @param {RawRequest} raw @returns {Request} */
export function normalizeRequest(raw) {
  const op = OPS.find((o) => o === raw?.op);
  if (!op) throw new Error("Unknown operation");
  if (typeof raw.id !== "string" || !REQUEST_ID.test(raw.id)) throw new Error("Invalid request id");
  const reason = op === "pause" ? (raw.reason ?? "manual") : null;
  if (reason !== null && reason !== "rule" && reason !== "manual") throw new Error("Invalid pause reason");
  const cost = raw.costPerItemMinor;
  return deepFreeze({
    id: raw.id,
    op,
    reason,
    patch: pickPatch(op, raw.patch ?? {}),
    costPerItemMinor: /** @type {number|null} */ (cost === undefined || cost === null ? null : cost), // validated per item
  });
}

/** @param {Limits} l @returns {NormLimits} */
function normalizeLimits(l) {
  if (!Number.isSafeInteger(l?.maxItems) || l.maxItems < 1) throw new Error("limits.maxItems required");
  const debounce = l.debounce ?? 2;
  const stockMaxAgeMs = l.stockMaxAgeMs ?? DEFAULT_STOCK_MAX_AGE_MS;
  if (!Number.isSafeInteger(debounce) || debounce < 1) throw new Error("limits.debounce invalid");
  if (!(stockMaxAgeMs > 0)) throw new Error("limits.stockMaxAgeMs invalid");
  return { maxItems: l.maxItems, maxCostMinor: l.maxCostMinor ?? null, debounce, stockMaxAgeMs };
}

const policySnapshot = (/** @type {Policy} */ policy) => ({
  accounts: [...policy.accounts].sort(),
  categories: [...policy.categories]
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([id, c]) => ({ id, min: c.minPriceMinor ?? 1, max: c.maxPriceMinor, dims: [...c.maxDims] })), // copy: sealing the plan must not freeze caller policy
});

/** Digest over every input that drives writes. @param {PlanBody} p */
export function planDigest(p) {
  const { sellerId, accountId, grants, policy, limits, request, createdAt, items, exceptions, costMinor, limitBreaches, withinLimits, id } = p;
  return createHash("sha256")
    .update(canon({ v: 1, id, sellerId, accountId, grants, policy, limits, request, createdAt, items, exceptions, costMinor, limitBreaches, withinLimits }))
    .digest("hex");
}

const breachesOf = (/** @type {Item[]} */ items, /** @type {number} */ cost, /** @type {NormLimits} */ lim) => {
  const out = [];
  if (items.length > lim.maxItems) out.push("MAX_ITEMS");
  if (lim.maxCostMinor !== null && cost > lim.maxCostMinor) out.push("MAX_COST");
  return out;
};
const sumCost = (/** @type {Item[]} */ items) => items.reduce((n, i) => n + i.costMinor, 0);

/**
 * Dry run: one bulk action, exceptions, cost, limits. Writes nothing. Returns a frozen,
 * digest-sealed plan; the digest is what a human approves.
 * @param {{request:RawRequest, ads:Ad[], receipts?:Record<string,Receipt>, knownCauses?:Map<string,string>, stock?:Map<string,Stock>, policy:Policy, account:Account, limits:Limits, now?:number}} o
 * @returns {Plan}
 */
export function plan({ request: raw, ads, receipts = {}, knownCauses = new Map(), stock = new Map(), policy, account, limits, now = Date.now() }) {
  const request = normalizeRequest(raw);
  const lim = normalizeLimits(limits);
  if (!validSeller(account.sellerId)) throw new Error("Invalid seller");
  const scoped = scopeAds(account.sellerId, ads);
  const usesStock = request.op === "resume" || request.op === "delivery" || (request.op === "pause" && request.reason === "rule");
  /** @type {Exception[]} */ const exceptions = scoped.rejected.map((r) => ({ key: r.key, code: r.code }));
  /** @type {Item[]} */ const items = [];
  for (const ad of scoped.ads) {
    const key = bindingKey(ad.sellerId, ad.id);
    const env = { request, account, policy, receipt: receipts[key], cause: knownCauses.get(key), stock: stock.get(key), now, limits: lim };
    const code = judge(ad, env);
    if (code) exceptions.push({ key, code });
    else
      items.push({
        key,
        adId: ad.id,
        expectedRevision: ad.revision,
        costMinor: request.costPerItemMinor ?? 0, // judge() guarantees a valid integer or none
        stockRevision: usesStock ? (env.stock?.sourceRevision ?? null) : null,
        stockSource: usesStock ? (env.stock?.source ?? null) : null,
      });
  }
  const costMinor = sumCost(items);
  const limitBreaches = breachesOf(items, costMinor, lim);
  /** @type {PlanBody} */
  const body = {
    id: `${request.op}:${request.id}`,
    sellerId: account.sellerId,
    accountId: account.id,
    grants: [...account.permissions].sort(),
    policy: policySnapshot(policy),
    limits: lim,
    request,
    createdAt: now,
    items,
    exceptions,
    costMinor,
    limitBreaches,
    withinLimits: limitBreaches.length === 0,
  };
  return deepFreeze({ ...body, digest: planDigest(body) });
}

// ---- in-memory stand-in for the remote side ------------------------------------------------

const httpError = (/** @type {number} */ status, /** @type {object} */ extra = {}) =>
  Object.assign(new Error(String(status)), { status, ...extra });

/** @type {Record<Op, (a:Ad, patch:Record<string,unknown>)=>void>} */
const APPLY = {
  price: (a, p) => { a.priceMinor = /** @type {number} */ (p.priceMinor); },
  content(a, p) {
    if (typeof p.title === "string") a.title = p.title;
    if (typeof p.description === "string") a.description = p.description;
  },
  pause: (a) => { a.status = "paused"; },
  resume: (a) => { a.status = "active"; },
  end: (a) => { a.status = "ended"; },
  delivery: (a) => { a.deliveryEnabled = true; },
};

/**
 * Never real OLX. Keyed by seller+id, compare-and-set on revision, NO idempotency key.
 * faults: "read:<key>" | "write:<key>" -> "forbidden" | "timeout-before" | "timeout-after" (one shot).
 * @param {Ad[]} ads @param {{rateLimitEvery?:number, faults?:Map<string,string>}} [opts]
 */
export function createSimRemote(ads, { rateLimitEvery = 0, faults = new Map() } = {}) {
  /** @type {Map<string,Ad>} */ const store = new Map();
  for (const a of ads) if (!store.has(rawKey(a))) store.set(rawKey(a), { ...a });
  const log = { reads: 0, writes: 0, throttled: 0 };
  let calls = 0;
  const gate = () => {
    calls++;
    if (rateLimitEvery && calls % rateLimitEvery === 0) {
      log.throttled++;
      throw httpError(429, { retryAfterMs: 10 });
    }
  };
  const fault = (/** @type {string} */ k) => {
    const mode = faults.get(k);
    faults.delete(k);
    return mode;
  };
  return {
    log,
    store,
    read(/** @type {string} */ sellerId, /** @type {number} */ adId) {
      gate();
      if (fault(`read:${bindingKey(sellerId, adId)}`) === "forbidden") throw httpError(403);
      log.reads++;
      const a = store.get(bindingKey(sellerId, adId));
      return a ? { ...a } : null;
    },
    write(/** @type {WriteRequest} */ { sellerId, adId, op, patch, expectedRevision }) {
      gate();
      const key = bindingKey(sellerId, adId);
      const mode = fault(`write:${key}`);
      if (mode === "forbidden") throw httpError(403);
      if (mode === "timeout-before") throw httpError(504);
      const a = store.get(key);
      if (!a) throw httpError(404);
      if (a.revision !== expectedRevision) throw httpError(409);
      if (!has(APPLY, op)) throw httpError(400);
      APPLY[op](a, patch);
      a.revision++;
      log.writes++;
      if (mode === "timeout-after") throw httpError(504);
      return { applied: true, sellerId, adId, revision: a.revision };
    },
  };
}

// ---- journal and executor -----------------------------------------------------------------

/** Journal bound to ONE sealed plan; reuse for anything else is refused. @param {Plan} p @returns {State} */
export function newState(p) {
  return {
    planDigest: p.digest,
    planId: p.id,
    sellerId: p.sellerId,
    done: {},
    skipped: {},
    review: {},
    pending: {},
    receipts: {},
    counters: { attempts: 0, writes: 0, rateLimited: 0, forbidden: 0 },
  };
}

/** @param {Plan} p @param {string} approved */
function assertApproved(p, approved) {
  const actual = planDigest(p);
  if (actual !== p.digest) throw new Error("Plan digest mismatch: plan was modified");
  if (approved !== actual) throw new Error("Plan was not approved");
  if (p.items.some((i) => !Number.isSafeInteger(i.costMinor) || i.costMinor < 0)) throw new Error("Plan has invalid item cost");
  const breaches = breachesOf(p.items, sumCost(p.items), p.limits);
  if (breaches.length) throw new Error("Plan exceeds limits: " + breaches);
}

/** @param {Plan} p @param {State} s */
function assertJournal(p, s) {
  if (s?.planDigest !== p.digest || s.sellerId !== p.sellerId || s.planId !== p.id)
    throw new Error("Journal belongs to another plan");
}

const settled = (/** @type {State} */ s, /** @type {string} */ k) => has(s.done, k) || has(s.skipped, k) || has(s.review, k);

/** Grants gone since approval: stop the run, do not skip items. */
const revoked = (/** @type {Plan} */ p, /** @type {Grants} */ g) =>
  g.account.sellerId !== p.sellerId || g.account.id !== p.accountId ||
  !g.account.permissions.has(PERMISSION[p.request.op]) || !g.policy.accounts.has(g.account.id);

const tracked = (/** @type {Ad} */ ad) => ({
  status: ad.status, priceMinor: ad.priceMinor, title: ad.title, description: ad.description,
  deliveryEnabled: ad.deliveryEnabled === true,
});

/** What the tracked fields must look like after exactly this op. @param {Request} r @param {Tracked} before */
function expectedAfter(r, before) {
  const a = { ...before };
  const patch = /** @type {Record<string,any>} */ (r.patch);
  if (r.op === "price") a.priceMinor = patch.priceMinor;
  else if (r.op === "content") Object.assign(a, { title: patch.title, description: patch.description });
  else if (r.op === "pause") a.status = "paused";
  else if (r.op === "resume") a.status = "active";
  else if (r.op === "end") a.status = "ended";
  else a.deliveryEnabled = true;
  return a;
}

const holds = (/** @type {Request} */ r, /** @type {Tracked} */ before, /** @type {Ad} */ ad) => {
  const want = /** @type {Record<string,unknown>} */ (expectedAfter(r, before));
  const got = /** @type {Record<string,unknown>} */ (tracked(ad));
  return Object.keys(want).every((k) => want[k] === got[k]);
};

const owns = (/** @type {Ad|null} */ ad, /** @type {Plan} */ p, /** @type {Item} */ item) =>
  !!ad && ad.sellerId === p.sellerId && ad.id === item.adId;

/** @param {any} e @param {number} attempt */
const backoffMs = (e, attempt) =>
  Math.min(MAX_BACKOFF_MS, (e.retryAfterMs > 0 && Number.isFinite(e.retryAfterMs) ? e.retryAfterMs : 1000) * 2 ** attempt);

/** @typedef {ExecuteOptions & {sleep:(ms:number)=>Promise<unknown>, killed:()=>boolean, clock:()=>number, onAfterWrite:(key:string)=>unknown, maxRetries:number, maxWrites:number, acknowledged:WeakSet<Pending>, run:{attempts:number}}} Ctx */

/**
 * Decide an item's fate from an independent read-back. Returns the review code, or null when done.
 * An unchanged advert after an unacknowledged write is NOT proof the request never reached the
 * provider (late processing), so it is quarantined, never resent.
 * @param {Ctx} c @param {Item} item @param {Pending} pend @param {boolean} acknowledged
 */
async function settle(c, item, pend, acknowledged) {
  const { plan: p, state, remote } = c;
  const ad = /** @type {Ad|null} */ (await remote.read(p.sellerId, item.adId));
  const finish = (/** @type {string} */ why) => {
    delete state.pending[item.key];
    state.review[item.key] = why;
    return why;
  };
  if (!owns(ad, p, item)) return finish("READBACK_MISSING");
  const seen = /** @type {Ad} */ (ad);
  if (seen.revision === pend.expectedRevision) return finish(acknowledged ? "READBACK_UNCHANGED" : "DISPATCH_UNKNOWN");
  // Authorship cannot be proven without remote idempotency; an exact match of the intended
  // end state is accepted, anything else goes to human review.
  if (!holds(p.request, pend.before, seen)) return finish("READBACK_MISMATCH");
  delete state.pending[item.key];
  state.done[item.key] = seen.revision;
  // A "rule" receipt licenses auto-resume, so it needs OUR acknowledged write, the exact next
  // revision, the matching inactive read above, and the stock source and account that acted.
  const ours = acknowledged && seen.revision === pend.expectedRevision + 1;
  if (p.request.op === "pause" && p.request.reason === "rule" && ours && pend.stockSource && pend.stockRevision !== null)
    state.receipts[item.key] = {
      sellerId: seen.sellerId, adId: seen.id, reason: "rule", planDigest: p.digest, revision: seen.revision,
      inactiveVerified: true, stockRevision: pend.stockRevision, stockUnits: 0, source: pend.stockSource,
      accountId: pend.accountId, verifiedAt: c.clock(),
    };
  if (p.request.op === "resume") delete state.receipts[item.key];
  return null;
}

/** Persist the journal; false means it could not be made durable. @param {Ctx} c */
async function persist(c) {
  try {
    await c.onCheckpoint(c.state);
    return true;
  } catch {
    return false;
  }
}

/**
 * Everything that must still hold: kill switch, grants, seller, approved stock revision and
 * source, and the shared per-op judgement. Called again immediately before the write.
 * @param {Ctx} c @param {Item} item @param {Ad} ad
 * @returns {{stop:string}|{skip:string}|{g:Grants, stock:Stock|undefined}}
 */
function gate(c, item, ad) {
  if (c.killed()) return { stop: "KILLED" };
  const g = c.live();
  if (revoked(c.plan, g)) return { stop: "REVOKED" };
  const stock = g.stock?.get(item.key);
  if (item.stockRevision !== null && stock && (stock.sourceRevision !== item.stockRevision || stock.source !== item.stockSource))
    return { skip: "STOCK_CHANGED" };
  const receipt = c.state.receipts[item.key] ?? g.receipts?.[item.key];
  const env = { request: c.plan.request, account: g.account, policy: g.policy, receipt, cause: g.knownCauses?.get(item.key), stock, now: c.clock(), limits: c.plan.limits };
  const code = judge(ad, env);
  return code ? { skip: code } : { g, stock };
}

/** @param {Ctx} c @param {Item} item @param {string} code */
function skip(c, item, code) {
  c.state.skipped[item.key] = code;
  return null;
}

/** @returns {Promise<string|null>} stop status, or null when the item is settled */
async function attemptItem(/** @type {Ctx} */ c, /** @type {Item} */ item) {
  const { plan: p, state, remote } = c;
  if (c.killed()) return "KILLED";
  if (revoked(p, c.live())) return "REVOKED";
  const pend = state.pending[item.key];
  if (pend) {
    // A throttled read can reuse an acknowledgement in this run only. A cold
    // restart cannot infer authorship from the resulting status alone.
    await settle(c, item, pend, c.acknowledged.has(pend));
    return (await persist(c)) ? null : "CHECKPOINT_FAILED";
  }
  const persistSkip = async (/** @type {string} */ reason) => {
    skip(c, item, reason);
    return (await persist(c)) ? null : "CHECKPOINT_FAILED";
  };
  const ad = /** @type {Ad|null} */ (await remote.read(p.sellerId, item.adId));
  if (!ad) return persistSkip("GONE");
  if (!owns(ad, p, item)) return persistSkip("FOREIGN_SELLER");
  if (ad.revision !== item.expectedRevision) return persistSkip("DRIFT");
  const first = gate(c, item, ad);
  if ("stop" in first) return first.stop;
  if ("skip" in first) return persistSkip(first.skip);
  /** @type {Pending} */
  const fresh = {
    op: p.request.op, expectedRevision: ad.revision, before: tracked(ad), stockRevision: first.stock?.sourceRevision ?? null,
    stockSource: first.stock?.source ?? null, accountId: first.g.account.id, at: c.clock(),
  };
  // Intent first: if it cannot be made durable, nothing is dispatched.
  state.pending[item.key] = fresh;
  if (!(await persist(c))) {
    delete state.pending[item.key];
    return "CHECKPOINT_FAILED";
  }
  // Awaited reads and the checkpoint took time: grants, kill switch and stock may have moved.
  const last = gate(c, item, ad);
  if ("stop" in last || "skip" in last) {
    delete state.pending[item.key];
    const out = "stop" in last ? last.stop : skip(c, item, last.skip);
    return (await persist(c)) ? out : "CHECKPOINT_FAILED";
  }
  c.run.attempts++; // counted before the await: a timed-out attempt still spends the budget
  state.counters.attempts++;
  /** @type {unknown} */ let reply;
  try {
    reply = await remote.write({ sellerId: p.sellerId, adId: item.adId, op: p.request.op, patch: p.request.patch, expectedRevision: ad.revision });
  } catch (e) {
    const status = /** @type {any} */ (e)?.status;
    if (status === 409 || status === 404 || status === 429 || status === 403) {
      // Explicit rejection by the provider: not applied.
      delete state.pending[item.key];
      if (status === 409 || status === 404) skip(c, item, status === 409 ? "DRIFT" : "GONE");
      if (!(await persist(c))) return "CHECKPOINT_FAILED";
      if (status === 409 || status === 404) return null;
      throw e;
    }
    // Outcome unknown (timeout, 5xx): unchanged read-back cannot prove "never arrived".
    const why = await settle(c, item, fresh, false);
    if (!(await persist(c))) return "CHECKPOINT_FAILED";
    return why === "DISPATCH_UNKNOWN" ? "WRITE_UNCERTAIN" : null;
  }
  const ack = /** @type {Record<string,unknown>|null} */ (reply);
  const acknowledged = ack?.applied === true && ack.sellerId === p.sellerId &&
    ack.adId === item.adId && ack.revision === fresh.expectedRevision + 1;
  if (acknowledged) {
    state.counters.writes++;
    c.acknowledged.add(fresh);
  }
  await c.onAfterWrite(item.key); // crash window: write landed, journal not yet settled
  await settle(c, item, fresh, acknowledged);
  return (await persist(c)) ? null : "CHECKPOINT_FAILED";
}

async function processItem(/** @type {Ctx} */ c, /** @type {Item} */ item) {
  for (let attempt = 0; ; attempt++) {
    if (c.killed()) return "KILLED";
    if (!c.state.pending[item.key] && c.run.attempts >= c.maxWrites) return "BATCH_LIMIT";
    try {
      return await attemptItem(c, item);
    } catch (e) {
      const status = /** @type {any} */ (e)?.status;
      if (status === 403) {
        c.state.counters.forbidden++;
        return "FORBIDDEN";
      }
      if (status !== 429) throw e;
      c.state.counters.rateLimited++;
      if (attempt >= c.maxRetries) return "RATE_LIMITED";
      if (c.killed()) return "KILLED";
      if (revoked(c.plan, c.live())) return "REVOKED";
      await c.sleep(backoffMs(e, attempt)); // after waking, the loop rechecks kill, grants, revision
    }
  }
}

/** Resumable executor. `state` is plain JSON bound to one plan: persist it to survive a crash. @param {ExecuteOptions} o */
export async function execute(o) {
  const { approvedDigest, state } = o;
  const p = deepFreeze(structuredClone(o.plan));
  assertApproved(p, approvedDigest);
  assertJournal(p, state);
  if (typeof o.onCheckpoint !== "function") throw new Error("onCheckpoint required: intent must be durable before any write");
  /** @type {Ctx} */
  const c = {
    ...o,
    plan: p,
    acknowledged: new WeakSet(),
    sleep: o.sleep ?? (async () => {}),
    killed: o.killed ?? (() => false),
    clock: o.clock ?? Date.now,
    onAfterWrite: o.onAfterWrite ?? (() => {}),
    maxRetries: o.maxRetries ?? 3,
    maxWrites: o.limits?.maxWritesPerRun ?? Infinity,
    run: { attempts: 0 },
  };
  for (const item of p.items) {
    if (settled(state, item.key)) continue;
    const stop = await processItem(c, item);
    if (stop) return progress(p, state, stop);
  }
  const done = progress(p, state, "COMPLETE");
  return done.review > 0 ? { ...done, status: "NEEDS_REVIEW" } : done;
}

/** Counts only this plan's items, so foreign keys in a journal never inflate progress. */
function progress(/** @type {Plan} */ p, /** @type {State} */ state, /** @type {string} */ status) {
  let done = 0, skipped = 0, review = 0;
  for (const { key } of p.items) {
    if (has(state.done, key)) done++;
    else if (has(state.skipped, key)) skipped++;
    else if (has(state.review, key)) review++;
  }
  return { status, total: p.items.length, done, skipped, review, pending: p.items.length - done - skipped - review };
}
