import { randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";
import { createFakeCmssy } from "./fake-cmssy.mjs";
import { createRuntimeWorker, runOnce } from "./index.mjs";

// An offline walk through the contract against the in-memory model.
// No network, no marketplace, no credentials, no timer.
export async function demo(log = console.log) {
  const clock = { ms: 0 };
  const cmssy = createFakeCmssy({ hostingMode: "SELF_HOSTED", now: () => clock.ms });
  const boot = () => createRuntimeWorker({ execute: cmssy.execute, fingerprint: cmssy.fingerprint, now: () => clock.ms });
  const manager = (action, streams) => cmssy.operator.request({
    fingerprint: cmssy.fingerprint, expectedVersion: cmssy.operator.runtime().version,
    requestId: randomUUID(), action, ...(streams && { streams }),
  });
  const show = (step, worker) => {
    const { view, intake, stopped, uncertain } = worker.state();
    log(step.padEnd(34) + JSON.stringify({
      generation: view.generation, version: view.version, desired: view.desired,
      command: view.command?.action ?? null, unknown: view.unknown || uncertain, intake, stopped,
    }));
  };
  // A stand-in for a marketplace read: it finds nothing new.
  const check = async () => ({ result: "SUCCESS", changed: false, backlog: 0 });

  const worker = boot();
  await worker.claim();
  show("claimed, paused by default", worker);

  manager("RESUME", ["ORDERS", "PAYMENTS"]);
  await runOnce(worker, check);
  show("manager RESUME, acknowledged", worker);

  manager("SYNC_NOW");
  await runOnce(worker, check);
  show("SYNC_NOW ran with 0 changes", worker);

  manager("PAUSE");
  await worker.poll();
  await worker.report({ observed: "DRAINING", inFlight: 1, ack: false, streams: [] });
  show("PAUSE, one effect still draining", worker);
  await worker.report({ observed: "PAUSED", inFlight: 0, ack: true, streams: [] });
  show("drained, PAUSE acknowledged", worker);

  manager("RESUME", ["ORDERS"]);
  await runOnce(worker, check);
  await worker.report({ observed: "UNKNOWN", inFlight: 1, ack: false, streams: [] });
  show("an effect with unknown outcome", worker);

  clock.ms += 90_000;
  show("lease lost, worker stopped", worker);

  const next = boot();
  await next.claim();
  show("new boot, still quarantined", next);
  log("operator status".padEnd(34) + cmssy.operator.runtime().status);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) await demo();
