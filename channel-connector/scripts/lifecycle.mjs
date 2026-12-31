import { lifecycleWorld } from "../conformance/lifecycle.mjs";
import { createLifecycle } from "../src/lifecycle.mjs";

// Offline walk through the lifecycle of the reference connector: runtime v1
// control over the real engine, against in-memory models. No network, no key,
// no file, no timer. The manager's requests are simulated: a worker never sends them.
const hostingMode = process.argv.includes("--managed") ? "MANAGED" : "SELF_HOSTED";
const world = lifecycleWorld({ createLifecycle, hostingMode });
const show = (step, life) => {
  const { desired, command, unknown, intake, unresolved, stopped } = life.status();
  console.log(step.padEnd(44) + JSON.stringify({ desired, command, unknown, intake, unresolved, stopped, manager: world.operator().status }));
};

console.log(`hosting ${hostingMode}, streams LISTINGS, everything simulated`);
const first = await world.prepare();
const life = world.boot();
await life.claim();
await life.turn();
show("claimed: paused, nothing runs", life);

world.request("RESUME", ["LISTINGS"]);
await life.turn();
show(`RESUME: PUBLISH ${world.command(first)}`, life);

world.request("SYNC_NOW");
await life.turn();
show("SYNC_NOW: a run with 0 changes", life);

const held = world.queue("MUG-2");
world.request("PAUSE");
await life.turn();
show(`PAUSE: next command stays ${world.command(held)}`, life);

world.request("RESUME", ["LISTINGS"]);
world.failOnce("marketplace.apply:before");
await life.turn();
show(`write with no answer: ${world.command(held)}`, life);

await life.turn();
show("retry: still UNKNOWN, nothing sent", life);

world.time.ms += 90_000;
const next = world.boot();
await next.claim();
await next.turn();
show("new boot: quarantine inherited", next);

world.request("RECOVER");
await next.turn();
show("RECOVER: operator has not decided", next);

const remote = world.cmssy.operator.command(held);
world.cmssy.listings.command = async () => ({ ...remote, status: "REJECTED" });
await next.turn();
show("RECOVER: decision read back, acknowledged", next);
console.log(`marketplace write attempts: ${world.writes}. UNKNOWN is cleared in Cmssy by the operator, never by the worker.`);
