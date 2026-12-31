import assert from "node:assert/strict";
import { test } from "node:test";
import { OPERATIONS, createRuntimeWorker, runOnce } from "./index.mjs";

const WORKER_A = "11111111-1111-4111-8111-111111111111";
const WORKER_B = "22222222-2222-4222-8222-222222222222";
const requestId = (n) => `00000000-0000-4000-8000-00000000000${n}`;
const sample = (stream, fields) => ({ stream, result: "SUCCESS", changed: false, backlog: 0, ...fields });
const heartbeat = (fields) => ({ observed: "PAUSED", inFlight: 0, ack: false, streams: [], ...fields });

// open() returns { cmssy, clock } for one approved binding: cmssy.execute is the
// worker transport, cmssy.operator the manager session, clock.ms the server time.
export function runtimeConformance(label, open) {
  function start(options) {
    const world = open();
    const { cmssy, clock } = world;
    const connect = (workerId, extra) => createRuntimeWorker({
      execute: cmssy.execute, fingerprint: cmssy.fingerprint, workerId, now: () => clock.ms, ...extra,
    });
    const send = (n, action, streams) => cmssy.operator.request({
      fingerprint: cmssy.fingerprint, expectedVersion: cmssy.operator.runtime().version,
      requestId: requestId(n), action, ...(streams && { streams }),
    });
    return { ...world, connect, send, worker: connect(WORKER_A, options) };
  }

  async function running(streams = ["ORDERS"], options) {
    const world = start(options);
    await world.worker.claim();
    world.send(1, "RESUME", streams);
    await world.worker.poll();
    await world.worker.report({ observed: "RUNNING", inFlight: 0, ack: true, streams: [] });
    return world;
  }

  const inputs = (cmssy, from = 0) => cmssy.calls.slice(from).map(({ field, variables }) => [field, variables]);

  test(`${label}: a claim starts paused at version 0 and opens no intake`, async () => {
    const { cmssy, worker } = start();
    const view = await worker.claim();
    assert.deepEqual(view, {
      fingerprint: cmssy.fingerprint, version: 0, desired: "PAUSED", generation: 1,
      enabled: [], command: null, unknown: false,
    }, "The default runtime is paused; a claim alone must never look like permission to run.");
    assert.deepEqual(worker.state().intake, [], "A paused runtime opened intake without a manager RESUME.");
    assert.deepEqual(inputs(cmssy), [
      ["runtimeGeneration", { fingerprint: cmssy.fingerprint }],
      ["claimRuntime", { input: { fingerprint: cmssy.fingerprint, workerId: WORKER_A, expectedGeneration: 0 } }],
    ], "The claim must send the bootstrap generation and nothing else about the host.");
    await assert.rejects(worker.claim(), { code: "ALREADY_CLAIMED" });
  });

  test(`${label}: RESUME opens only the listed streams and is acknowledged once running`, async () => {
    const { cmssy, worker, send } = start();
    await worker.claim();
    send(1, "RESUME", ["ORDERS", "PAYMENTS"]);
    const seen = await worker.poll();
    assert.deepEqual(seen.command, { action: "RESUME", version: 1, requestId: requestId(1) });
    assert.deepEqual(worker.state().intake, ["ORDERS", "PAYMENTS"],
      "Intake must be exactly the manager's explicit stream list, not every stream the connector supports.");
    for (const observed of ["UNKNOWN", "PAUSED"])
      await assert.rejects(worker.report(heartbeat({ observed, ack: true })), { code: "INVALID_REPORT" },
        "RESUME requires an observed RUNNING acknowledgement.");
    const acked = await worker.report({ observed: "RUNNING", inFlight: 0, ack: true, streams: [] });
    assert.equal(acked.command, null);
    assert.equal(cmssy.operator.runtime().command, null, "The ACK never reached the server, so the manager would wait forever.");
    assert.deepEqual(inputs(cmssy, 2), [
      ["pollRuntime", { input: { fingerprint: cmssy.fingerprint, workerId: WORKER_A, generation: 1, sequence: 1 } }],
      ["reportRuntime", { input: {
        fingerprint: cmssy.fingerprint, workerId: WORKER_A, generation: 1, sequence: 2,
        version: 1, observed: "RUNNING", inFlight: 0, ack: true, streams: [],
      } }],
    ], "Poll and report share one strictly increasing sequence and carry the current command version.");
    assert.deepEqual([...new Set(cmssy.calls.map((call) => call.field))].sort(),
      ["claimRuntime", "pollRuntime", "reportRuntime", "runtimeGeneration"],
      "The worker must use only its four operations and never the operator session's.");
  });

  test(`${label}: SYNC_NOW is acknowledged only after a run, even one that changed nothing`, async () => {
    const { cmssy, worker, send } = await running();
    send(2, "SYNC_NOW");
    await worker.poll();
    const before = cmssy.calls.length;
    await assert.rejects(worker.report({ observed: "RUNNING", inFlight: 0, ack: true, streams: [] }),
      { code: "INVALID_REPORT" }, "A sync was acknowledged without any completed check.");
    assert.equal(cmssy.calls.length, before, "The refused ACK was still sent to Cmssy.");
    const acked = await worker.report({ observed: "RUNNING", inFlight: 0, ack: true, streams: [sample("ORDERS")] });
    assert.equal(acked.command, null, "A completed check with zero changes is a real run and must be acknowledgeable.");
    assert.equal(cmssy.calls.at(-1).variables.input.sequence, 4,
      "The refused report consumed a sequence number although nothing was sent.");
    assert.deepEqual(cmssy.calls.at(-1).variables.input.streams,
      [{ stream: "ORDERS", result: "SUCCESS", changed: false, backlog: 0 }]);
    assert.deepEqual(cmssy.operator.runtime().streams, [{
      stream: "ORDERS", freshness: "FRESH", lastCheckAt: "1970-01-01T00:00:00.000Z",
      lastSuccessAt: "1970-01-01T00:00:00.000Z", lastChangeAt: null, backlog: 0, failure: null,
    }], "The manager sees no freshness for the zero-change run.");
  });

  test(`${label}: SYNC_NOW requires every enabled stream exactly once in the ACK itself`, async () => {
    const { cmssy, worker, send } = await running(["ORDERS", "PAYMENTS"]);
    const orders = sample("ORDERS");
    const payments = sample("PAYMENTS", { result: "RATE_LIMITED", backlog: null });
    const ack = heartbeat({ observed: "RUNNING", ack: true, streams: [orders, payments] });
    send(2, "SYNC_NOW");
    const session = { fingerprint: cmssy.fingerprint, workerId: WORKER_A, generation: 1 };
    const report = (sequence, streams) => cmssy.execute(OPERATIONS.reportRuntime,
      { input: { ...session, sequence, version: 2, ...ack, streams } });
    await assert.rejects(report(3, ack.streams), { code: "COMMAND_NOT_DELIVERED" }, "A guessed version acknowledged an unseen command.");
    await worker.poll();
    await assert.rejects(report(3, ack.streams), { code: "SEQUENCE_REPLAYED" }, "A poll sequence was reused for a report.");
    await assert.rejects(report(4, [orders, orders]), { code: "INVALID_SAMPLE" });
    await assert.rejects(report(4, [orders]), { code: "ACK_REFUSED" });
    await worker.report({ ...ack, ack: false });
    const before = cmssy.calls.length;
    for (const streams of [[], [orders], [orders, orders]])
      await assert.rejects(worker.report({ ...ack, streams }), { code: "INVALID_REPORT" },
        "Previous samples or duplicate streams cannot prove a complete pass.");
    assert.equal(cmssy.calls.length, before, "A partial ACK escaped local validation.");
    assert.equal((await worker.report(ack)).command, null, "A completed failure is still a sample.");
  });

  test(`${label}: PAUSE closes intake at once and is acknowledged only when drained`, async () => {
    const { cmssy, worker, send } = await running();
    await worker.report({ observed: "RUNNING", inFlight: 2, ack: false, streams: [] });
    send(2, "PAUSE");
    await worker.poll();
    assert.deepEqual(worker.state().intake, [], "PAUSE must stop intake before the drain finishes.");
    const before = cmssy.calls.length;
    for (const [report, why] of [
      [{ observed: "RUNNING", inFlight: 2, ack: false, streams: [] }, "RUNNING was reported against desired PAUSED."],
      [{ observed: "PAUSED", inFlight: 2, ack: false, streams: [] }, "PAUSED was claimed with effects still outstanding."],
      [{ observed: "DRAINING", inFlight: 2, ack: true, streams: [] }, "A drain in progress acknowledged the PAUSE."],
      [{ observed: "DRAINING", inFlight: 0, ack: false, streams: [] }, "DRAINING was reported with nothing outstanding."],
    ]) await assert.rejects(worker.report(report), { code: "INVALID_REPORT" }, why);
    assert.equal(cmssy.calls.length, before);
    const draining = await worker.report({ observed: "DRAINING", inFlight: 2, ack: false, streams: [] });
    assert.equal(draining.command.action, "PAUSE", "The command must stay outstanding while draining.");
    const paused = await worker.report({ observed: "PAUSED", inFlight: 0, ack: true, streams: [] });
    assert.deepEqual([paused.desired, paused.command], ["PAUSED", null]);
  });

  test(`${label}: PAUSE supersedes an outstanding command and a stale or replayed request cannot`, async () => {
    const { cmssy, worker, send } = await running();
    const sync = { fingerprint: cmssy.fingerprint, expectedVersion: 1, requestId: requestId(2), action: "SYNC_NOW" };
    const first = cmssy.operator.request(sync);
    assert.deepEqual(cmssy.operator.request(sync), first, "A retried request must return the first result, not a second command.");
    assert.throws(() => cmssy.operator.request({ ...sync, action: "RECOVER" }), { code: "IDEMPOTENCY_CONFLICT" });
    assert.throws(() => cmssy.operator.request({ ...sync, requestId: requestId(3) }), { code: "VERSION_CONFLICT" });
    assert.throws(() => send(4, "RECOVER"), { code: "COMMAND_OUTSTANDING" });
    send(5, "PAUSE");
    const view = await worker.poll();
    assert.deepEqual(view.command, { action: "PAUSE", version: 3, requestId: requestId(5) });
    assert.throws(() => send(6, "PAUSE"), { code: "COMMAND_OUTSTANDING" });
    assert.deepEqual(cmssy.operator.request(sync).command, view.command, "Replay returned obsolete desired state.");
  });

  test(`${label}: interrupting a delivered SYNC_NOW quarantines the binding`, async () => {
    const { worker, send } = await running();
    send(2, "SYNC_NOW");
    await worker.poll();
    send(3, "PAUSE");
    const view = await worker.poll();
    assert.deepEqual([view.unknown, view.desired, view.command, worker.state().intake], [true, "PAUSED", null, []]);
  });

  test(`${label}: UNKNOWN is latched, blocks intake and no report or PAUSE clears it`, async () => {
    const { cmssy, worker, send } = await running();
    const view = await worker.report({ observed: "UNKNOWN", inFlight: 1, ack: false, streams: [] });
    assert.equal(view.unknown, true);
    assert.deepEqual(worker.state().intake, [], "An uncertain effect must block all new dispatch.");
    const before = cmssy.calls.length;
    for (const observed of ["RUNNING", "PAUSED"])
      await assert.rejects(worker.report({ observed, inFlight: 0, ack: false, streams: [] }), { code: "INVALID_REPORT" },
        `The worker cleared its own UNKNOWN by reporting ${observed}.`);
    assert.equal(cmssy.calls.length, before);
    assert.deepEqual([view.desired, view.command], ["PAUSED", null]);
    assert.throws(() => send(2, "PAUSE"), { code: "UNKNOWN" });
    assert.throws(() => send(3, "RESUME", ["ORDERS"]), { code: "UNKNOWN" });
    await assert.rejects(worker.report({ observed: "UNKNOWN", inFlight: 1, ack: true, streams: [] }), { code: "INVALID_REPORT" },
      "UNKNOWN acknowledged a command other than RECOVER.");
  });

  test(`${label}: UNKNOWN latches before the response, so a lost report cannot reopen intake`, async () => {
    const world = start();
    let cut = false;
    const worker = createRuntimeWorker({
      fingerprint: world.cmssy.fingerprint, workerId: WORKER_A, now: () => world.clock.ms,
      execute: async (query, variables) => {
        if (cut) throw new Error("socket closed");
        return world.cmssy.execute(query, variables);
      },
    });
    await worker.claim();
    cut = true;
    await assert.rejects(worker.report({ observed: "UNKNOWN", inFlight: 1, ack: false, streams: [] }), { code: "TRANSPORT_FAILED" });
    assert.equal(worker.state().uncertain, true);
  });

  test(`${label}: RECOVER can be acknowledged as UNKNOWN and still leaves the quarantine`, async () => {
    const { cmssy, worker, send } = await running();
    assert.throws(() => send(2, "RECOVER"), { code: "INVALID_ACTION" });
    await worker.report({ observed: "UNKNOWN", inFlight: 1, ack: false, streams: [] });
    send(2, "RECOVER");
    const checked = [];
    const pending = await runOnce(worker, async (stream) => checked.push(stream));
    assert.deepEqual([pending.command?.action, pending.unknown, checked], ["RECOVER", true, []],
      "A readback requires explicit host action and cannot be performed by a normal pass.");
    await assert.rejects(worker.report(heartbeat({ observed: "UNKNOWN", inFlight: 1, ack: true })),
      { code: "INVALID_REPORT" }, "Readback cannot be confirmed while work remains outstanding.");
    const view = await worker.report(heartbeat({ observed: "UNKNOWN", ack: true }));
    assert.deepEqual([view.command, view.unknown], [null, true], "RECOVER must not clear UNKNOWN.");
    assert.equal(cmssy.operator.runtime().status, "UNKNOWN");
  });

  test(`${label}: quarantine survives lease loss and blocks the next worker`, async () => {
    const { cmssy, clock, connect, worker } = await running();
    await worker.report({ observed: "RUNNING", inFlight: 1, ack: false, streams: [] });
    clock.ms += 90_000;
    assert.equal(cmssy.operator.runtime().unknown, true, "A lease lost with outstanding work must quarantine the runtime.");
    const next = connect(WORKER_B);
    const view = await next.claim();
    assert.deepEqual([view.desired, view.unknown, view.generation], ["PAUSED", true, 2]);
    assert.deepEqual(next.state().intake, [], "The next worker reopened dispatch over an unresolved UNKNOWN.");
    await assert.rejects(next.report({ observed: "RUNNING", inFlight: 0, ack: false, streams: [] }), { code: "INVALID_REPORT" });
    await assert.rejects(next.report(heartbeat()), { code: "INVALID_REPORT" });
    assert.equal((await next.report(heartbeat({ observed: "UNKNOWN" }))).unknown, true);
  });

  test(`${label}: a lease lost with nothing outstanding does not quarantine`, async () => {
    const { cmssy, clock } = await running();
    clock.ms += 90_000;
    assert.deepEqual([cmssy.operator.runtime().unknown, cmssy.operator.runtime().status], [false, "OFFLINE"]);
  });

  test(`${label}: a lease lost with an unacknowledged SYNC_NOW quarantines`, async () => {
    const { cmssy, clock, worker, send } = await running();
    send(2, "SYNC_NOW");
    await worker.poll();
    clock.ms += 90_000;
    assert.equal(cmssy.operator.runtime().unknown, true);
  });

  test(`${label}: the worker stops itself when its lease runs out and never reclaims`, async () => {
    const { cmssy, clock, worker } = await running();
    clock.ms += 59_999;
    assert.deepEqual(worker.state().intake, ["ORDERS"]);
    await worker.poll();
    clock.ms += 59_999;
    assert.deepEqual(worker.state().intake, ["ORDERS"], "A successful poll did not renew the local lease deadline.");
    clock.ms += 1;
    const before = cmssy.calls.length;
    assert.deepEqual([worker.state().intake, worker.state().stopped], [[], "LEASE_EXPIRED"],
      "Intake stayed open past the local deadline, when another host may already hold the session.");
    await assert.rejects(worker.poll(), { code: "STOPPED" });
    await assert.rejects(worker.report(heartbeat()), { code: "STOPPED" });
    await assert.rejects(worker.claim(), { code: "STOPPED" }, "The worker reclaimed a session it had lost.");
    assert.equal(cmssy.calls.length, before, "A stopped worker still called Cmssy.");
  });

  test(`${label}: one session per binding; a second host is refused while the lease is live`, async () => {
    const { cmssy, connect, worker } = await running();
    const second = connect(WORKER_B);
    await assert.rejects(second.claim(), { code: "TRANSPORT_FAILED" });
    assert.equal(second.state().stopped, "TRANSPORT_FAILED");
    assert.equal(cmssy.calls.at(-1).variables.input.expectedGeneration, 1);
    assert.equal((await worker.poll()).generation, 1, "The refused claim disturbed the live holder.");
  });

  test(`${label}: a stale generation stops for good once another host has claimed`, async () => {
    const { cmssy, clock, connect, worker } = await running(["ORDERS"], { now: () => 0, leaseMs: 90_000 });
    clock.ms += 90_000;
    const next = connect(WORKER_B);
    assert.equal((await next.claim()).generation, 2);
    assert.deepEqual(cmssy.calls.at(-1).variables.input,
      { fingerprint: cmssy.fingerprint, workerId: WORKER_B, expectedGeneration: 1 },
      "A new claim must present the current generation read from runtimeGeneration.");
    await assert.rejects(worker.poll(), { code: "TRANSPORT_FAILED" });
    const before = cmssy.calls.length;
    assert.deepEqual([worker.state().intake, worker.state().stopped], [[], "TRANSPORT_FAILED"]);
    await assert.rejects(worker.claim(), { code: "STOPPED" }, "The stale worker tried to take the session back.");
    await assert.rejects(worker.poll(), { code: "STOPPED" });
    assert.equal(cmssy.calls.length, before);
    assert.equal((await next.poll()).generation, 2);
  });

  test(`${label}: lost access and a rebind both stop the worker`, async () => {
    const revoked = await running();
    revoked.cmssy.revoke();
    await assert.rejects(revoked.worker.poll(), { code: "TRANSPORT_FAILED" });
    assert.deepEqual(revoked.worker.state().intake, []);

    const rebound = await running();
    await rebound.worker.report({ observed: "UNKNOWN", inFlight: 1, ack: false, streams: [] });
    rebound.cmssy.rebind();
    await assert.rejects(rebound.worker.poll(), { code: "TRANSPORT_FAILED" });
    const view = await rebound.connect(WORKER_B, { fingerprint: rebound.cmssy.fingerprint }).claim();
    assert.deepEqual([view.desired, view.enabled, view.unknown], ["PAUSED", [], true],
      "A rebind must come back paused, without streams, and with UNKNOWN intact.");
  });

  test(`${label}: reports carry enumerated samples only, never provider data`, async () => {
    const { cmssy, worker } = await running(["ORDERS", "REFUNDS"]);
    const before = cmssy.calls.length;
    const refused = [
      heartbeat({ observed: "RUNNING", streams: [sample("ORDERS", { orderId: "A-1", buyer: "jan@example.com" })] }),
      heartbeat({ observed: "RUNNING", streams: [sample("PAYMENTS")] }),
      heartbeat({ observed: "RUNNING", streams: [sample("CUSTOMERS")] }),
      heartbeat({ observed: "RUNNING", streams: [sample("ORDERS", { result: "HTTP 500: upstream body" })] }),
      heartbeat({ observed: "RUNNING", streams: [sample("ORDERS", { result: "FAILED", changed: true })] }),
      heartbeat({ observed: "RUNNING", streams: [sample("ORDERS", { changed: 1 })] }),
      heartbeat({ observed: "RUNNING", streams: [sample("ORDERS", { backlog: -1 })] }),
      heartbeat({ observed: "RUNNING", streams: [sample("ORDERS", { backlog: undefined })] }),
      heartbeat({ observed: "RUNNING", streams: "ORDERS" }),
      heartbeat({ observed: "RUNNING", note: "token=abc" }),
      heartbeat({ observed: "IDLE" }),
      heartbeat({ observed: "PAUSED" }),
      heartbeat({ observed: "RUNNING", streams: [sample("ORDERS"), sample("ORDERS")] }),
      heartbeat({ observed: "RUNNING", streams: Array(1) }),
      heartbeat({ observed: "DRAINING", inFlight: 1 }),
      heartbeat({ observed: "RUNNING", inFlight: 2147483648 }),
      heartbeat({ observed: "RUNNING", inFlight: -1 }),
      heartbeat({ observed: "RUNNING", ack: "yes" }),
      heartbeat({ observed: "RUNNING", ack: true }),
      undefined,
    ];
    assert.equal(refused.length, 20);
    for (const report of refused)
      await assert.rejects(worker.report(report), { code: "INVALID_REPORT" }, `Accepted ${JSON.stringify(report)}`);
    assert.equal(cmssy.calls.length, before, "A refused report reached the transport.");
    const view = await worker.report(heartbeat({
      observed: "RUNNING", streams: [sample("ORDERS", { changed: true, backlog: 7 }), sample("REFUNDS", { result: "AUTH_FAILED", backlog: null })],
    }));
    assert.equal(view.version, 1, "A refused report broke the session for the next valid one.");
    assert.deepEqual(cmssy.calls.at(-1).variables.input.streams, [
      { stream: "ORDERS", result: "SUCCESS", changed: true, backlog: 7 },
      { stream: "REFUNDS", result: "AUTH_FAILED", changed: false, backlog: null },
    ]);
  });

  test(`${label}: the view is read-only and calls do not overlap`, async () => {
    const { worker } = await running();
    const { view, intake } = worker.state();
    assert.throws(() => view.enabled.push("REFUNDS"), TypeError, "A host could widen its own stream list.");
    assert.throws(() => { view.desired = "RUNNING"; }, TypeError);
    intake.push("REFUNDS");
    assert.deepEqual(worker.state().intake, ["ORDERS"]);
    const first = worker.poll();
    await assert.rejects(worker.poll(), { code: "BUSY" }, "Overlapping calls would race the sequence.");
    await first;
    assert.equal(worker.state().stopped, null);
  });

  test(`${label}: runOnce checks only open streams and acknowledges what it proved`, async () => {
    const { cmssy, worker, send } = start();
    await worker.claim();
    const checked = [];
    const check = async (stream) => {
      checked.push(stream);
      return { result: "SUCCESS", changed: false, backlog: 0 };
    };
    await runOnce(worker, check);
    assert.deepEqual(checked, [], "A paused runtime ran a marketplace check.");
    assert.equal(cmssy.calls.at(-1).variables.input.observed, "PAUSED");

    send(1, "RESUME", ["ORDERS", "REFUNDS"]);
    assert.equal((await runOnce(worker, check)).command, null);
    assert.deepEqual(checked, ["ORDERS", "REFUNDS"]);
    assert.deepEqual(cmssy.calls.at(-1).variables.input, {
      fingerprint: cmssy.fingerprint, workerId: WORKER_A, generation: 1, sequence: 8, version: 1,
      observed: "RUNNING", inFlight: 0, ack: true,
      streams: [sample("ORDERS"), sample("REFUNDS")],
    });

    send(2, "PAUSE");
    checked.length = 0;
    const paused = await runOnce(worker, check);
    assert.deepEqual([checked, paused.command, paused.desired], [[], null, "PAUSED"]);
  });

  test(`${label}: runOnce fences the entire pass and honours PAUSE between checks`, async () => {
    const { cmssy, worker, send } = await running(["ORDERS", "REFUNDS"]);
    const checked = [];
    let release;
    let entered;
    const gate = new Promise((resolve) => { release = resolve; });
    const ready = new Promise((resolve) => { entered = resolve; });
    const pass = runOnce(worker, async (stream) => {
      checked.push(stream);
      entered();
      await gate;
      return { result: "SUCCESS", changed: false, backlog: 0 };
    });
    await ready;
    try {
      assert.equal(cmssy.operator.runtime().inFlight, 1, "Crash during a check would leave no durable evidence.");
      assert.deepEqual(worker.state().intake, [], "Concurrent intake opened during a check.");
      await assert.rejects(worker.poll(), { code: "BUSY" });
      await assert.rejects(worker.report(heartbeat()), { code: "BUSY" });
      await assert.rejects(runOnce(worker, async () => checked.push("overlap")), { code: "BUSY" });
      send(2, "PAUSE");
    } finally {
      release();
    }
    const view = await pass;
    assert.deepEqual([checked, view.desired, cmssy.operator.runtime().inFlight], [["ORDERS"], "PAUSED", 0],
      "A second stream started after PAUSE, or a completed check stayed in flight.");
  });

  test(`${label}: loss of lease mid-check blocks the next dispatch and quarantines outstanding work`, async () => {
    const { cmssy, worker, clock } = await running(["ORDERS", "PAYMENTS"]);
    const checked = [];
    await assert.rejects(runOnce(worker, async (stream) => {
      checked.push(stream);
      clock.ms += 60_000;
      return { result: "SUCCESS", changed: false, backlog: null };
    }), { code: "LEASE_EXPIRED" });
    assert.deepEqual(checked, ["ORDERS"], "The expired worker dispatched a second stream.");
    clock.ms += 30_000;
    assert.equal(cmssy.operator.runtime().unknown, true, "The next worker could replay an unfinished check.");
  });

  test(`${label}: runOnce reports UNKNOWN when a check cannot tell what happened`, async () => {
    const { cmssy, worker } = await running(["ORDERS", "PAYMENTS", "REFUNDS"]);
    const checked = [];
    const check = async (stream) => {
      checked.push(stream);
      if (stream === "PAYMENTS") throw new Error("timeout after dispatch, order 4411");
      return { result: "SUCCESS", changed: true, backlog: null };
    };
    const view = await runOnce(worker, check);
    assert.deepEqual(checked, ["ORDERS", "PAYMENTS"], "Work continued after an unknown outcome.");
    assert.equal(view.unknown, true);
    const sent = cmssy.calls.at(-1).variables.input;
    assert.deepEqual([sent.observed, sent.inFlight, sent.ack, sent.streams],
      ["UNKNOWN", 1, false, [{ stream: "ORDERS", result: "SUCCESS", changed: true, backlog: null }]]);
    assert.ok(!JSON.stringify(cmssy.calls).includes("4411"), "The check's error text was sent to Cmssy.");
    checked.length = 0;
    await runOnce(worker, check);
    assert.deepEqual(checked, [], "The next pass dispatched again over an unresolved UNKNOWN.");
    assert.equal(cmssy.calls.at(-1).variables.input.observed, "UNKNOWN");
  });

  test(`${label}: runOnce refuses a check result that carries provider data`, async () => {
    const { cmssy, worker } = await running();
    const before = cmssy.calls.length;
    await assert.rejects(runOnce(worker, async () => ({ result: "SUCCESS", changed: true, backlog: 1, stream: "REFUNDS", ids: ["A-1"] })),
      { code: "INVALID_REPORT" });
    assert.equal(cmssy.operator.runtime().unknown, true, "A malformed result cannot reopen dispatch.");
    assert.deepEqual(cmssy.calls.at(-1).variables.input.streams, []);
    assert.ok(!JSON.stringify(cmssy.calls.slice(before)).includes("A-1"), "Provider data escaped an invalid check.");
  });
}
