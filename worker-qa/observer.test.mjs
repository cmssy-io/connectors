import assert from "node:assert/strict";
import { test } from "node:test";
import { observe, heartbeatCoverage } from "./observer.mjs";

const at = (s) => `2026-01-01T00:00:${String(s).padStart(2, "0")}.000Z`;
const ev = (s, type, processId, taskId, attemptId) => ({ processId, taskId, attemptId, type, at: at(s) });
const stop = (s, processId) => ({ processId, type: "stop", at: at(s) });
const run = (p, task, attempt, [a, e, k]) => [
  ev(a, "attempt", p, task, attempt),
  ev(e, "effect", p, task, attempt),
  ev(k, "ack", p, task, attempt),
];

test("empty telemetry reports nothing", () => {
  assert.deepEqual(observe([]), {
    overlap: false,
    duplicateEffects: 0,
    attempts: 0,
    effects: 0,
    unconfirmed: 0,
  });
});

test("natural redelivery after ack is a duplicate effect but not an overlap", () => {
  const events = [...run("A", "t1", "a1", [1, 2, 3]), ...run("B", "t1", "b1", [4, 5, 6])];
  assert.deepEqual(
    observe(events),
    { overlap: false, duplicateEffects: 1, attempts: 2, effects: 2, unconfirmed: 0 },
    "B started after A acked, so A was no longer in flight",
  );
});

test("forced overlap: second process attempts while the first is in flight", () => {
  const events = [...run("A", "t1", "a1", [1, 3, 5]), ...run("B", "t1", "b1", [2, 4, 6])];
  assert.deepEqual(observe(events), {
    overlap: true,
    duplicateEffects: 1,
    attempts: 2,
    effects: 2,
    unconfirmed: 0,
  });
  assert.equal(observe([...events].reverse()).overlap, true, "verdict must come from `at`, not input order");
});

test("crash: stop releases the task and leaves its effect unconfirmed", () => {
  const crashed = [ev(1, "attempt", "A", "t1", "a1"), ev(2, "effect", "A", "t1", "a1"), stop(3, "A")];
  assert.deepEqual(
    observe([...crashed, ...run("B", "t1", "b1", [4, 5, 6])]),
    { overlap: false, duplicateEffects: 1, attempts: 2, effects: 2, unconfirmed: 1 },
    "A stopped before B attempted; A never acked its effect",
  );
  const otherStopped = [ev(1, "attempt", "A", "t1", "a1"), stop(2, "C"), ev(3, "attempt", "B", "t1", "b1")];
  assert.equal(observe(otherStopped).overlap, true, "a stop of process C must not release the attempt of A");
});

test("multiple tasks: overlap and duplicates are scoped per task", () => {
  const events = [
    ...run("A", "t1", "a1", [1, 3, 5]),
    ...run("B", "t2", "b1", [2, 4, 6]),
    ev(7, "attempt", "A", "t3", "a2"),
    ev(8, "attempt", "A", "t3", "a3"),
    ev(9, "effect", "A", "t3", "a2"),
    ev(10, "effect", "A", "t3", "a3"),
    ev(11, "effect", "A", "t3", "a3"),
    ev(12, "ack", "A", "t3", "a2"),
  ];
  assert.deepEqual(
    observe(events),
    { overlap: false, duplicateEffects: 2, attempts: 4, effects: 5, unconfirmed: 2 },
    "different tasks and same-process retries never overlap; ack of a2 must not confirm effects of a3",
  );
});

test("equal timestamps keep input order", () => {
  const ack = ev(2, "ack", "A", "t1", "a1");
  const second = ev(2, "attempt", "B", "t1", "b1");
  const first = ev(1, "attempt", "A", "t1", "a1");
  assert.equal(
    observe([second, ack, first]).overlap,
    true,
    "attempt listed before the ack at the same instant",
  );
  assert.equal(
    observe([ack, second, first]).overlap,
    false,
    "ack listed before the attempt at the same instant",
  );
});

test("invalid input is rejected with the offending index", () => {
  const ok = ev(1, "attempt", "A", "t1", "a1");
  assert.throws(() => observe("nope"), { name: "TypeError", message: "events must be an array" });
  const bad = [
    [null, /events\[1\]: not an object/],
    [{ ...ok, type: "retry" }, /events\[1\]: unknown type "retry"/],
    [{ ...ok, processId: "" }, /events\[1\]: missing processId/],
    [{ ...ok, type: "effect", taskId: undefined }, /events\[1\]: effect needs taskId and attemptId/],
    [{ ...ok, attemptId: 7 }, /events\[1\]: attempt needs taskId and attemptId/],
    [{ type: "stop", at: at(1) }, /events\[1\]: missing processId/],
    [{ ...ok, at: "2026-01-01T00:00:01+01:00" }, /events\[1\]: at is not an ISO UTC timestamp/],
    [{ ...ok, at: "2026-13-01T00:00:01Z" }, /events\[1\]: at is not an ISO UTC timestamp/],
    [{ ...ok, at: 1767225601000 }, /events\[1\]: at is not an ISO UTC timestamp/],
  ];
  for (const [event, message] of bad)
    assert.throws(() => observe([ok, event]), { name: "TypeError", message });
});

test("worker heartbeat is not an effect, timestamps must round-trip at millisecond precision", () => {
  const events = run("A", "t1", "a1", [1, 2, 3]);
  const heartbeat = { processId: "A", type: "heartbeat", at: at(4), rss: 5000 };
  assert.deepEqual(observe([...events, heartbeat]), observe(events));
  for (const time of ["2026-02-31T12:00:00.000Z", "2026-03-01T00:00:00.0001Z"])
    assert.throws(() => observe([{ ...heartbeat, at: time }]), /ISO UTC/);
});

const minute = 60_000;
const minutes = 72 * 60;
const stamp = (i) => new Date(Date.UTC(2026, 0, 1) + i * minute).toISOString();
const heartbeat = (i, processId = "A") => ({ type: "heartbeat", processId, at: stamp(i) });
const build = "a".repeat(64);
const processWindow = (processId, from, to) => ({ processId, build, from: stamp(from), to: stamp(to) });
const window = {
  start: stamp(0), end: stamp(minutes), observedAt: stamp(minutes), build,
  processes: [processWindow("A", 0, minutes)],
};
const beats = Array.from({ length: minutes }, (_, i) => heartbeat(i + 1));

test("72h heartbeat coverage counts unique samples despite scrambled export and duplicate lines", () => {
  const events = [beats[5], ...beats].reverse();
  assert.deepEqual(heartbeatCoverage(events, window), {
    start: window.start, end: window.end, build, samples: minutes, maxGapMs: minute, gaps: [],
    processes: 1, silentProcesses: 0, uncoveredMs: 0, overlapMs: 0,
  });
  assert.equal(events[0].at, window.end, "observer must not reorder the caller's export");
});

test("72h heartbeat coverage includes both edges, exact three-minute threshold and silence", () => {
  const events = beats.filter((_, i) => i >= 2 && i !== 59 && i !== 60 && i < minutes - 3);
  events.push({ type: "ack", at: stamp(60), processId: "A", taskId: "t", attemptId: "1" });
  const result = heartbeatCoverage(events, window);
  assert.deepEqual(result.gaps, [
    { from: stamp(0), to: stamp(3) },
    { from: stamp(59), to: stamp(62) },
    { from: stamp(minutes - 3), to: stamp(minutes) },
  ], "activity alone cannot replace a heartbeat");
  const empty = heartbeatCoverage([], window);
  assert.equal(empty.maxGapMs, 72 * 3600_000);
  assert.equal(empty.silentProcesses, 1);
  assert.deepEqual(empty.gaps, [{ from: window.start, to: window.end }]);
});

test("72h heartbeat coverage separates process downtime and overlap from sample gaps", () => {
  const processes = [
    processWindow("B", 21, minutes),
    processWindow("silent", 4, 8),
    processWindow("A", 0, 20),
    processWindow("nested", 5, 6),
  ];
  const events = beats.map((e, i) => i < 20 ? e : heartbeat(i + 1, "B"));
  const result = heartbeatCoverage(events, { ...window, processes });
  assert.deepEqual(result.gaps, []);
  assert.equal(result.uncoveredMs, minute, "even a one-minute process gap must remain visible");
  assert.equal(result.overlapMs, 4 * minute, "triple overlap counts elapsed time once");
  assert.equal(result.silentProcesses, 2);
  assert.equal(result.processes, 4);
  assert.doesNotMatch(JSON.stringify(result), /silent"|nested|processId/, "no raw process identifiers");
});

test("72h heartbeat coverage refuses an incomplete window or unverifiable provenance", () => {
  for (const patch of [
    { end: stamp(minutes - 1), processes: [processWindow("A", 0, minutes - 1)] },
    { observedAt: stamp(minutes - 1) }, { start: "invalid" },
    { processes: [] }, { processes: [...window.processes, ...window.processes] },
    { build: "b".repeat(64) }, { processes: [processWindow("A", 10, 4)] },
    { processes: [processWindow("A", -1, minutes)] },
  ]) assert.throws(() => heartbeatCoverage([], { ...window, ...patch }), TypeError);
  for (const event of [heartbeat(1, "other"), heartbeat(-1), heartbeat(minutes + 1)]) {
    assert.throws(() => heartbeatCoverage([event], window), /process window/);
  }
  assert.throws(() => heartbeatCoverage([stop(1, "A"), heartbeat(2)], window), /stop/);
});

test("72h heartbeat coverage ends availability at shutdown even when the last sample is recent", () => {
  const events = [...beats.slice(0, -1), { ...heartbeat(minutes - 0.5), type: "stop" }];
  const result = heartbeatCoverage(events, window);
  assert.equal(result.uncoveredMs, 30_000, "a process lifetime cannot mask an early clean stop");
  assert.equal(result.maxGapMs, minute, "stop does not count as a sample");
  assert.equal(result.samples, minutes - 1);
});

test("72h heartbeat coverage preserves host overlap during a clean shutdown", () => {
  const processes = [processWindow("A", 0, 61), processWindow("B", 60, minutes)];
  const result = heartbeatCoverage([{ ...heartbeat(60), type: "stop" }], { ...window, processes });
  assert.equal(result.overlapMs, minute, "worker stop precedes host exit");
  assert.equal(result.uncoveredMs, 0);
});

test("72h heartbeat coverage measures the longest internal gap and not only the tail", () => {
  const result = heartbeatCoverage(beats.filter((_, i) => i < 10 || i >= 16), window);
  assert.equal(result.maxGapMs, 7 * minute);
  assert.throws(() => heartbeatCoverage([], {
    ...window, build: "bad", processes: [{ ...window.processes[0], build: "bad" }],
  }), /build/);
});
