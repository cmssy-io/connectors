// External observer for synthetic worker telemetry. Pure: no I/O, no clock, no network.
const TYPES = new Set(["attempt", "effect", "ack", "stop", "heartbeat"]);
const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const isId = (value) => typeof value === "string" && value.length > 0;

function timestamp(at, field) {
  const time = typeof at === "string" && ISO_UTC.test(at) ? Date.parse(at) : NaN;
  if (Number.isNaN(time) || new Date(time).toISOString() !== at)
    throw new TypeError(field + " is not an ISO UTC timestamp");
  return time;
}

function parse(event, index) {
  const fail = (why) => {
    throw new TypeError(`events[${index}]: ${why}`);
  };
  if (event === null || typeof event !== "object") fail("not an object");
  const { processId, taskId, attemptId, type, at } = event;
  if (!TYPES.has(type)) fail(`unknown type ${JSON.stringify(type)}`);
  if (!isId(processId)) fail("missing processId");
  if (type !== "stop" && type !== "heartbeat" && !(isId(taskId) && isId(attemptId)))
    fail(`${type} needs taskId and attemptId`);
  const time = timestamp(at, "events[" + index + "]: at");
  return { processId, taskId, type, time, key: JSON.stringify([processId, taskId, attemptId]) };
}

function timeline(events) {
  if (!Array.isArray(events)) throw new TypeError("events must be an array");
  return Array.from(events, parse).sort((a, b) => a.time - b.time); // stable: ties keep input order
}

export function observe(events) {
  const ordered = timeline(events);
  const inFlight = new Map(); // attempt key -> { processId, taskId }
  const pending = new Map(); // attempt key -> effects not yet acked
  const perTask = new Map(); // taskId -> effect count
  const result = { overlap: false, duplicateEffects: 0, attempts: 0, effects: 0, unconfirmed: 0 };
  for (const { processId, taskId, type, key } of ordered) {
    if (type === "heartbeat") continue;
    if (type === "stop") {
      for (const [k, a] of inFlight) if (a.processId === processId) inFlight.delete(k);
    } else if (type === "attempt") {
      result.attempts += 1;
      for (const a of inFlight.values()) {
        if (a.taskId === taskId && a.processId !== processId) result.overlap = true;
      }
      inFlight.set(key, { processId, taskId });
    } else if (type === "effect") {
      result.effects += 1;
      pending.set(key, (pending.get(key) ?? 0) + 1);
      perTask.set(taskId, (perTask.get(taskId) ?? 0) + 1);
    } else {
      inFlight.delete(key);
      pending.delete(key);
    }
  }
  for (const count of perTask.values()) result.duplicateEffects += count - 1;
  for (const count of pending.values()) result.unconfirmed += count;
  return result;
}

// Process lifetimes come from the deployment log, independently of worker output.
// Count elapsed time once even if three or more processes overlap.
function processCoverage(ranges, start, end) {
  const edges = [[end, 0, 0]];
  for (const { from, to, stop } of ranges) {
    edges.push([from, 1, 1], [stop ?? to, -1, 0], [to, 0, -1]);
  }
  edges.sort(([a], [b]) => a - b);
  let previous = start, active = 0, hosted = 0, uncoveredMs = 0, overlapMs = 0;
  for (const [time, delta, hostDelta] of edges) {
    if (active === 0) uncoveredMs += time - previous;
    if (hosted > 1) overlapMs += time - previous;
    previous = time;
    active += delta;
    hosted += hostDelta;
  }
  return { uncoveredMs, overlapMs };
}

// Diagnostics only. A complete log of heartbeats cannot prove successful sales.
export function heartbeatCoverage(events, { start, end, observedAt, build, processes }) {
  const first = timestamp(start, "start");
  const last = timestamp(end, "end");
  if (last - first !== 72 * 3600_000 || timestamp(observedAt, "observedAt") < last)
    throw new TypeError("expected a completed 72-hour observation window");
  if (typeof build !== "string" || !/^[0-9a-f]{64}$/.test(build) || !Array.isArray(processes) || !processes.length)
    throw new TypeError("missing build or process evidence");

  const ranges = new Map();
  for (const entry of processes) {
    const { processId } = entry;
    const from = timestamp(entry.from, "from");
    const to = timestamp(entry.to, "to");
    if (!isId(processId) || ranges.has(processId) || entry.build !== build || from < first || to > last || from >= to)
      throw new TypeError("inconsistent process window or build");
    ranges.set(processId, { from, to, stop: null, sample: null });
  }

  const gaps = [];
  let previous = first, maxGapMs = 0, samples = 0;
  function measure(time) {
    const gap = time - previous;
    if (gap >= 180_000) gaps.push({ from: new Date(previous).toISOString(), to: new Date(time).toISOString() });
    maxGapMs = Math.max(maxGapMs, gap);
    previous = time;
  }
  for (const { time, processId, type } of timeline(events)) {
    const range = ranges.get(processId);
    if (range && range.stop !== null) throw new TypeError("event after process stop");
    if (!range || time < range.from || time > range.to)
      throw new TypeError("event outside its process window");
    if (type === "stop") range.stop = time;
    if (type !== "heartbeat" || range.sample === time) continue;
    measure(time);
    range.sample = time;
    samples++;
  }
  measure(last);
  return {
    start, end, build, samples, maxGapMs, gaps,
    processes: ranges.size,
    silentProcesses: [...ranges.values()].filter((range) => range.sample === null).length,
    ...processCoverage(ranges.values(), first, last),
  };
}
