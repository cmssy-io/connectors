// @ts-check
import test from "node:test";
import assert from "node:assert/strict";
import { digest } from "../../channel-connector/src/config.mjs";
import { copyFileSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { openJournal } from "../../channel-connector/src/index.mjs";
import { createPilotPartner, OlxRateLimit } from "../src/olx.mjs";
import { createBody } from "../src/adverts.mjs";
import { discoveryOffer } from "../src/discovery-offer.mjs";
import { createPilot } from "../src/pilot.mjs";
import { fixture, listing, profile, since } from "../src/fixture.mjs";

const batchId = "a".repeat(32);
async function approvedRows(t, count = 2) {
  const w = fixture({ listingsOnly: true });
  t.after(w.close);
  await w.worker.cycle(since);
  w.operator.requestSchema("123");
  await w.worker.cycle(since);
  const targets = Array.from({ length: count }, (_, i) => {
    const id = 701 + i;
    const row = {
      ...createBody({ ...listing, media: [] }, profile, "reference-" + id, 5),
      id,
      status: "active",
    };
    w.rows.set(String(id), row);
    const listingId = w.operator.createListing(listing);
    w.operator.edit(listingId, {
      price: null,
      observedState: "ACTIVE",
      bindings: [
        {
          namespace: "adverts",
          externalOfferId: String(id),
          validFrom: 0,
          validTo: null,
        },
      ],
    });
    return {
      ...w.config,
      sellerId: "42",
      assignmentRevision: 1,
      listingId,
      externalOfferId: String(id),
      sku: listing.sku,
      fingerprint: discoveryOffer(row, since).fingerprint,
    };
  });
  const scan = await w.worker.previewExistingBatch(targets);
  let result;
  do result = await scan.nextPage();
  while (!result.done);
  assert.deepEqual(result.counts, { READY: count });
  const rows = targets.map((target, i) => ({
    target,
    approval: result.items[i].approval,
  }));
  return { w, rows };
}

function reopen(t, w) {
  const dir = join(w.dir, "restart");
  mkdirSync(dir);
  copyFileSync(join(w.dir, "journal.jsonl"), join(dir, "journal.jsonl"));
  const journal = openJournal({ dir, scope: "fixture" });
  t.after(() => journal.close());
  return createPilot({
    ...w,
    profile,
    listingsOnly: true,
    journal,
    policy: {},
    available: () => 0,
    approveIncrease: () => false,
  });
}

async function finish(job) {
  let result;
  do result = await job.next();
  while (!result.done);
  return result;
}

test("restart skips committed detail reads, records the replay and attaches the rest once", async (t) => {
  const { w, rows } = await approvedRows(t);
  const first = await w.worker.attachExistingBatch({ batchId, rows });
  assert.equal((await first.next()).done, false);
  assert.ok(w.worker.marketplace.binding("701"));
  assert.equal(w.worker.marketplace.binding("702"), undefined);

  const restarted = reopen(t, w);
  const reads = [];
  const read = w.partner.request;
  w.partner.request = async (method, path, ...args) => {
    if (method === "GET") reads.push(path);
    return read(method, path, ...args);
  };
  const job = await restarted.attachExistingBatch({ batchId, rows });
  const result = await finish(job);
  assert.equal(reads.includes("adverts/701"), false);
  assert.equal(reads.filter((p) => p === "adverts/702").length, 1);
  assert.deepEqual(result.counts, { RECORDED: 1, ATTACHED: 1 });
  assert.deepEqual(
    result.items.map(({ externalOfferId, code }) => ({
      externalOfferId,
      code,
    })),
    [
      { externalOfferId: "701", code: "RECORDED" },
      { externalOfferId: "702", code: "ATTACHED" },
    ],
  );
  assert.ok(restarted.marketplace.binding("702"));
  assert.deepEqual(w.writes, []);
});

test("a throttled detail read is retried alone and concurrent next calls share one operation", async (t) => {
  const { w, rows } = await approvedRows(t);
  const reads = new Map();
  const read = w.partner.request;
  w.partner.request = async (method, path, ...args) => {
    if (method === "GET") {
      const count = (reads.get(path) ?? 0) + 1;
      reads.set(path, count);
      if (path === "adverts/702" && count === 1) throw new OlxRateLimit("31");
    }
    return read(method, path, ...args);
  };
  const job = await w.worker.attachExistingBatch({ batchId, rows });
  assert.equal((await job.next()).done, false);
  await assert.rejects(job.next(), (e) => e instanceof OlxRateLimit);
  assert.ok(w.worker.marketplace.binding("701"));
  assert.equal(w.worker.marketplace.binding("702"), undefined);

  const [a, b] = await Promise.all([job.next(), job.next()]);
  assert.deepEqual(a, b);
  assert.equal(a.done, true);
  assert.equal(reads.get("adverts/701"), 1);
  assert.equal(reads.get("adverts/702"), 2);
  assert.deepEqual(
    a.items.map(({ externalOfferId, code }) => ({ externalOfferId, code })),
    [
      { externalOfferId: "701", code: "ATTACHED" },
      { externalOfferId: "702", code: "ATTACHED" },
    ],
  );
  assert.ok(w.worker.marketplace.binding("702"));
  assert.deepEqual(w.writes, []);
});

test("seller content changed before attach yields REVIEW while the other row is attached", async (t) => {
  const { w, rows } = await approvedRows(t);
  w.rows.get("702").description = "Edited by seller before attach";
  const job = await w.worker.attachExistingBatch({ batchId, rows });
  const result = await finish(job);
  assert.deepEqual(
    result.items.map(({ externalOfferId, code }) => ({
      externalOfferId,
      code,
    })),
    [
      { externalOfferId: "701", code: "ATTACHED" },
      { externalOfferId: "702", code: "REVIEW" },
    ],
  );
  assert.ok(w.worker.marketplace.binding("701"));
  assert.equal(w.worker.marketplace.binding("702"), undefined);
  assert.equal(w.journal.get("advert:702"), undefined);
  assert.deepEqual(w.writes, []);
});

test("bind the entire immutable selection before any detail, refuse changed replays", async (t) => {
  const { w, rows } = await approvedRows(t);
  const input = { batchId, rows: structuredClone(rows) };
  const start = w.worker.attachExistingBatch(input);
  input.rows.reverse();
  input.rows[1].target.sku = "CHANGED";
  input.rows[0].approval = "0".repeat(64);
  const job = await start;
  const before = w.journal.entries();
  for (const changed of [
    rows.slice(0, 1),
    [...rows].reverse(),
    input.rows,
    [rows[0], { ...rows[1], approval: "0".repeat(64) }],
    [rows[0], { ...rows[1], target: { ...rows[1].target, sku: "OTHER" } }],
  ]) {
    await assert.rejects(
      w.worker.attachExistingBatch({ batchId, rows: changed }),
      /handoff changed/,
    );
  }
  assert.deepEqual(w.journal.entries(), before);
  const completed = await finish(job);
  assert.deepEqual(completed.counts, { ATTACHED: 2 });
  assert.equal(w.worker.marketplace.binding("701").sku, listing.sku);
  await assert.rejects(job.next(), /handoff changed/);
  assert.ok(!JSON.stringify(w.journal.entries()).includes("reference-701"));
});

test("reject one invalid row anywhere before recording the group or contacting the seller", async (t) => {
  const { w, rows } = await approvedRows(t);
  const before = w.journal.entries();
  const calls = w.cmssy.calls.length;
  w.partner.verifySeller = async () => assert.fail("Unexpected seller request");
  const [a, b] = rows;
  for (const change of [
    { listingId: a.target.listingId },
    { externalOfferId: a.target.externalOfferId },
    { assignmentRevision: 2 },
    { workspaceId: "e".repeat(24) },
    { sellerId: "12" },
  ]) {
    await assert.rejects(
      w.worker.attachExistingBatch({
        batchId,
        rows: [a, { ...b, target: { ...b.target, ...change } }],
      }),
      /handoff changed/,
    );
  }
  const oversized = new Array(250001);
  Object.defineProperty(oversized, 0, {
    get: () => assert.fail("walked oversized input"),
  });
  for (const input of [
    { batchId, rows: [] },
    { batchId, rows: [a, { ...b, approval: [b.approval] }] },
    { batchId, rows: [a, { ...b, approval: null }] },
    { batchId: "", rows },
    { batchId, rows: oversized },
  ]) {
    await assert.rejects(
      w.worker.attachExistingBatch(input),
      /handoff changed/,
    );
  }
  assert.deepEqual(w.journal.entries(), before);
  assert.equal(w.cmssy.calls.length, calls);
});

test("only advert detail 404 becomes durable REVIEW, never a seller 404 or a 503", async (t) => {
  const { w, rows } = await approvedRows(t);
  let fault = "seller";
  const calls = [];
  Object.assign(
    w.partner,
    createPilotPartner({
      token: "fixture",
      sellerId: "42",
      transport: async (url, init) => {
        assert.equal(init.method, "GET");
        const path = new URL(url).pathname.split("/partner/")[1];
        calls.push(path);
        if (path === "users/me")
          return fault === "seller"
            ? new Response(null, { status: 404 })
            : Response.json({ id: 42 });
        if (path === "adverts/701" && fault)
          return new Response(null, { status: Number(fault) });
        return Response.json({ data: w.rows.get(path.split("/")[1]) });
      },
    }),
  );
  const before = w.journal.entries();
  await assert.rejects(w.worker.attachExistingBatch({ batchId, rows }), /404/);
  assert.deepEqual(w.journal.entries(), before);
  fault = "503";
  const job = await w.worker.attachExistingBatch({ batchId, rows });
  await assert.rejects(job.next(), /503/);
  const checkpoint = w.journal.entries();
  fault = "seller";
  await assert.rejects(job.next(), /404/);
  assert.deepEqual(w.journal.entries(), checkpoint);
  fault = "404";
  assert.deepEqual(await job.next(), { done: false, checked: 1, total: 2 });
  assert.equal(calls.filter((p) => p === "adverts/701").length, 2);
  fault = null;
  calls.length = 0;
  const replay = await finish(
    await w.worker.attachExistingBatch({ batchId, rows }),
  );
  assert.deepEqual(replay.items, [
    { externalOfferId: "701", code: "REVIEW" },
    { externalOfferId: "702", code: "ATTACHED" },
  ]);
  assert.equal(calls.includes("adverts/701"), false);
  assert.equal(w.worker.marketplace.binding("701"), undefined);
});

test("a stale assignment or changed seller stops new details and replay of receipts", async (t) => {
  const { w, rows } = await approvedRows(t);
  const first = await w.worker.attachExistingBatch({ batchId, rows });
  await first.next();
  const replay = await w.worker.attachExistingBatch({ batchId, rows });
  const before = w.journal.entries();
  const read = w.cmssy.listings.effectiveCapabilities;
  for (const job of [first, replay]) {
    w.flags.seller = 123;
    await assert.rejects(job.next(), /seller mismatch/);
    w.flags.seller = 42;
    w.cmssy.listings.effectiveCapabilities = async (input) => ({
      ...(await read(input)),
      assignmentRevision: 2,
    });
    await assert.rejects(job.next(), /handoff changed/);
    w.cmssy.listings.effectiveCapabilities = read;
  }
  assert.deepEqual(w.journal.entries(), before);
  assert.equal(w.worker.marketplace.binding("702"), undefined);
});

test("receipt survives loss of control after commit without writing a binding twice", async (t) => {
  const { w, rows } = await approvedRows(t);
  const put = w.journal.put;
  let commits = 0;
  w.journal.put = (key, entry) => {
    const value = put(key, entry);
    if (key === "advert:701" && ++commits === 1) throw new Error("interrupted");
    return value;
  };
  const job = await w.worker.attachExistingBatch({ batchId, rows });
  await assert.rejects(job.next(), /interrupted/);
  const result = await finish(
    await w.worker.attachExistingBatch({ batchId, rows }),
  );
  assert.deepEqual(result.counts, { RECORDED: 1, ATTACHED: 1 });
  assert.equal(commits, 1);
  assert.deepEqual(w.writes, []);
});

test("an unchanged single attachment is confirmed once and remembered on restart", async (t) => {
  const { w, rows } = await approvedRows(t);
  await w.worker.attachExisting(rows[0].target, rows[0].approval);
  const run = async () =>
    finish(await w.worker.attachExistingBatch({ batchId, rows }));
  assert.deepEqual((await run()).counts, { ALREADY_ATTACHED: 1, ATTACHED: 1 });
  const restarted = reopen(t, w);
  const file = join(w.dir, "restart", "journal.jsonl");
  const before = statSync(file).size;
  const replay = await finish(
    await restarted.attachExistingBatch({ batchId, rows }),
  );
  assert.deepEqual(replay.counts, { RECORDED: 2 });
  assert.equal(statSync(file).size, before);
});

test("replay never skips an unresolved local write as clean", async (t) => {
  const { w, rows } = await approvedRows(t);
  const input = { batchId, rows };
  const job = await w.worker.attachExistingBatch(input);
  await job.next();
  const link = w.worker.marketplace.binding("701");
  const { pendingAdverts } = await import("../src/handoff.mjs");
  w.journal.put("write:unknown", { link });
  pendingAdverts(w.journal).set("701", "unknown");
  const result = await finish(await w.worker.attachExistingBatch(input));
  assert.deepEqual(result.items, [
    { externalOfferId: "701", code: "REVIEW" },
    { externalOfferId: "702", code: "ATTACHED" },
  ]);
  assert.deepEqual(w.worker.marketplace.binding("701"), link);
  assert.deepEqual(w.writes, []);
});

test("wrong proof, interrupted commit and retry never overtake a row", async (t) => {
  const { w, rows } = await approvedRows(t);
  rows[0].approval = rows[1].approval;
  const job = await w.worker.attachExistingBatch({ batchId, rows });
  assert.deepEqual(await job.next(), { done: false, checked: 1, total: 2 });
  assert.equal(w.worker.marketplace.binding("701"), undefined);
  const put = w.journal.put;
  w.journal.put = (key, value) => {
    if (key === "advert:702") throw new Error("disk full");
    return put(key, value);
  };
  await assert.rejects(job.next(), /disk full/);
  assert.equal(w.worker.marketplace.binding("702"), undefined);
  w.journal.put = put;
  const result = await job.next();
  assert.deepEqual(result.items, [
    { externalOfferId: "701", code: "REVIEW" },
    { externalOfferId: "702", code: "ATTACHED" },
  ]);
  assert.equal(w.worker.marketplace.binding("702").approval, rows[1].approval);
});

test("two handles share a durable decision, replay yields after 50 and never reads details again", async (t) => {
  const { w, rows } = await approvedRows(t, 51);
  const input = { batchId, rows };
  const calls = [];
  const request = w.partner.request;
  w.partner.request = async (method, path, ...args) => {
    calls.push([method, path]);
    return request(method, path, ...args);
  };
  const [first, second] = await Promise.all([
    w.worker.attachExistingBatch(input),
    w.worker.attachExistingBatch(input),
  ]);
  const firstStep = first.next();
  await assert.rejects(second.next(), /step in progress/);
  const a = await firstStep;
  assert.deepEqual(a, { done: false, checked: 1, total: 51 });
  assert.deepEqual(await second.next(), a);
  assert.deepEqual(calls, [["GET", "adverts/701"]]);
  assert.deepEqual((await finish(first)).counts, { ATTACHED: 51 });
  assert.deepEqual((await finish(second)).counts, { RECORDED: 51 });
  const replay = await w.worker.attachExistingBatch(input);
  assert.deepEqual(await replay.next(), {
    done: false,
    checked: 50,
    total: 51,
  });
  const result = await replay.next();
  assert.equal(result.done, true);
  assert.deepEqual(result.counts, { RECORDED: 51 });
  assert.deepEqual(
    calls,
    rows.map(({ target }) => ["GET", "adverts/" + target.externalOfferId]),
  );
  assert.deepEqual(w.writes, []);
});

test("reassignment during a missing detail aborts before recording a review decision", async (t) => {
  const { w, rows } = await approvedRows(t);
  const job = await w.worker.attachExistingBatch({ batchId, rows });
  w.rows.delete("701");
  const read = w.cmssy.listings.effectiveCapabilities;
  const before = w.journal.entries();
  let checks = 0;
  w.cmssy.listings.effectiveCapabilities = async (input) => ({
    ...(await read(input)),
    assignmentRevision: ++checks === 3 ? 2 : 1,
  });
  await assert.rejects(job.next(), /handoff changed/);
  assert.equal(checks, 3);
  assert.deepEqual(w.journal.entries(), before);
});

test("a second handle cannot replay a throttled detail while the first is running", async (t) => {
  const { w, rows } = await approvedRows(t);
  const a = await w.worker.attachExistingBatch({ batchId, rows });
  const b = await w.worker.attachExistingBatch({ batchId, rows });
  let calls = 0;
  const read = w.partner.request;
  w.partner.request = async (...args) => {
    if (++calls === 1) throw new OlxRateLimit("60");
    return read(...args);
  };
  const outcomes = await Promise.allSettled([a.next(), b.next()]);
  assert.deepEqual(
    outcomes.map((x) => x.status),
    ["rejected", "rejected"],
  );
  assert.equal(calls, 1);
  assert.equal(w.worker.marketplace.binding("701"), undefined);
  assert.deepEqual(await b.next(), { done: false, checked: 1, total: 2 });
});

test("replay after a content command keeps the confirmed link without restoring the previous content", async (t) => {
  const { w, rows } = await approvedRows(t);
  const input = { batchId, rows };
  await finish(await w.worker.attachExistingBatch(input));
  const before = w.worker.marketplace.binding("701");
  w.operator.edit(rows[0].target.listingId, {
    title: "New title",
    price: null,
  });
  const result = await w.command(rows[0].target.listingId, "UPDATE_CONTENT");
  assert.equal(result.outcome, "SUCCEEDED");
  const after = w.worker.marketplace.binding("701");
  assert.notEqual(after.content, before.content);
  const restarted = reopen(t, w);
  const replay = await finish(await restarted.attachExistingBatch(input));
  assert.deepEqual(replay.counts, { RECORDED: 2 });
  assert.deepEqual(restarted.marketplace.binding("701"), after);
  assert.deepEqual(
    w.writes.map((x) => [x.method, x.path]),
    [["PUT", "adverts/701"]],
  );
});

async function approvedScope(t) {
  const { w, rows } = await approvedRows(t, 3);
  const { workspaceId, integrationId, accountId } = w.config;
  const file = join(w.dir, "map.tsv");
  const map =
    ["v1", workspaceId, integrationId, accountId, "42"].join("\t") +
    "\n" +
    rows
      .map(({ target }) => [target.externalOfferId, target.sku].join("\t"))
      .join("\n");
  writeFileSync(file, map);
  const links = rows.map(({ target }) => {
    const { listingId, externalOfferId, sku } = target;
    const o = discoveryOffer(w.rows.get(externalOfferId), since);
    const mark = digest([
      o.fingerprint,
      o.state,
      sku,
      o.categoryId,
      o.quantity,
      o.price?.amountMinor ?? null,
      o.price?.currency ?? null,
    ]);
    return { namespace: "adverts", externalOfferId, listingId, mark };
  });
  const calls = [];
  const setId = "9".repeat(24);
  const api = Object.assign(w.cmssy, {
    async execute(query, variables) {
      assert.match(query, /approvedCatalogPage/);
      calls.push(variables);
      return {
        listing: {
          approvedCatalogPage: {
            accountId,
            assignmentRevision: 1,
            setId,
            page: variables.page,
            pageCount: 2,
            total: links.length,
            links: variables.page ? links : [],
          },
        },
      };
    },
  });
  const env = {
    OLX_SKU_MAP_FILE: file,
    OLX_SKU_MAP_SHA256: createHash("sha256").update(map).digest("hex"),
  };
  return { w, api, calls, setId, env, links, rows };
}

test("approved preview pins all Cmssy pages and hands only verified candidates to the existing batch", async (t) => {
  const { w, calls, setId, env, rows } = await approvedScope(t);
  const approvalFingerprint = "d".repeat(64);
  const job = await w.worker.previewApprovedCatalog({
    env,
    approvalFingerprint,
  });
  const result = await job.nextPage();
  assert.equal(result.done, true);
  assert.equal(result.setId, setId);
  assert.deepEqual(result.counts, { READY: 3 });
  assert.equal(w.worker.marketplace.binding("701"), undefined);
  const expected = {
    accountId: w.config.accountId,
    source: { marketplace: "olx", account: "42" },
    assignmentRevision: 1,
    approvalFingerprint,
  };
  assert.deepEqual(calls, [
    { ...expected, page: 0, setId: null },
    { ...expected, page: 1, setId },
    { ...expected, page: 0, setId },
    { ...expected, page: 1, setId },
  ]);
  assert.deepEqual(
    result.rows.map((r) => r.approval),
    rows.map((r) => r.approval),
  );
  const attached = await finish(
    await w.worker.attachExistingBatch({ batchId, rows: result.rows }),
  );
  assert.deepEqual(attached.counts, { ATTACHED: 3 });
  assert.equal(w.writes.length, 0);
});

test("approved preview separates missing and changed adverts and rejects a retired set", async (t) => {
  const { w, env, links } = await approvedScope(t);
  w.rows.delete("703");
  links[0].mark = "e".repeat(64);
  const job = await w.worker.previewApprovedCatalog({ env });
  let result;
  do result = await job.nextPage();
  while (!result.done);
  assert.deepEqual(result.counts, { REVIEW: 1, READY: 1, NOT_FOUND: 1 });
  assert.deepEqual(
    result.rows.map((row) => row.target.externalOfferId),
    ["702"],
  );
  const retry = await w.worker.previewApprovedCatalog({ env });
  Object.assign(w.cmssy, {
    execute: async () => {
      throw new Error("retired");
    },
  });
  await assert.rejects(async () => {
    while (!(await retry.nextPage()).done) {
      /* continue */
    }
  });
  assert.equal(w.worker.marketplace.binding("702"), undefined);
  assert.equal(w.writes.length, 0);
});

test("approved preview isolates all offers sharing a listing without blocking other rows", async (t) => {
  const { w, links, env } = await approvedScope(t);
  links[1].listingId = links[0].listingId;
  const job = await w.worker.previewApprovedCatalog({ env });
  const result = await job.nextPage();
  assert.deepEqual(
    result.items.map((row) => row.code),
    ["REVIEW", "REVIEW", "READY"],
  );
  assert.deepEqual(
    result.rows.map((row) => row.target.externalOfferId),
    ["703"],
  );
  assert.equal(w.writes.length, 0);
});

test(
  "approved preview releases the pilot queue between final catalog reads",
  { timeout: 3000 },
  async (t) => {
    const { w, api, links, env, rows } = await approvedScope(t);
    const job = await w.worker.previewApprovedCatalog({ env });
    const execute = api.execute;
    let advanced = false;
    api.execute = async (q, vars) => {
      if (!vars.page) {
        await w.worker.previewExisting(rows[0].target);
        advanced = true;
        links[0].mark = "e".repeat(64);
      }
      return execute(q, vars);
    };
    await assert.rejects(job.nextPage(), /handoff changed/);
    assert.equal(advanced, true);
    assert.equal(w.writes.length, 0);
  },
);

test("approved preview checks readiness again after validating the last page", async (t) => {
  const { w, api, env } = await approvedScope(t);
  const job = await w.worker.previewApprovedCatalog({ env });
  const execute = api.execute;
  api.execute = async (q, vars) => {
    if (vars.page === 1)
      Object.assign(w.cmssy.listings, {
        effectiveCapabilities: async () => ({
          status: "WITHDRAWN",
          assignmentRevision: 1,
        }),
      });
    return execute(q, vars);
  };
  await assert.rejects(job.nextPage(), /handoff changed/);
  assert.equal(w.writes.length, 0);
});
