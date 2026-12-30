import { test } from "node:test";
import assert from "node:assert/strict";
import { fork, spawnSync } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { observe } from "./observer.mjs";

const worker = fileURLToPath(new URL("./worker.mjs", import.meta.url));
const flags = ["--permission", "--allow-fs-read=" + fileURLToPath(new URL("../", import.meta.url))];

function start(t, events) {
  const child = fork(worker, { execArgv: flags, env: {}, silent: true });
  const exit = once(child, "exit");
  t.after(() => {
    if (child.exitCode === null && !child.signalCode) child.kill("SIGKILL");
  });
  child.stderr.pipe(process.stderr);
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  async function next(type) {
    const { value, done } = await lines.next();
    assert.equal(done, false, "unexpected early exit before " + type);
    const event = JSON.parse(value);
    assert.equal(event.type, type);
    events.push(event);
    return event;
  }
  return { child, next, exit };
}

test("refuses a network grant or live configuration before the first task", () => {
  for (const [extra, env] of [
    [["--allow-net"], {}],
    [[], { ALLEGRO_BASE_URL: "https://example.invalid" }],
    [[], { MONGODB_URI: "private-value" }],
  ]) {
    const result = spawnSync(process.execPath, [...flags, ...extra, worker], {
      env,
      encoding: "utf8",
      timeout: 3000,
    });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /QA worker requires isolated offline permissions/);
    assert.doesNotMatch(result.stderr, /private-value/);
    assert.equal(result.stdout, "");
  }
});

test("forced overlap on the same task drains both attempts on SIGTERM", { timeout: 15000 }, async (t) => {
  const events = [];
  const a = start(t, events);
  await a.next("attempt");
  await a.next("effect");
  const b = start(t, events);
  await b.next("attempt");
  await b.next("effect");
  for (const run of [a, b]) {
    run.child.kill("SIGTERM");
    await run.next("ack");
    await run.next("stop");
    assert.deepEqual(await run.exit, [0, null]);
  }
  assert.deepEqual(observe(events), {
    overlap: true,
    duplicateEffects: 1,
    attempts: 2,
    effects: 2,
    unconfirmed: 0,
  });
});

test(
  "crash before acknowledgement loses the volatile journal on replacement",
  { timeout: 15000 },
  async (t) => {
    const events = [];
    const first = start(t, events);
    const a = await first.next("attempt");
    await first.next("effect");
    first.child.kill("SIGKILL");
    assert.deepEqual(await first.exit, [null, "SIGKILL"]);
    events.push({ processId: a.processId, type: "stop", at: new Date().toISOString() });
    const replacement = start(t, events);
    const b = await replacement.next("attempt");
    assert.notEqual(a.processId, b.processId);
    assert.equal(b.initialEntries, 0);
    await replacement.next("effect");
    replacement.child.send("release");
    assert.ok((await replacement.next("ack")).entries > 0);
    replacement.child.kill("SIGTERM");
    await replacement.next("stop");
    assert.deepEqual(await replacement.exit, [0, null]);
    assert.deepEqual(observe(events), {
      overlap: false,
      duplicateEffects: 1,
      attempts: 2,
      effects: 2,
      unconfirmed: 1,
    });
  },
);
