# Connector runtime v1

A manager pauses, resumes, syncs and recovers an approved connector installation from Cmssy. This directory holds the worker side: the normative wire contract, a dependency-free reference client, an in-memory model of Cmssy for offline use, and conformance tests.

The runtime carries control only. It grants no marketplace access, executes nothing, and schedules nothing. `desired: "RUNNING"` is a necessary condition for work, never a sufficient one: live permission checks, the [progress store](../progress/README.md) and its write fences still decide every external effect. Do not wire this into live sales before CMS-2887 and CMS-2890.

## Opt in

The runtime is additive. `reportSync` and existing manifests keep working and gain no privileges. To enable runtime control, include these settings before approving the binding.

- the integration and the token both carry the `connector:runtime` scope,
- set `target.runtimeStreams` to a nonempty list of distinct stream names on `integration.bindConnector`, then review and approve the new fingerprint.
- Grant each enabled stream to the integration and worker key. The initial state is paused. The worker may claim and report before the manager requests `RESUME`.

Every call is checked against the workspace, the approval fingerprint, live scopes, the seller assignment and the integration revision. The fingerprint is 64 lower-case hex characters and identifies the integration, binding, environment, account and assignments. Any change to one of them yields a new fingerprint, and the old one is refused.

There is one control session per approved binding, shared across hosts. The worker never calls the operator operations (`integration.runtime`, `integration.requestRuntime`).

## Operator session

Use the administrative GraphQL endpoint with a workspace session, integration view and manage permissions. Commands require authority to grant all installation scopes. A worker key cannot use these operations.

```graphql
query RuntimeState($id: ID!) { integration { runtime(id: $id) } }
mutation Request($id: ID!, $revision: Int!, $input: JSON!) {
  integration { requestRuntime(id: $id, revision: $revision, input: $input) }
}
```

Use the integration ID and current integration revision. For example, send this input to resume order checks after binding the seller with `runtimeStreams: ["ORDERS"]` and explicitly approving the binding.

```json
{
  "fingerprint": "<approved fingerprint>",
  "expectedVersion": 0,
  "requestId": "c0d95c26-3cca-474a-ad71-0163e1bcd628",
  "action": "RESUME",
  "streams": ["ORDERS"]
}
```

Use the latest runtime `version` as `expectedVersion` and a new UUID per action. Omit `streams` except for `RESUME`. Retry the identical request after a lost reply. The last 32 accepted request IDs per approval are bound to actor and payload. Replays return the current view. An outdated version cannot create a new command. Only one command can be outstanding. `PAUSE` may interrupt a pending resume or sync. Interrupting an already delivered sync quarantines the session.

| Stream | Required authority |
| --- | --- |
| PRODUCTS | Approved READ_PRODUCTS and products:read |
| LISTINGS | Current listing role and the grants of an approved, enabled listing operation |
| ORDERS | Current sales role and sales:import |
| PAYMENTS, REFUNDS | Current sales role and sales:payments |
| INVENTORY | inventory:read or inventory:sync |

Stream consent covers control and reporting only. A change to the stream ceiling requires a new binding. No runtime grant by itself authorizes reads or writes to business records.

The operator receives the worker view plus `workerVersion` from the approved binding, `connected`, `heartbeat`, `observed`, `inFlight`, `status` and `streams`. A request without confirmation shows UNCONFIRMED or PENDING. A worker reporting unfinished work during pause shows DRAINING. Without a current session status is OFFLINE unless a request remains unconfirmed or the binding is UNKNOWN. A previous observation is historical after disconnect.

Each enabled stream reports server timestamps `lastCheckAt`, `lastSuccessAt`, `lastChangeAt`, the latest known `backlog`, a bounded failure code and freshness. MISSING means no check. SUCCESS refreshes even with zero changes and becomes STALE after five minutes. FAILED remains until a new success. Heartbeats alone never refresh stream checks.

## Worker operations

All four use the existing authenticated transport `execute(query, variables)`, which returns GraphQL `data`. Any `errors`, thrown error or unexpected shape is a failure. The mutations take one `JSON!` input and return the view as `JSON!`.

```graphql
query RuntimeGeneration($fingerprint: String!) { integration { runtimeGeneration(fingerprint: $fingerprint) } }
mutation Claim($input: JSON!) { integration { claimRuntime(input: $input) } }
mutation Poll($input: JSON!) { integration { pollRuntime(input: $input) } }
mutation Report($input: JSON!) { integration { reportRuntime(input: $input) } }
```

```jsonc
// claimRuntime
{ "fingerprint": "<64 hex>", "workerId": "<uuid>", "expectedGeneration": 0 }
// pollRuntime
{ "fingerprint": "<64 hex>", "workerId": "<uuid>", "generation": 1, "sequence": 1 }
// reportRuntime
{ "fingerprint": "<64 hex>", "workerId": "<uuid>", "generation": 1, "sequence": 2,
  "version": 3, "observed": "RUNNING", "inFlight": 0, "ack": true,
  "streams": [{ "stream": "ORDERS", "result": "SUCCESS", "changed": false, "backlog": 0 }] }
// example view before the report above (a successful ACK clears command)
{ "fingerprint": "<64 hex>", "version": 3, "desired": "RUNNING", "generation": 1,
  "enabled": ["ORDERS"], "command": { "action": "SYNC_NOW", "version": 3, "requestId": "<uuid>" },
  "unknown": false }
```

| Field | Values |
| -- | -- |
| `stream` | `PRODUCTS` `LISTINGS` `ORDERS` `PAYMENTS` `INVENTORY` `REFUNDS` |
| `desired` | `RUNNING` `PAUSED` |
| `observed` | `RUNNING` `DRAINING` `PAUSED` `UNKNOWN` |
| `action` | `PAUSE` `RESUME` `SYNC_NOW` `RECOVER` |
| `result` | `SUCCESS` `AUTH_FAILED` `RATE_LIMITED` `UNAVAILABLE` `INVALID_DATA` `FAILED` |

The view holds no operator or customer information. `command` is `null` when nothing is outstanding; otherwise `command.version` equals `version`. A new runtime is paused at version 0 with no command.

## Session rules

- **workerId** is a random UUID per boot. Never persist or share it.
- **Claim.** Read `runtimeGeneration`, then claim with that value as `expectedGeneration`. The server increments the generation and returns it. A replay of the same live claim is safe. A different holder is refused while the lease is live.
- **Lease.** The server lease is 90 s. Every poll and report renews it. There is no release; a session ends by expiry.
- **Sequence** starts at 1 and strictly increases across poll and report within a generation.
- **Stop.** On lost access, any error, a response that does not match, or network doubt, the worker stops: no new work, no further calls, no automatic reclaim. Only a new boot may claim again, with the then-current generation.
- If a lease is lost with work in flight or a delivered, unacknowledged `SYNC_NOW`, the server quarantines the runtime (`unknown: true`).

## Reports and acknowledgement

- `version` is the current command version from the last view.
- `streams` lists completed checks only; `[]` is a heartbeat. `changed: true` is valid only with `SUCCESS`. `backlog` is a non-negative count or `null`. A sample carries nothing else: no identifiers, payloads or error text from the provider.
- `PAUSE` stops intake at once. With effects outstanding report `DRAINING` and do not acknowledge; report `PAUSED` only when `desired` is `PAUSED` and `inFlight` is zero. Drain and stop without samples if stream access has been removed.
- `ack: true` requires `observed` equal to `desired` with `inFlight: 0`. The one exception: `RECOVER` requires `observed: "UNKNOWN"` and zero in flight.
- `SYNC_NOW` may be acknowledged only after an actual run for that command. Include one sample for each enabled stream in the same acknowledgement. A run that changed nothing counts.
- `RECOVER` asks for readback and reconciliation only. It dispatches nothing and does not clear `UNKNOWN`.

## UNKNOWN

`UNKNOWN` means the outcome of an external effect cannot be established. It blocks dispatch and survives lease loss, `PAUSE` and a rebind. Neither the worker nor an operator clears it blindly; resolution belongs to CMS-2887. A worker that reported `UNKNOWN` keeps reporting `UNKNOWN` for the rest of its session. A new worker must not treat a session it inherits as clean while the view says `unknown: true`.

## Reference client

`index.mjs` needs Node.js 22.12 or later and nothing else.

```js
import { createRuntimeWorker, runOnce } from "./index.mjs";

const worker = createRuntimeWorker({ execute, fingerprint }); // one per boot
await worker.claim();
const view = await worker.poll();
const { intake, stopped } = worker.state(); // streams open for new work, [] when paused, UNKNOWN or stopped
await worker.report({ observed: "RUNNING", inFlight: 0, ack: true, streams: [] });
```

- `claim()`, `poll()` and `report()` return the frozen view. Calls do not overlap (`BUSY`).
- `report()` enforces the rules above before sending. A refused report throws `INVALID_REPORT`, sends nothing and keeps the session. Samples must name a stream in `enabled`.
- `state()` returns `{ workerId, stopped, uncertain, view, intake }`. Start new work only for streams in `intake`, and read it again before each unit of work.
- The client treats its session as lost 60 s after the start of its last successful call (`leaseMs`, at most 90 000), so it stops before the server lease can pass to another host. Poll at least every 30 s.
- A stopped worker throws `STOPPED` on every call. Stop codes: `TRANSPORT_FAILED`, `RESPONSE_MISMATCH`, `LEASE_EXPIRED`. Errors carry a code only; transport errors and responses are never attached or logged.
- After a stop, treat effects still in flight as unresolved in the progress store. Do not retry them from memory.
- `runOnce(worker, check)` is one pass without a timer: poll, mark work in flight before each check, call `check(stream, gate)` for each stream in `intake`, poll again, report the samples, and acknowledge `PAUSE`, `RESUME` or a `SYNC_NOW` it ran. `check` resolves to `{ result, changed, backlog }` and throws only when the outcome of its own work is unknown; `runOnce` then reports `UNKNOWN`. It leaves `RECOVER` outstanding because it performs no readback. When to call it is the host's decision.
- In a long check, call `await gate()` after the last asynchronous read and immediately before claiming work or dispatching a write. This polls the current session inside the running pass. A false result stops intake. A thrown error means the session was lost. Recheck any shorter local or command deadline after that await. Never call `worker.poll()` from a check. It rejects with `BUSY`. The cached intake alone cannot detect a new pause.

```js
const check = async (stream, gate) => {
  const items = await readMarketplace(stream);   // reads only
  if (!items.length) return { result: "SUCCESS", changed: false, backlog: 0 };
  if (!(await gate())) return { result: "SUCCESS", changed: false, backlog: items.length };
  const claim = await claimOne(items[0]);         // claim only after a gate
  if (!(await gate())) {                          // a pause arrived after the claim: settle it, do not write
    await releaseOrReport(claim);                 // your claim contract decides: release, or leave it for the next turn
    return { result: "SUCCESS", changed: false, backlog: items.length };
  }
  await writeOne(claim);                          // write only after its own gate
  return { result: "SUCCESS", changed: true, backlog: items.length - 1 };
};
```

- `gate()` polls the session and resolves to `true` only while `desired` is `RUNNING`, the stream is enabled and nothing is `UNKNOWN`. Inside `runOnce`, `worker.state().intake` is not refreshed by it, so rely on the result of `gate()`, not on `intake`. Call `gate()` before **every** claim and again before **every** write: a claim is asynchronous, so a pause can arrive between the two. Handle an empty read first, with `backlog: 0` and no gate. Work already claimed when a gate answers false is never written: settle it by your claim contract (release it, or leave it recorded as unresolved), and throw only when you cannot tell what happened.
- A pause seen by `gate()` is a clean interruption: return a result for what finished and start nothing new. A throw from `check` means the outcome of its own work is unknown and the pass reports `UNKNOWN`. Do not throw for a pause.
- A `PAUSE` that arrives during a read is seen at the next gate or poll. It can take one more turn to be acknowledged.

Hosted (`MANAGED`) and external (`SELF_HOSTED`) workers use the same client and protocol. The hosting mode is part of the approved binding, so each has its own fingerprint and session.

## Run offline

```sh
cd runtime
npm test      # hosted and external conformance, wire failures
npm run mutants  # isolated mutation checks
npm run demo  # a session against the in-memory model
```

Nothing here opens a socket or reads a credential. `fake-cmssy.mjs` models the contract for tests and the demo; it is not the Cmssy implementation, and its error codes are not part of the contract.

To try a worker without a workspace, build the model and drive it as the manager:

```js
import { randomUUID } from "node:crypto";
import { createFakeCmssy } from "./fake-cmssy.mjs";
import { createRuntimeWorker, runOnce } from "./index.mjs";

const cmssy = createFakeCmssy({ now: Date.now });   // `now` is required
const worker = createRuntimeWorker({ execute: cmssy.execute, fingerprint: cmssy.fingerprint });
const ask = (action, streams) => cmssy.operator.request({
  fingerprint: cmssy.fingerprint, expectedVersion: cmssy.operator.runtime().version,
  requestId: randomUUID(), action, ...(streams && { streams }),
});
await worker.claim();
ask("RESUME", ["ORDERS"]);
await runOnce(worker, async () => ({ result: "SUCCESS", changed: false, backlog: 0 }));
cmssy.revoke();                                    // the next call stops the worker
```

`operator.request(input)` takes the `requestRuntime` input, `operator.runtime()` returns the operator view and `revoke()` removes access, so the next call stops with `TRANSPORT_FAILED`. The model has no HTTP transport, no key checks and no revisions. It is not evidence of server behavior.

Use `runtimeConformance` from `conformance.mjs` with the same test adapter shape as `runtime.test.mjs`.

### Optional usage samples

Set `meterUsage: true` on `createRuntimeWorker` only after the control plane accepts
`reportRuntime.input.usage`. Older versions reject unknown fields. Default is off.
Each invocation of a stream check by `runOnce` is one logical operation. The
worker sends a random UUID, attempt 1, stream and elapsed worker milliseconds
on its normal or uncertain report. Heartbeats carry no cost. A crash, transport
loss or an intervening change of desired state can prevent delivery. This is
observational telemetry and does not change subscription limits or charges.

An adapter reporting individual attempts directly to the control plane can send
up to 64 samples in a report. Use a fresh opaque UUID per operation, reuse it
for retries, increment `attempt` only for actual work, and resend the same pair on
redelivery. Keep one stream per UUID. Use only enabled streams. Include only
measured counters (`workerMs`, `cpuMs`, `dbReads`, `dbWrites`, `bytes`,
`manualSeconds`). Never include external IDs, credentials or customer information.
Use one level of measurement for the same work. Attempts are deduplicated for
seven days. Counters stay with the organization and billing cycle at acceptance
and expire 400 days after the last update. A transfer or new cycle does not
recount a known operation. Self-hosted measurements are self-reported.
