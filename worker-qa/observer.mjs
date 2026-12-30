// External observer for synthetic worker telemetry. Pure: no I/O, no clock, no network.
const TYPES = new Set(["attempt", "effect", "ack", "stop", "heartbeat"]);
const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const isId = (value) => typeof value === "string" && value.length > 0;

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
  const time = typeof at === "string" && ISO_UTC.test(at) ? Date.parse(at) : NaN;
  if (Number.isNaN(time) || new Date(time).toISOString() !== at) fail("at is not an ISO UTC timestamp");
  return { processId, taskId, type, time, key: JSON.stringify([processId, taskId, attemptId]) };
}

export function observe(events) {
  if (!Array.isArray(events)) throw new TypeError("events must be an array");
  const ordered = events.map(parse).sort((a, b) => a.time - b.time); // stable: ties keep input order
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
