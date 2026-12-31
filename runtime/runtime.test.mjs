import assert from "node:assert/strict";
import { test } from "node:test";
import { runtimeConformance } from "./conformance.mjs";
import { createFakeCmssy } from "./fake-cmssy.mjs";
import { OPERATIONS, createRuntimeWorker } from "./index.mjs";

const FINGERPRINT = "ab".repeat(32);
const WORKER = "11111111-1111-4111-8111-111111111111";
const REQUEST = "00000000-0000-4000-8000-000000000001";
const SECRET = "Bearer sk-live-123 jan@example.com";
const VIEW = Object.freeze({
  fingerprint: FINGERPRINT, version: 1, desired: "RUNNING", generation: 1,
  enabled: ["ORDERS"], command: null, unknown: false,
});

function open(hostingMode) {
  const clock = { ms: 0 };
  return { clock, cmssy: createFakeCmssy({ hostingMode, now: () => clock.ms }) };
}

runtimeConformance("hosted", () => open("MANAGED"));
runtimeConformance("external", () => open("SELF_HOSTED"));

// A transport that replays scripted answers: a function is called, a value is returned.
function scripted(...answers) {
  const sent = [];
  const execute = async (query, variables) => {
    sent.push({ query, variables });
    const answer = answers.shift();
    return typeof answer === "function" ? answer() : answer;
  };
  return { execute, sent };
}
const claimed = (...answers) => scripted(
  { integration: { runtimeGeneration: 0 } }, { integration: { claimRuntime: VIEW } }, ...answers,
);
const connect = (transport, options) =>
  createRuntimeWorker({ execute: transport.execute, fingerprint: FINGERPRINT, workerId: WORKER, now: () => 0, ...options });

test("the GraphQL documents are the frozen contract", () => {
  assert.deepEqual({ ...OPERATIONS }, {
    runtimeGeneration:
      "query RuntimeGeneration($fingerprint: String!) { integration { runtimeGeneration(fingerprint: $fingerprint) } }",
    claimRuntime: "mutation Runtime($input: JSON!) { integration { claimRuntime(input: $input) } }",
    pollRuntime: "mutation Runtime($input: JSON!) { integration { pollRuntime(input: $input) } }",
    reportRuntime: "mutation Runtime($input: JSON!) { integration { reportRuntime(input: $input) } }",
  }, "A changed document asks Cmssy for a field the connector:runtime scope does not allow.");
});

test("hosted and external bindings have different fingerprints and cannot share a session", async () => {
  const hosted = open("MANAGED");
  const external = open("SELF_HOSTED");
  assert.match(hosted.cmssy.fingerprint, /^[0-9a-f]{64}$/);
  assert.notEqual(hosted.cmssy.fingerprint, external.cmssy.fingerprint);
  const worker = createRuntimeWorker({ execute: external.cmssy.execute, fingerprint: hosted.cmssy.fingerprint, workerId: WORKER });
  await assert.rejects(worker.claim(), { code: "TRANSPORT_FAILED" });
  assert.equal(external.cmssy.operator.runtime().generation, 0, "A worker approved for another hosting mode took the session.");
});

test("every boot gets its own random workerId", () => {
  const { execute } = scripted();
  const ids = [1, 2].map(() => createRuntimeWorker({ execute, fingerprint: FINGERPRINT }).workerId);
  assert.match(ids[0], /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.notEqual(ids[0], ids[1], "Two boots sharing a workerId would replay each other's claim.");
});

test("an unusable configuration is refused before any call", () => {
  const { execute, sent } = scripted();
  const base = { execute, fingerprint: FINGERPRINT, workerId: WORKER };
  const refused = [
    { ...base, execute: undefined },
    { ...base, now: 0 },
    { ...base, fingerprint: [FINGERPRINT] },
    { ...base, workerId: "11111111-1111-1111-1111-111111111111" },
    { ...base, fingerprint: FINGERPRINT.toUpperCase() },
    { ...base, fingerprint: FINGERPRINT.slice(2) },
    { ...base, fingerprint: undefined },
    { ...base, workerId: "worker-1" },
    { ...base, leaseMs: 90_001 },
    { ...base, leaseMs: 0 },
    { ...base, leaseMs: 1.5 },
  ];
  for (const options of refused)
    assert.throws(() => createRuntimeWorker(options), { code: "INVALID_CONFIG" }, `Accepted ${JSON.stringify(options)}`);
  assert.equal(createRuntimeWorker({ ...base, leaseMs: 90_000 }).workerId, WORKER);
  assert.equal(sent.length, 0);
});

test("nothing can be polled or reported before a claim", async () => {
  const transport = scripted();
  const worker = connect(transport);
  await assert.rejects(worker.poll(), { code: "NOT_CLAIMED" });
  await assert.rejects(worker.report({ observed: "PAUSED", inFlight: 0, ack: false, streams: [] }), { code: "NOT_CLAIMED" });
  assert.deepEqual([worker.state().intake, worker.state().view, transport.sent.length], [[], null, 0]);
});

test("a scripted session that answers correctly stays live", async () => {
  const transport = claimed({ integration: { pollRuntime: VIEW } });
  const worker = connect(transport);
  await worker.claim();
  assert.deepEqual(await worker.poll(), VIEW);
  assert.deepEqual(worker.state(), { workerId: WORKER, stopped: null, uncertain: false, view: VIEW, intake: ["ORDERS"] });
});

const command = { action: "SYNC_NOW", version: 2, requestId: REQUEST };
const sync = { ...VIEW, version: 2, command };
const MISMATCHES = {
  "an operator field": { ...VIEW, operatorEmail: "manager@example.com" },
  "a missing field": { ...VIEW, unknown: undefined },
  "another binding": { ...VIEW, fingerprint: "cd".repeat(32) },
  "another generation": { ...VIEW, generation: 2 },
  "a version that went back": { ...VIEW, version: 0, desired: "PAUSED", enabled: [] },
  "a fractional version": { ...VIEW, version: 1.5 },
  "an unknown desired state": { ...VIEW, desired: "STOPPED" },
  "running at version 0": { ...VIEW, version: 0 },
  "a stream outside the contract": { ...VIEW, version: 2, enabled: ["CUSTOMERS"] },
  "a repeated stream": { ...VIEW, version: 2, enabled: ["ORDERS", "ORDERS"] },
  "streams as text": { ...VIEW, enabled: "ORDERS" },
  "a truthy unknown flag": { ...VIEW, unknown: "false" },
  "a command for another version": { ...sync, command: { ...command, version: 1 } },
  "a command without a version change": { ...VIEW, command: { ...command, version: 1 } },
  "different streams at the same version": { ...VIEW, enabled: ["REFUNDS"] },
  "SYNC_NOW while paused": { ...sync, desired: "PAUSED" },
  "RECOVER while healthy": { ...sync, command: { ...command, action: "RECOVER" } },
  "running without a stream": { ...VIEW, version: 2, enabled: [] },
  "running while quarantined": { ...VIEW, version: 2, unknown: true },
  "a sparse stream list": { ...VIEW, version: 2, enabled: Array(1) },
  "a version beyond the server counter": { ...VIEW, version: 2147483648 },
  "a command with customer data": { ...sync, command: { ...command, customer: "jan@example.com" } },
  "an unknown action": { ...sync, command: { ...command, action: "DELETE" } },
  "a request id that is not a UUID": { ...sync, command: { ...command, requestId: "1" } },
  "PAUSE with desired RUNNING": { ...sync, command: { ...command, action: "PAUSE" } },
  "RESUME with desired PAUSED": { ...sync, desired: "PAUSED", command: { ...command, action: "RESUME" } },
  "a view that is a list": [VIEW],
  "no view": null,
};

test("a response that does not match the contract stops the worker", async () => {
  assert.equal(Object.keys(MISMATCHES).length, 28);
  for (const [name, view] of Object.entries(MISMATCHES)) {
    const worker = connect(claimed({ integration: { pollRuntime: view } }));
    await worker.claim();
    await assert.rejects(worker.poll(), { code: "RESPONSE_MISMATCH", message: "RESPONSE_MISMATCH" }, `Accepted ${name}.`);
    const state = worker.state();
    assert.deepEqual([state.stopped, state.intake, state.view], ["RESPONSE_MISMATCH", [], VIEW],
      `After ${name} the worker kept intake open or stored the bad view.`);
  }
  const envelopes = [
    { integration: { pollRuntime: VIEW }, extensions: { trace: "x" } },
    { integration: { pollRuntime: VIEW, viewer: { email: "manager@example.com" } } },
    { integration: { claimRuntime: VIEW } },
    { integration: null },
    null,
    undefined,
  ];
  for (const envelope of envelopes) {
    const worker = connect(claimed(envelope));
    await worker.claim();
    await assert.rejects(worker.poll(), { code: "RESPONSE_MISMATCH" }, `Accepted ${JSON.stringify(envelope)}`);
  }
});

test("a valid command in the view is accepted", async () => {
  const worker = connect(claimed({ integration: { pollRuntime: sync } }));
  await worker.claim();
  assert.deepEqual((await worker.poll()).command, command);
  assert.throws(() => { worker.state().view.command.requestId = WORKER; }, TypeError);
});

test("a claim that answers with the wrong generation stops before any session exists", async () => {
  const cases = [
    [{ integration: { runtimeGeneration: 0 } }, { integration: { claimRuntime: { ...VIEW, generation: 2 } } }],
    [{ integration: { runtimeGeneration: 3 } }, { integration: { claimRuntime: { ...VIEW, generation: 3 } } }],
    [{ integration: { runtimeGeneration: 0 } }, { integration: { claimRuntime: { ...VIEW, version: 0 } } }],
    [{ integration: { runtimeGeneration: -1 } }],
    [{ integration: { runtimeGeneration: 2147483647 } }],
    [{ integration: { runtimeGeneration: "0" } }],
    [{ integration: { runtimeGeneration: null } }],
  ];
  for (const answers of cases) {
    const transport = scripted(...answers);
    const worker = connect(transport);
    await assert.rejects(worker.claim(), { code: "RESPONSE_MISMATCH" }, `Accepted ${JSON.stringify(answers)}`);
    assert.deepEqual([worker.state().view, worker.state().intake], [null, []]);
    assert.equal(transport.sent.length, answers.length, "The claim was sent with a generation the server never gave.");
    await assert.rejects(worker.claim(), { code: "STOPPED" });
  }
});

test("any GraphQL error or network doubt fails closed and leaks nothing", async () => {
  const failures = [
    () => { throw new Error(SECRET); },
    () => Promise.reject(Object.assign(new Error("401"), { response: { headers: { authorization: SECRET } } })),
    { errors: [{ message: SECRET }] },
    { integration: { pollRuntime: VIEW }, errors: [{ message: SECRET }] },
    { integration: { pollRuntime: VIEW }, errors: [] },
  ];
  for (const failure of failures) {
    const transport = claimed(failure);
    const worker = connect(transport);
    await worker.claim();
    const error = await worker.poll().then(() => null, (thrown) => thrown);
    assert.equal(error?.code, "TRANSPORT_FAILED", "A response with errors was treated as a live session.");
    assert.deepEqual([error.message, Object.keys(error), error.cause], ["TRANSPORT_FAILED", ["code"], undefined],
      "The thrown error carries more than its code; transport text ends up in host logs.");
    assert.ok(!(error.stack + JSON.stringify(worker.state())).includes("sk-live"), "A credential leaked into the error or state.");
    assert.deepEqual([worker.state().stopped, worker.state().intake], ["TRANSPORT_FAILED", []]);
    await assert.rejects(worker.poll(), { code: "STOPPED" });
    assert.equal(transport.sent.length, 3, "The worker retried after an uncertain call.");
  }
});

test("a report whose response is lost stops the worker instead of retrying", async () => {
  const transport = claimed(() => { throw new Error("ECONNRESET"); });
  const worker = connect(transport);
  await worker.claim();
  await assert.rejects(worker.report({ observed: "RUNNING", inFlight: 1, ack: false, streams: [] }), { code: "TRANSPORT_FAILED" });
  assert.equal(transport.sent.length, 3);
  assert.equal(transport.sent[2].variables.input.sequence, 1);
  await assert.rejects(worker.report({ observed: "RUNNING", inFlight: 1, ack: false, streams: [] }), { code: "STOPPED" });
  assert.equal(transport.sent.length, 3, "Replaying a report with a new sequence could double-count an ACK.");
});

test("a late poll cannot revive intake after the old lease has expired", async () => {
  let ms = 0;
  const worker = connect(claimed(() => {
    ms = 60_001;
    return { integration: { pollRuntime: VIEW } };
  }), { now: () => ms });
  await worker.claim();
  await assert.rejects(worker.poll(), { code: "LEASE_EXPIRED" });
  assert.deepEqual([worker.state().stopped, worker.state().intake], ["LEASE_EXPIRED", []]);
});

test("a report cannot change version, ignore UNKNOWN or silently drop a command", async () => {
  for (const [view, observed] of [
    [{ ...sync, version: 3, command: null }, "RUNNING"],
    [sync, "UNKNOWN"],
    [{ ...sync, command: null }, "RUNNING"],
  ]) {
    const worker = connect(claimed({ integration: { pollRuntime: sync } }, { integration: { reportRuntime: view } }));
    await worker.claim();
    await worker.poll();
    await assert.rejects(worker.report({ observed, inFlight: 0, ack: false, streams: [] }),
      { code: "RESPONSE_MISMATCH" }, "An inconsistent report response renewed the session.");
    assert.deepEqual(worker.state().intake, []);
  }
});

test("an operator RESUME cannot grant the worker missing stream permissions", async () => {
  const cmssy = createFakeCmssy({ workerStreams: ["ORDERS"], now: () => 0 });
  const worker = connect(cmssy, { fingerprint: cmssy.fingerprint });
  await worker.claim();
  cmssy.operator.request({
    fingerprint: cmssy.fingerprint, requestId: REQUEST, expectedVersion: 0,
    action: "RESUME", streams: ["ORDERS", "PAYMENTS"],
  });
  await assert.rejects(worker.poll(), { code: "TRANSPORT_FAILED" });
  assert.deepEqual(worker.state().intake, [], "A mixed-scope RESUME unlocked intake.");
  assert.equal(cmssy.operator.runtime().command.action, "RESUME");
});

test("a poll cannot open intake from a paused session without a resume command", async () => {
  const prior = { ...VIEW, desired: "PAUSED", enabled: [] };
  const transport = scripted(
    { integration: { runtimeGeneration: 0 } }, { integration: { claimRuntime: prior } },
    { integration: { pollRuntime: { ...VIEW, version: 2 } } },
  );
  const worker = connect(transport);
  await worker.claim();
  await assert.rejects(worker.poll(), { code: "RESPONSE_MISMATCH" });
  assert.deepEqual(worker.state().intake, []);
});

test("the first view must stand alone without relying on a previous version", async () => {
  for (const invalid of [
    { ...VIEW, enabled: ["OTHER"] },
    { ...VIEW, enabled: ["ORDERS", "ORDERS"] },
    { ...sync, desired: "PAUSED", command: { ...command, action: "RESUME" } },
    { ...sync, desired: "PAUSED", command: { ...command, action: "RECOVER" } },
  ]) {
    const worker = connect(scripted({ integration: { runtimeGeneration: 0 } }, { integration: { claimRuntime: invalid } }));
    await assert.rejects(worker.claim(), { code: "RESPONSE_MISMATCH" });
  }
});

test("a valid pause can neither reverse time nor substitute for a report response", async () => {
  const pause = { ...sync, desired: "PAUSED", command: { ...command, action: "PAUSE" } };
  const later = { ...VIEW, version: 3 };
  const stale = connect(scripted({ integration: { runtimeGeneration: 0 } },
    { integration: { claimRuntime: later } }, { integration: { pollRuntime: pause } }));
  await stale.claim();
  await assert.rejects(stale.poll(), { code: "RESPONSE_MISMATCH" });
  const shifted = connect(claimed({ integration: { reportRuntime: pause } }));
  await shifted.claim();
  await assert.rejects(shifted.report({ observed: "RUNNING", inFlight: 0, ack: false, streams: [] }),
    { code: "RESPONSE_MISMATCH" });
});

test("an unacknowledged pause cannot be overtaken by a resume", async () => {
  const prior = { ...VIEW, desired: "PAUSED", command: { ...command, action: "PAUSE", version: 1 } };
  const next = { ...sync, command: { ...command, action: "RESUME" } };
  const worker = connect(scripted({ integration: { runtimeGeneration: 0 } },
    { integration: { claimRuntime: prior } }, { integration: { pollRuntime: next } }));
  await worker.claim();
  await assert.rejects(worker.poll(), { code: "RESPONSE_MISMATCH" });
  assert.deepEqual(worker.state().intake, []);
});

test("a worker missing stream grants can only confirm the stop", async () => {
  const cmssy = createFakeCmssy({ workerStreams: ["ORDERS"], now: () => 0 });
  const { fingerprint } = cmssy;
  cmssy.operator.request({ fingerprint, requestId: REQUEST, expectedVersion: 0, action: "RESUME", streams: ["PAYMENTS"] });
  cmssy.operator.request({ fingerprint, requestId: WORKER, expectedVersion: 1, action: "PAUSE" });
  const worker = connect(cmssy, { fingerprint });
  await worker.claim();
  assert.equal((await worker.poll()).command.action, "PAUSE");
  const stop = { observed: "PAUSED", ack: true, streams: [], inFlight: 0 };
  for (const [observed, inFlight] of [["UNKNOWN", 0], ["DRAINING", 1]]) {
    await assert.rejects(cmssy.execute(OPERATIONS.reportRuntime, { input: {
      ...stop, fingerprint, workerId: WORKER, generation: 1, sequence: 2, version: 2, observed, inFlight, ack: false,
    } }), { code: "FORBIDDEN" });
  }
  assert.equal((await worker.report(stop)).command, null);
  await assert.rejects(worker.poll(), { code: "TRANSPORT_FAILED" });
});

test("opt-in worker metering counts completed and uncertain checks but never heartbeats", async () => {
  const { cmssy, clock } = open("MANAGED");
  const worker = createRuntimeWorker({
    execute: cmssy.execute, fingerprint: cmssy.fingerprint, now: () => clock.ms, meterUsage: true,
  });
  await worker.claim();
  cmssy.operator.request({
    fingerprint: cmssy.fingerprint, expectedVersion: 0, requestId: REQUEST,
    action: "RESUME", streams: ["ORDERS"],
  });
  await worker.runOnce(() => {
    clock.ms += 15;
    return { result: "SUCCESS", changed: false, backlog: 0 };
  });
  await worker.runOnce(() => {
    clock.ms += 11;
    throw new Error(SECRET);
  });
  const reports = cmssy.calls.filter(({ field }) => field === "reportRuntime")
    .map(({ variables }) => variables.input);
  assert.deepEqual(reports.map((r) => r.usage?.length), [undefined, 1, undefined, 1]);
  const samples = reports.flatMap((r) => r.usage ?? []);
  assert.equal(new Set(samples.map((s) => s.operationId)).size, 2);
  assert.deepEqual(samples.map(({ operationId, ...rest }) => {
    assert.match(operationId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    return rest;
  }), [15, 11].map((workerMs) => ({ stream: "ORDERS", attempt: 1, workerMs })));
  assert.equal(reports.at(-1).observed, "UNKNOWN");
  assert.ok(!JSON.stringify(reports).includes(SECRET));
});

async function meterFixture(options) {
  const { cmssy, clock } = open("MANAGED");
  const worker = createRuntimeWorker({
    execute: cmssy.execute, fingerprint: cmssy.fingerprint, now: () => clock.ms, ...options,
  });
  await worker.claim();
  cmssy.operator.request({
    fingerprint: cmssy.fingerprint, expectedVersion: 0, requestId: REQUEST,
    action: "RESUME", streams: ["ORDERS", "PRODUCTS"],
  });
  const samples = () => cmssy.calls.flatMap(({ variables }) => variables.input?.usage ?? []);
  return { cmssy, worker, samples, clock };
}

test("usage defaults off and a string cannot turn it on", async () => {
  await assert.rejects(meterFixture({ meterUsage: "false" }), { code: "INVALID_CONFIG" });
  const { worker, samples } = await meterFixture();
  await worker.runOnce(() => ({ result: "SUCCESS", changed: false, backlog: 0 }));
  assert.deepEqual(samples(), []);
});

test("each stream keeps its own attempt on invalid results, without invalid fields", async () => {
  const { worker, samples, clock } = await meterFixture({ meterUsage: true });
  await assert.rejects(worker.runOnce((stream) => {
    clock.ms += 9;
    if (stream === "PRODUCTS") return { unexpected: SECRET };
    return { result: "SUCCESS", changed: false, backlog: 0 };
  }), { code: "INVALID_REPORT" });
  assert.deepEqual(samples().map((s) => s.stream), ["ORDERS", "PRODUCTS"]);
  assert.equal(new Set(samples().map((s) => s.operationId)).size, 2);
  assert.ok(!JSON.stringify(samples()).includes(SECRET));
});

test("a new SYNC_NOW keeps the interrupted pass cost separate from its acknowledgement", async () => {
  const { cmssy, worker, samples } = await meterFixture({ meterUsage: true });
  const ok = () => ({ result: "SUCCESS", changed: false, backlog: 0 });
  await worker.runOnce(ok);
  const result = await worker.runOnce(() => {
    cmssy.operator.request({
      fingerprint: cmssy.fingerprint, expectedVersion: 1, action: "SYNC_NOW", requestId: WORKER,
    });
    return ok();
  });
  assert.equal(result.command?.action, "SYNC_NOW");
  assert.deepEqual(samples().map((s) => s.stream), ["ORDERS", "PRODUCTS", "ORDERS"]);
});
