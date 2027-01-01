// @ts-check
// Offline scale / recovery audit of the OLX discovery driver.
//
// Everything below is synthetic: an in-memory "OLX" behind a fake HTTP transport
// (real createOlxReader on top of it) and an in-memory "Cmssy" SERVER fixture
// that implements work / submit / defer. Nothing here claims to be the real
// provider or the real backend; the fixture only enforces the contract the
// driver is told about:
//  - Work = {accountId,scanId,pass,nextSequence,cursor,status,sessionRemaining,retryAt,consentExpiresAt}
//  - a session accepts at most 20 000 offers per 24 h, then retryAt = start + 24 h
//  - sequence and cursor are server-owned: a page must echo them, nothing is guessed
//  - first and second are the previous and current pass. At EOF two
//    matching complete passes finish, six attempts without proof block.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { performance } from "node:perf_hooks";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readSkuMap } from "../src/discovery-sku.mjs";
import { discover } from "../src/discovery.mjs";
import { discoveryOffer } from "../src/discovery-offer.mjs";
import { createOlxReader } from "../src/olx.mjs";

const DAY = 86_400_000;
const SESSION_LIMIT = 20_000;
const PAGE = 50;
const T0 = Date.UTC(2027, 0, 1, 8, 0, 0);
const iso = (/** @type {number} */ ms) => new Date(ms).toISOString();
const MARKERS = ["SECRET", "@", "PROD-", "img.invalid", "fixture", "Bearer", "description"];

// --- synthetic OLX ----------------------------------------------------------

/** Rows of one seller: every 7th is removed_by_user, two inactive rows trail. */
function buildRows(/** @type {number} */ active, /** @type {string} */ seller) {
  const rows = [];
  let count = 0;
  for (let k = 0; count < active || k % 7 === 3; k++) {
    const live = k % 7 !== 3;
    if (live) count++;
    rows.push({
      id: 7_000_000 + k, // same ids for every seller on purpose
      status: live ? "active" : "removed_by_user",
      title: `Etui ${seller} ${k}`,
      category_id: 10 + (k % 5),
      // several offers share one external_id: it is not a SKU
      external_id: `PROD-${k % Math.max(1, Math.floor(active / 3))}`,
      price:
        k % 11 === 0
          ? { value: 12.5, currency: "PLN", trade: false, budget: false, negotiable: true }
          : { value: `${10 + (k % 90)}.99`, currency: "PLN", trade: false, budget: false, negotiable: false },
      description: `description SECRET ${k}`,
      contact: { phone: "SECRET-+48500100200", email: `buyer${k}@example.invalid` },
      photos: [{ link: `https://img.invalid/SECRET/${k}.jpg` }],
      activated_at: "2026-12-01T10:00:00Z",
      valid_to: "2027-03-01T10:00:00Z",
    });
  }
  rows.push(
    { ...rows[0], id: 9_000_001, status: "removed_by_user" },
    { ...rows[0], id: 9_000_002, status: "removed_by_user" },
  );
  return rows;
}

// --- synthetic Cmssy server -------------------------------------------------

class Reject extends Error {
  /** @param {string} code */
  constructor(code) {
    super(code);
    this.code = code;
  }
}

const OFFER_KEYS = new Set([
  "namespace", "externalOfferId", "categoryId", "state", "sku", "quantity", "fingerprint", "price",
]);

function createServer(/** @type {any} */ o) {
  const { accountId, scanId, expectedActive, now, consentExpiresAt, seller } = o;
  const s = o.snapshot
    ? {
        ...o.snapshot,
        first: new Map(o.snapshot.first),
        second: new Map(o.snapshot.second),
      }
    : {
        pass: 1, nextSequence: 0, cursor: null, status: "SCANNING", sessionStart: null,
        sessionUsed: 0, deferUntil: null, revoked: false, totalOffers: 0, last: null,
        first: new Map(), second: new Map(),
        stats: { submits: 0, replays: 0, rejected: [], defers: [] },
      };

  const consent = () => !s.revoked && now() < Date.parse(consentExpiresAt);
  function roll() {
    const t = now();
    if (s.sessionStart !== null && t >= s.sessionStart + DAY) {
      s.sessionStart = null;
      s.sessionUsed = 0;
    }
    if (s.deferUntil !== null && t >= s.deferUntil) s.deferUntil = null;
  }
  function snapshotWork() {
    roll();
    const remaining = SESSION_LIMIT - s.sessionUsed;
    let retry = s.deferUntil;
    if (remaining === 0 && s.status !== "COMPLETE") retry = Math.max(retry ?? 0, s.sessionStart + DAY);
    return {
      accountId, scanId, pass: s.pass, nextSequence: s.nextSequence, cursor: s.cursor,
      status: s.status, sessionRemaining: remaining,
      retryAt: retry === null ? null : iso(retry), consentExpiresAt,
    };
  }
  const reject = (/** @type {string} */ code) => {
    s.stats.rejected.push(code);
    throw new Reject(code);
  };
  function checkOffer(/** @type {any} */ offer) {
    if (typeof offer !== "object" || offer === null || Array.isArray(offer)) reject("OFFER_SHAPE");
    for (const key of Object.keys(offer)) if (!OFFER_KEYS.has(key)) reject("OFFER_FIELD");
    if (offer.namespace !== "adverts") reject("OFFER_NAMESPACE");
    if (!/^[1-9]\d*$/.test(offer.externalOfferId)) reject("OFFER_ID");
    if (offer.state !== "ACTIVE") reject("OFFER_STATE"); // removed rows never leave the reader
    if (offer.sku !== (o.keys?.get(offer.externalOfferId) ?? null) || offer.quantity !== null) reject("OFFER_INVENTED"); // no SKU/stock guessing
    if (!/^[0-9a-f]{64}$/.test(offer.fingerprint)) reject("OFFER_FINGERPRINT");
    if (offer.categoryId != null && !/^[1-9]\d*$/.test(offer.categoryId)) reject("OFFER_CATEGORY");
    if (offer.price !== undefined) {
      const p = offer.price;
      const ok =
        p && Object.keys(p).sort().join() === "amountMinor,currency,observedAt" &&
        Number.isSafeInteger(p.amountMinor) && p.amountMinor > 0 && p.currency === "PLN" &&
        /^\d{4}-\d\d-\d\dT[\d:.]+Z$/.test(p.observedAt) && Date.parse(p.observedAt) <= now();
      if (!ok) reject("OFFER_PRICE");
    }
  }

  return {
    async work(/** @type {any} */ source) {
      if (source?.marketplace !== "olx" || source?.account !== seller)
        throw new Reject("SOURCE");
      return consent() ? snapshotWork() : null;
    },
    async submit(/** @type {any} */ page) {
      s.stats.submits++;
      if (!consent()) reject("CONSENT");
      if (page.scanId !== scanId) reject("SCAN");
      const digest = createHash("sha256").update(JSON.stringify(page)).digest("hex");
      // A lost reply is answered idempotently, never applied twice.
      if (s.last && page.sequence === s.last.sequence && s.last.digest === digest) {
        s.stats.replays++;
        return snapshotWork();
      }
      const work = snapshotWork();
      if (work.retryAt !== null) reject("WAIT");
      if (page.pass !== s.pass) reject("PASS");
      if (page.sequence !== s.nextSequence) reject("SEQUENCE");
      if ((page.cursor ?? null) !== s.cursor) reject("CURSOR");
      if (page.declaredTotal !== expectedActive) reject("DECLARED_TOTAL");
      if (typeof page.final !== "boolean" || !Array.isArray(page.offers) || page.offers.length > PAGE)
        reject("PAGE_SHAPE");
      if (page.offers.length > work.sessionRemaining) reject("SESSION_LIMIT"); // never truncated
      const batch = new Set();
      for (const offer of page.offers) {
        checkOffer(offer);
        const id = offer.externalOfferId;
        if (batch.has(id) || s.second.has(id)) reject("DUPLICATE");
        batch.add(id);
      }
      if (page.final) {
        if (page.offers.length || page.nextCursor != null) reject("FINAL_SHAPE");
      } else if (typeof page.nextCursor !== "string" || !page.nextCursor || page.nextCursor === s.cursor)
        reject("NEXT_CURSOR");

      for (const offer of page.offers) {
        s.second.set(offer.externalOfferId, offer.fingerprint);
      }
      if (page.offers.length && s.sessionStart === null) s.sessionStart = now();
      s.sessionUsed += page.offers.length;
      s.totalOffers += page.offers.length;
      s.nextSequence++;
      s.cursor = page.final ? null : page.nextCursor;
      if (page.final) {
        const match = s.pass > 1 && s.first.size === expectedActive &&
          s.second.size === expectedActive &&
          [...s.first].every(([id, fingerprint]) => s.second.get(id) === fingerprint);
        if (match) s.status = "COMPLETE";
        else if (s.pass >= 6) s.status = "BLOCKED";
        else {
          s.first = s.second;
          s.second = new Map();
          s.pass++;
          s.status = "VERIFYING";
          s.nextSequence = 0;
        }
      }
      s.last = { sequence: page.sequence, digest };
      return snapshotWork();
    },
    async defer(/** @type {string} */ id, /** @type {string} */ retryAt) {
      if (!consent()) reject("CONSENT");
      if (id !== scanId) reject("SCAN");
      const at = Date.parse(retryAt);
      if (!Number.isFinite(at) || at <= now() || at > now() + DAY || iso(at) !== retryAt) reject("RETRY_AT");
      s.deferUntil = at;
      s.stats.defers.push(retryAt);
      return snapshotWork();
    },
    // --- fixture-only controls / inspection (not part of the port) ---
    revoke() {
      s.revoked = true;
    },
    view: () => s,
    snapshot: () => ({
      ...s, first: [...s.first], second: [...s.second],
    }),
  };
}

// --- world: provider + transport + server + clock ---------------------------

/** Simulated time; `now` is detached-safe because the driver receives it as a bare function. */
function createClock() {
  const clock = { t: T0, now: () => clock.t };
  return clock;
}

const hex = (/** @type {string} */ c) => c.repeat(24);

function createWorld(/** @type {any} */ o) {
  const seller = o.seller ?? "42";
  const rows = buildRows(o.active, seller);
  const clock = o.clock ?? createClock();
  const truth = new Map(); // id -> fingerprint, derived from the synthetic rows only
  const recompute = () => {
    truth.clear();
    for (const row of rows)
      if (row.status === "active") truth.set(String(row.id), discoveryOffer(row, iso(clock.t)).fingerprint);
  };
  recompute();

  const log = {
    users: 0, adverts: 0, writes: /** @type {string[]} */ ([]), badAuth: 0, badOrigin: 0,
    maxLimit: 0, minLimit: Infinity, badLimit: 0, unissued: 0, offsets: /** @type {number[]} */ ([]),
  };
  const mem = { base: 0, peak: 0, samples: 0 };
  const sample = () => {
    const used = process.memoryUsage().heapUsed;
    if (used > mem.peak) mem.peak = used;
  };
  const state = new Map();
  const world = /** @type {any} */ ({
    journal: { get: (k) => state.get(k), put: (k, v) => state.set(k, v) },
    seller, rows, clock, truth, log, mem, recompute, faults: [], lostPending: false, lost: [],
    loseReply: false, leaks: new Set(), expected: o.expected ?? truth.size,
    accountId: o.accountId ?? hex("a"), scanId: o.scanId ?? hex("5"),
    consentExpiresAt: iso(T0 + 400 * DAY), profileId: Number(seller),
  });

  world.transport = async (/** @type {string} */ url, /** @type {any} */ init) => {
    const u = new URL(url);
    if (init.method !== "GET") log.writes.push(`${init.method} ${u.pathname}`);
    if (init.headers?.Authorization !== "Bearer fixture") log.badAuth++;
    if (u.origin + "/api/partner/" !== "https://www.olx.pl/api/partner/" || !u.pathname.startsWith("/api/partner/"))
      log.badOrigin++;
    const path = u.pathname.slice("/api/partner/".length);
    for (const fault of world.faults) {
      const response = fault({ path, params: u.searchParams });
      if (response) return response;
    }
    if (path === "users/me") {
      log.users++;
      return Response.json({ data: { id: world.profileId } });
    }
    if (path === "adverts") {
      log.adverts++;
      const offset = Number(u.searchParams.get("offset"));
      const limit = Number(u.searchParams.get("limit"));
      if (!Number.isInteger(offset) || offset < 0 || !Number.isInteger(limit) || limit < 1 || limit > PAGE)
        log.badLimit++;
      log.maxLimit = Math.max(log.maxLimit, limit);
      log.minLimit = Math.min(log.minLimit, limit);
      // A call starts at the current acknowledged cursor. Only consecutive
      // inactive rows may advance the read without a submission in that call.
      const current = world.server.view().cursor;
      const expected = world.afterInactive ?? (current === null ? 0 : Number(current.split(".")[1]));
      if (offset !== expected) log.unissued++;
      const page = rows.slice(offset, offset + limit);
      world.afterInactive = page.length && page.every(row => row.status === "removed_by_user")
        ? offset + page.length : null;
      if (log.adverts % 20 === 0) sample();
      return Response.json({ data: page });
    }
    log.writes.push(`UNEXPECTED ${path}`);
    return new Response("{}", { status: 404 });
  };

  const buildReader = () => createOlxReader({ token: "fixture", sellerId: seller, transport: world.transport });
  const buildServer = (/** @type {any} */ snapshot) =>
    createServer({
      snapshot, seller, keys: o.keys, accountId: world.accountId, scanId: world.scanId, expectedActive: world.expected,
      now: clock.now, consentExpiresAt: world.consentExpiresAt,
    });
  world.server = buildServer(undefined);
  world.reader = buildReader();
  // Restart retains serialized server state and the installation journal.
  world.restart = () => {
    world.server = buildServer(JSON.parse(JSON.stringify(world.server.snapshot())));
    world.reader = buildReader();
    world.lostPending = false;
  };
  world.port = {
    work: (/** @type {any} */ source) => world.server.work(source),
    defer: (/** @type {string} */ id, /** @type {string} */ at) => world.server.defer(id, at),
    async submit(/** @type {any} */ page) {
      const text = JSON.stringify(page);
      for (const marker of MARKERS) if (text.includes(marker)) world.leaks.add(marker);
      const before = world.server.view().totalOffers;
      const work = await world.server.submit(page);
      sample();
      if (world.loseReply && !world.lost.length && before >= SESSION_LIMIT && page.offers.length) {
        world.lost.push(page.sequence); // accepted by the server, reply never arrives
        world.lostPending = true;
        throw new Error("connection reset");
      }
      return work;
    },
  };
  world.measure = () => {
    globalThis.gc?.();
    mem.base = process.memoryUsage().heapUsed;
    mem.peak = mem.base;
  };
  return world;
}

/** One driver call; a throw is data, not a test failure. */
async function attempt(/** @type {any} */ world, extra = {}) {
  try {
    world.afterInactive = null;
    const result = await discover({
      journal: world.journal, port: world.port, reader: world.reader, accountId: world.accountId,
      expectedActive: world.expected, now: world.clock.now, maxPages: 64, ...extra,
    });
    const text = JSON.stringify(result);
    for (const marker of MARKERS) if (text.includes(marker)) world.leaks.add("result:" + marker);
    return result;
  } catch (error) {
    return { status: "THROWN", error };
  }
}

const TERMINAL = new Set(["COMPLETE", "BLOCKED", "IDLE", "THROWN"]);

/** Call until terminal; advance simulated time only when told to WAIT. */
async function drive(/** @type {any} */ world, opts = /** @type {any} */ ({})) {
  const statuses = [];
  let waits = 0;
  let restarts = 0;
  const perCall = { adverts: 0, submits: 0 };
  for (let i = 0; i < 1000; i++) {
    const a = world.log.adverts;
    const s = world.server.view().stats.submits;
    const result = await attempt(world, opts.extra);
    perCall.adverts = Math.max(perCall.adverts, world.log.adverts - a);
    perCall.submits = Math.max(perCall.submits, world.server.view().stats.submits - s);
    statuses.push(result.status);
    assert.ok(
      ["WAITING", "CONTINUE", "COMPLETE", "BLOCKED", "IDLE", "THROWN"].includes(result.status),
      `unknown status ${result.status}`,
    );
    if (world.lostPending) {
      assert.notEqual(result.status, "COMPLETE", "lost reply must not look complete");
      world.restart();
      restarts++;
      continue;
    }
    if (result.status === "WAITING") {
      const work = await world.server.work({ marketplace: "olx", account: world.seller });
      assert.ok(work?.retryAt, "WAITING needs a server retryAt");
      assert.ok(Date.parse(work.retryAt) > world.clock.t, "WAITING only while retryAt is in the future");
      waits++;
      if (opts.restartOnWaiting) {
        world.restart();
        restarts++;
      }
      world.clock.t = Date.parse(work.retryAt) + 1;
      continue;
    }
    if (TERMINAL.has(result.status)) return { result, statuses, waits, restarts, perCall };
  }
  throw new Error("driver did not converge");
}

/** Whole-run invariants shared by the scale scenarios. */
function assertSound(/** @type {any} */ world) {
  const s = world.server.view();
  assert.equal(s.status, "COMPLETE");
  assert.deepEqual(s.stats.rejected, [], "a correct driver is never rejected by the server");
  // no missing, no extra, no stale fingerprint - against the provider rows
  assert.equal(s.first.size, world.truth.size);
  assert.equal(s.second.size, world.truth.size);
  let wrong = 0;
  for (const [id, fingerprint] of world.truth) if (s.first.get(id) !== fingerprint || s.second.get(id) !== fingerprint) wrong++;
  assert.equal(wrong, 0, "every active offer committed once with the mapped fingerprint");
  // the removed_by_user rows never became offers
  for (const row of world.rows) if (row.status !== "active") assert.ok(!s.first.has(String(row.id)));
  assert.deepEqual(world.log.writes, [], "no provider writes");
  assert.equal(world.log.badAuth, 0);
  assert.equal(world.log.badOrigin, 0);
  assert.equal(world.log.badLimit, 0);
  assert.ok(world.log.maxLimit <= PAGE && world.log.minLimit >= 1, `limits ${world.log.minLimit}..${world.log.maxLimit}`);
  assert.equal(world.log.unissued, 0, "every provider read followed its exact checkpoint or contiguous inactive range");
  assert.ok(world.log.users >= 1 && world.log.users >= world.log.adverts, "seller verified before every read");
  assert.deepEqual([...world.leaks], [], "no contact data, description, media, external_id or token leaves the reader");
}

function report(/** @type {any} */ t, /** @type {any} */ world, /** @type {number} */ started, /** @type {any} */ run) {
  const ms = performance.now() - started;
  const offers = world.server.view().totalOffers;
  const peak = (world.mem.peak - world.mem.base) / 1048576;
  t.diagnostic(
    `offers=${offers} ms=${ms.toFixed(0)} offers/s=${((offers * 1000) / ms).toFixed(0)} ` +
      `heapPeakDelta=${peak.toFixed(1)}MiB transport(users=${world.log.users},adverts=${world.log.adverts}) ` +
      `submits=${world.server.view().stats.submits} calls=${run.statuses.length} waits=${run.waits} ` +
      `restarts=${run.restarts} maxPerCall=${JSON.stringify(run.perCall)}`,
  );
  return { ms, peak };
}

/** Interaction budget: page reads scale with rows, never with approvals. */
function assertBounded(/** @type {any} */ world, /** @type {any} */ run) {
  const reads = Math.ceil(world.rows.length / PAGE);
  const budget = 2 * reads + 2 + 100 * run.waits + 20 * run.restarts;
  assert.ok(world.log.adverts <= budget, `adverts ${world.log.adverts} > ${budget}`);
  assert.ok(world.server.view().stats.submits <= budget, `submits ${world.server.view().stats.submits} > ${budget}`);
  assert.ok(run.perCall.adverts <= 64 && run.perCall.submits <= 64, "maxPages bounds one call");
  // heap must not grow with the catalog held by the fixture alone: generous cap
  assert.ok(world.mem.peak - world.mem.base < 400 * 1048576, "peak heap growth");
}

// --- scale ------------------------------------------------------------------

for (const active of [10_000,20_000,20_001, 50_001]) {
  const label = active.toLocaleString("en-US").replace(",", " ");
  test(`${label} active offers: two passes, session waits, no gaps or duplicates`, { timeout: 300_000 }, async (t) => {
    const world = createWorld({ active });
    const inactive = world.rows.length - active;
    assert.ok(inactive > 0, "removed_by_user rows are part of the listing");
    world.measure();
    const started = performance.now();
    const run = await drive(world, { restartOnWaiting: active > 20_001 });
    assert.equal(run.result.status, "COMPLETE");
    assertSound(world);
    // 2 passes of `active` offers, 20 000 per 24 h session, never truncated
    // If the last offer uses the last slot, the EOF probe needs another window.
    const waits = Math.floor((2 * active) / SESSION_LIMIT);
    assert.equal(run.waits, waits);
    assert.ok(world.clock.t - T0 >= waits * DAY, "simulated time advanced a full day per wait");
    assert.equal(world.server.view().totalOffers, 2 * active);
    assert.ok(run.statuses.filter((s) => s === "CONTINUE").length >= 1, "maxPages forces resumable calls");
    assertBounded(world, run);
    report(t, world, started, run);
    // COMPLETE is stable: another call reads nothing and submits nothing
    const adverts = world.log.adverts;
    const submits = world.server.view().stats.submits;
    assert.equal((await attempt(world)).status, "COMPLETE");
    assert.equal(world.log.adverts, adverts);
    assert.equal(world.server.view().stats.submits, submits);
  });
}

test("50 001 active adverts with approved SKU groups survive waits and a lost reply", { timeout: 300_000 }, async (t) => {
  const keys = new Map();
  const world = createWorld({ active: 50_001, keys });
  const dir = mkdtempSync(join(tmpdir(), "olx-sku-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const config = { workspaceId: hex("b"), integrationId: hex("c"), accountId: world.accountId };
  const lines = [["v1", config.workspaceId, config.integrationId, config.accountId, world.seller].join("\t")];
  // Every fifth advert is unresolved. The other four share a product.
  let index = 0;
  for (const id of world.truth.keys()) {
    const group = Math.floor(index / 5);
    if (++index % 5 === 0) continue;
    keys.set(id, "CASE-" + group);
    lines.push(id + "\tCASE-" + group);
  }
  const text = lines.join("\n");
  const file = join(dir, "keys.tsv");
  writeFileSync(file, text, { mode: 0o600 });
  const env = {
    OLX_SKU_MAP_FILE: file,
    OLX_SKU_MAP_SHA256: createHash("sha256").update(text).digest("hex"),
  };
  const extra = { loadSkuMap: () => readSkuMap(config, world.seller, env) };
  world.loseReply = true;
  world.measure();
  const start = performance.now();
  const run = await drive(world, { extra, restartOnWaiting: true });
  assert.equal(run.result.status, "COMPLETE");
  assert.equal(run.waits, 5);
  assert.equal(run.restarts, 6);
  assert.equal(keys.size, 40_001);
  assert.equal(world.server.view().totalOffers, 100_002);
  assertSound(world);
  assertBounded(world, run);
  report(t, world, start, run);
});

test("lost reply after the first page past the 20 000 boundary: restart resumes without gap or duplicate", { timeout: 300_000 }, async (t) => {
  const world = createWorld({ active: 20_001 });
  world.loseReply = true;
  world.measure();
  const started = performance.now();
  const run = await drive(world);
  assert.equal(run.result.status, "COMPLETE");
  assert.deepEqual(world.lost.length, 1);
  assert.ok(run.restarts >= 1);
  assert.ok(world.clock.t - T0 >= DAY, "the lost page came from the session after the wait");
  assertSound(world);
  const s = world.server.view();
  assert.equal(s.totalOffers, 2 * 20_001, "the accepted-but-unanswered page was not applied twice");
  assert.ok(s.stats.replays <= 1);
  assertBounded(world, run);
  report(t, world, started, run);
});

// --- scan integrity ---------------------------------------------------------

test("provider short of the verified count never completes, whatever is submitted", async () => {
  const world = createWorld({ active: 400, expected: 403 }); // server/verified count says 403
  const run = await drive(world);
  assert.equal(run.result.status,"BLOCKED");
  const s = world.server.view();
  assert.equal(s.status,"BLOCKED");
  assert.equal(s.pass,6);
  assert.deepEqual(s.stats.rejected, []);
  assert.equal(s.second.size,400);
  assert.deepEqual(world.log.writes, []);
  assert.deepEqual([...world.leaks], []);
});

test("an edit requires two matching subsequent passes", async () => {
  const world = createWorld({ active: 400 });
  // stop right after pass 1, then the seller edits an advert
  for (let i = 0; i < 100 && world.server.view().pass === 1; i++) {
    const r = await attempt(world, { maxPages: 5 });
    assert.ok(["CONTINUE", "WAITING"].includes(r.status), r.status);
  }
  assert.equal(world.server.view().pass, 2);
  assert.ok(world.server.view().first.size === 400);
  const edited = world.rows.findLast((r) => r.status === "active"); // far from where pass 2 already is
  assert.ok(edited);
  edited.title += " zmiana";
  world.recompute();
  const run = await drive(world);
  assert.equal(run.result.status, "COMPLETE");
  assert.equal(world.server.view().pass,3);
  assertSound(world);
});

test("provider failure mid-scan leaves the scan open; a later call resumes at the server cursor", async () => {
  const world = createWorld({ active: 1_000 });
  let failed = false;
  world.faults.push(({ path, params }) => {
    if (path === "adverts" && Number(params.get("offset")) >= 500 && !failed) {
      failed = true;
      return new Response("{}", { status: 503 });
    }
  });
  const first = await attempt(world);
  assert.equal(failed, true);
  assert.notEqual(first.status, "COMPLETE");
  assert.ok(world.server.view().cursor !== null);
  assert.equal(world.server.view().pass, 1);
  const run = await drive(world);
  assert.equal(run.result.status, "COMPLETE");
  assertSound(world);
  assert.equal(world.server.view().totalOffers, 2_000);
});

test("provider rate limit is deferred through the server, not retried or guessed", async () => {
  const world = createWorld({ active: 600 });
  let limited = 0;
  world.faults.push(({ path, params }) => {
    if (path === "adverts" && Number(params.get("offset")) >= 300 && !limited) {
      limited++;
      return new Response("{}", { status: 429 });
    }
  });
  const first = await attempt(world);
  assert.equal(first.status, "WAITING");
  const { defers } = world.server.view().stats;
  assert.equal(defers.length, 1);
  assert.ok(Date.parse(defers[0]) > world.clock.t && Date.parse(defers[0]) <= world.clock.t + DAY);
  // still deferred: nothing is read or submitted until retryAt
  const adverts = world.log.adverts;
  const submits = world.server.view().stats.submits;
  assert.equal((await attempt(world)).status, "WAITING");
  assert.equal(world.log.adverts, adverts);
  assert.equal(world.server.view().stats.submits, submits);
  const run = await drive(world);
  assert.equal(run.result.status, "COMPLETE");
  assert.equal(limited, 1);
  assertSound(world);
});

// --- consent, account and workspace boundaries ------------------------------

test("withdrawn or expired consent is IDLE: no provider read, no submit", async () => {
  const revoked = createWorld({ active: 400 });
  assert.equal((await attempt(revoked, { maxPages: 3 })).status, "CONTINUE");
  revoked.server.revoke();
  revoked.restart(); // consent change survives a restart
  const reads = revoked.log.adverts + revoked.log.users;
  const submits = revoked.server.view().stats.submits;
  assert.equal((await attempt(revoked)).status, "IDLE");
  assert.equal(revoked.log.adverts + revoked.log.users, reads);
  assert.equal(revoked.server.view().stats.submits, submits);

  const expired = createWorld({ active: 400 });
  assert.equal((await attempt(expired, { maxPages: 3 })).status, "CONTINUE");
  expired.clock.t = Date.parse(expired.consentExpiresAt) + 1;
  const reads2 = expired.log.adverts;
  assert.equal((await attempt(expired)).status, "IDLE");
  assert.equal(expired.log.adverts, reads2);
  assert.notEqual(expired.server.view().status, "COMPLETE");
});

test("seller mismatch at the provider stops before any page is submitted", async () => {
  const world = createWorld({ active: 120 });
  world.profileId = 43; // token belongs to another seller than the connected account
  const result = await attempt(world);
  assert.ok(["BLOCKED", "THROWN"].includes(result.status), result.status);
  assert.equal(world.server.view().stats.submits, 0);
  assert.equal(world.server.view().first.size, 0);
  assert.equal(world.log.adverts, 0, "no listing read for the wrong seller");
  assert.deepEqual(world.log.writes, []);
});

test("two accounts/workspaces with overlapping advert ids stay isolated, even interleaved and cross-wired", async () => {
  const clock = createClock();
  const a = createWorld({ active: 260, seller: "42", clock, accountId: hex("a"), scanId: hex("1") });
  const b = createWorld({ active: 310, seller: "77", clock, accountId: hex("b"), scanId: hex("2") });
  // cross-wired: workspace B's port with seller 42's reader
  const before = JSON.stringify(b.server.snapshot());
  const cross = await attempt(Object.assign(Object.create(b), { reader: a.reader }));
  assert.ok(["BLOCKED", "THROWN"].includes(cross.status), cross.status);
  const wrongAccount = await attempt(a, { accountId: b.accountId });
  assert.ok(["BLOCKED", "THROWN"].includes(wrongAccount.status), wrongAccount.status);
  assert.equal(a.server.view().stats.submits, 0);
  assert.equal(JSON.stringify(b.server.snapshot()), before, "cross-wired call left workspace B untouched");
  assert.equal(a.log.adverts, 0, "wrong accountId reads nothing");

  for (let i = 0; i < 200; i++) {
    const [ra, rb] = [await attempt(a, { maxPages: 2 }), await attempt(b, { maxPages: 2 })];
    if (ra.status === "COMPLETE" && rb.status === "COMPLETE") break;
    assert.ok(["CONTINUE", "COMPLETE"].includes(ra.status) && ["CONTINUE", "COMPLETE"].includes(rb.status));
  }
  assertSound(a);
  assertSound(b);
  assert.equal(a.server.view().first.size, 260);
  assert.equal(b.server.view().first.size, 310);
  // same ids, different sellers: fingerprints must not have crossed over
  for (const [id, fp] of b.server.view().first) assert.notEqual(a.server.view().first.get(id), fp);
});
