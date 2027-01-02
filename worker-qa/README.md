# Offline background worker

This is a non-production lifecycle probe. It runs the shared channel engine with an in-memory Cmssy, marketplace and journal. Each process intentionally receives the same synthetic publish task once, then polls the fake queue once per minute. A restart loses the journal. Nothing in this image can be switched to a real seller by supplying credentials.

## Reproduce

From the repository root with Node 26 and Docker, run:

```sh
node --test worker-qa/*.test.mjs
(cd channel-connector && npm test)
sh worker-qa/smoke.sh
```

The smoke build uses Linux amd64, a pinned Node image, 512 MB RAM, half a CPU, a read-only filesystem and no Docker network. Node's permission model blocks network and child processes in the hosted entry point. The launch script drops inherited environment variables before starting Node. Keep deployment access restricted to the operator. This policy assumes reviewed code and a trusted builder. An operator who can replace the Dockerfile can also replace its startup checks.

## Operator checklist

Cmssy Connectors maintainers own promotion, cost, health checks and rollback. Use one [Render Background Worker](https://render.com/docs/background-workers) in Frankfurt. Select 0.5 CPU and 512 MB, currently [USD 7/month](https://render.com/pricing) compute for continuous operation, excluding taxes and optional services. Leave concurrency at one. No disk, managed database, credentials, inbound endpoint, shared environment group or deployment hook. Keep the existing API, panel and seller processes separate.

1. Use the public connectors repository, a reviewed revision, Docker runtime, repository root context and `worker-qa/Dockerfile`. Disable auto-deploy and previews. Never override the command. Do not deploy from contributor branches.
2. Run the tests on a clean checkout. Record the commit and the smoke output's QA build hash. This hash covers the Dockerfile (including base digest), entry point and every copied JS module. It is an input fingerprint, not an OCI image ID.
3. Set `QA_CURRENT` to the approved fingerprint and `QA_PREVIOUS` only to a previously approved rollback target. Use manual deploy of a specific reviewed commit. Record the platform deploy ID, hash, process ID and UTC times. Verify attempt, effect, ack, then heartbeat. Stop if a build differs or telemetry is incomplete.
4. Restart and confirm a fresh process, zero initial journal entries and clean stop. During a deploy compare the old stop and new attempt. Capture process overlap separately from concurrent attempts of the same task. To roll back, manually deploy the still-approved previous commit with the current environment. Verify its hash and heartbeat, then redeploy the approved release. Avoid [native rollback](https://render.com/docs/rollbacks#service-specific-config) because it restores historical environment variables and could reauthorize a revoked build. Keep automatic deployment disabled.
5. Suspend on repeated exits, missing heartbeats for three minutes, unknown revisions or unexpected network access. Revoke a compromised rollback target before further deploys.

## Reading evidence

Collect complete worker JSON lines from both processes outside the containers. Keep Render deployment metadata and the plain QA build line separately. Pass the parsed array to `observe(events)` from `observer.mjs`. Compare timestamps only with synchronized clocks and preserve input order for ties. Missing events or a deployment without observed overlap are inconclusive. The forced IPC test holds the first simulated effect before acknowledgement while a second process picks up the same task. A separate SIGKILL test measures an unacknowledged effect after replacement.

Duplicate effects from isolated fake stores demonstrate the risk of replay. They do not measure duplicates at a real marketplace. Live writes stay blocked until shared durable state, single-writer fencing and reconciliation of uncertain outcomes are verified.

### Checking a 72-hour observation window

Use the external observer on one isolated installation at a time. Select a fixed
72-hour UTC interval **before** the run. Export complete JSON events for that
interval, including stops, in original order for timestamp ties. Obtain the
build fingerprint, process lifetimes and export time independently from the host.
Include silent processes. Clip lifetimes to the interval, excluding processes
and their events if the clipped lifetime has zero duration. Use ISO UTC with
milliseconds throughout. A process ID identifies one launch.

From the repository root, with the two private input files outside the checkout:

```sh
node --input-type=module - /path/to/window.json /path/to/events.jsonl <<'JS'
import { readFileSync } from "node:fs";
import { heartbeatCoverage } from "./worker-qa/observer.mjs";
const [metadata, log] = process.argv.slice(2);
const window = JSON.parse(readFileSync(metadata, "utf8"));
const lines = readFileSync(log, "utf8").trim();
const events = lines ? lines.split(/\r?\n/).map(line => JSON.parse(line)) : [];
console.log(JSON.stringify(heartbeatCoverage(events, window)));
JS
```

The metadata object contains `start`, `end`, `observedAt` (export time), `build`
(the approved 64-character lowercase hex fingerprint) and `processes`. Each
process supplies `processId`, its observed `build`, and the clipped `from` and
`to` times. Keep all raw logs, inputs and parsing errors private.

Inspect every gap of at least three minutes, including silence at either edge.
Check `silentProcesses`, `uncoveredMs` and `overlapMs` separately. A short
restart can interrupt operation without crossing the heartbeat threshold.
A clean stop ends availability. Host overlap continues until process exit.
For a separate `observe` analysis of in-flight tasks after a forced exit, add
a stop at the host-confirmed exit if stdout has none. Keep the original export
and flag the inferred stop in the review. Missing exit evidence is inconclusive.
Investigate any interruption, overlap or missing evidence before proceeding.
The observer trusts the supplied metadata. It cannot verify the wall clock,
the Mac shutdown, who ran the worker or whether any orders were imported.
Reconcile marketplace events, receipts, reports and all 12 stock mappings
independently. The offline worker only exercises synthetic operations.
