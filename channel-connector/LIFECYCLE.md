# Manifest, doctor and lifecycle

How an independent connector declares what it does, checks itself without writing and follows pause, resume, sync and recovery from Cmssy. Polish: [LIFECYCLE.pl.md](./LIFECYCLE.pl.md).

Everything here is additive. A connector that only holds an integration key keeps working unchanged: it needs no manifest, no fingerprint and no guarantee, and it gets no automatic stock transfer. The normative sources are [manifest v1](../manifest/README.md), [runtime v1](../runtime/README.md) and the [withdrawal evidence contract](./WITHDRAWAL.md). This page adds no rule to them.

## Requirements

- Node.js 22.12 or later. `npm test` also runs the managed rehearsal, which needs 22.13.
- The offline steps need nothing installed: no account, no key and no network once the repository is cloned.
- A real workspace needs an integration key and the pinned SDK build from the [README](./README.md#connect-a-workspace).

## Walkthrough from a clean clone

### 1. Offline

```sh
git clone https://github.com/cmssy-io/connectors.git
cd connectors/channel-connector
npm run demo
npm run doctor -- --offline
npm run lifecycle
npm run conformance
npm run withdrawal
```

| Command | Shows |
| --- | --- |
| `npm run demo` | One listing lifecycle against an in-memory Cmssy |
| `npm run doctor -- --offline` | The manifest against the schema and the engine. No key is used |
| `npm run lifecycle` | A runtime session: paused, resume, sync, pause, a lost answer, a restart and a recovery. Add `-- --managed` for the hosted mode |
| `npm run conformance` | The provider, recovery, withdrawal and lifecycle fixtures |
| `npm run withdrawal` | Every withdrawal fixture and its verdict |

All of it runs against simulations. A pass shows how the connector decides. It does not show what a marketplace did.

### 2. Your own workspace

Use your own empty test workspace. Set `CMSSY_API_URL` to the server’s HTTPS integration endpoint ending in `/graphql`. The connector rejects the delivery route `/public/<orgSlug>/<workspaceSlug>/graphql`. The marketplace simulator runs locally on disk and never contacts a seller account.

1. **Operator** sets up the channel, the connection, the key and the account as in the [guide](./GUIDE.md#setup-operator). Grant the scopes from [Permissions](#permissions) and nothing more.
2. `npm run doctor` reads and compares. It never writes.
3. `npm run sync` writes to Cmssy and to the simulator. Run it only on the test workspace.
4. **Operator** can optionally approve the manifest through the [installation API](../CONTRACT.md#installation-api). For runtime control, grant `connector:runtime` on both the connection and the key before binding the target below. For manifest approval alone, omit `runtimeStreams` and skip step 5. Use the current listing assignment revision, review [manifest.json](./manifest.json) and approve the fingerprint returned by the review.

```json
{
  "connectorId": "channel-reference",
  "version": "1.0.0",
  "hostingMode": "SELF_HOSTED",
  "environment": "SANDBOX",
  "accountId": "<SalesAccount id>",
  "listingsRevision": 1,
  "runtimeStreams": ["LISTINGS"]
}
```

5. Only with `LISTINGS` approved in `runtimeStreams` and `connector:runtime` on both the connection and the key, set `CMSSY_FINGERPRINT` to the approved fingerprint. Run `npm run doctor` again to read the runtime generation and check each declared operation without writing.

### Safe defaults

- A runtime session starts paused. A claim or a heartbeat runs nothing.
- No declared guarantee means no automatic transfer. A declared one is still a claim.
- The doctor sends queries only and claims no session.
- The managed rehearsal and the withdrawal verifier accept `SANDBOX` only.
- The lifecycle has no live switch in the CLI. A host wires it on purpose.

## Manifest

[manifest.json](./manifest.json) declares the five listing commands of the engine at their contract versions with the minimum grants and no signals. [schema.json](../manifest/schema.json) alone defines what is valid.

- Plain JSON, at most 64 KiB, read before any adapter code. No token, URL or configuration value.
- `readManifest(path)` and `validateManifest(value)` check it against the schema with nothing installed. A schema keyword they do not know is an error, never a pass.
- Offer import is not a manifest v1 operation. It stays a key scope (`listings:import`).
- For your own file: `CONNECTOR_MANIFEST=./my-manifest.json npm run doctor -- --offline`.

## Doctor

```text
UNVERIFIED   NONE     workspace                        offline: no key was used and nothing was contacted
PASS         VERIFIED manifest schema                  channel-reference 1.0.0, 5 operations
PASS         VERIFIED manifest vs engine               every declared operation is carried out at its contract version
UNVERIFIED   NONE     runtime                          offline: run `npm run lifecycle` for the simulated session
NO_GUARANTEE NONE     withdrawal guarantee             none declared: key-only keeps working, withdrawal stays UNKNOWN KEY_ONLY_CLIENT
automatic transfer: never on this report. Cmssy verifies withdrawal evidence itself.
```

| Status | Meaning |
| --- | --- |
| `PASS` | This run observed it |
| `WARN` | Observed, and it needs attention |
| `FAIL` | Refused, malformed or contradicted. The exit code is nonzero |
| `UNVERIFIED` | Cannot be checked without writing, or not configured |
| `CLAIM` | A guarantee class somebody declared. Not proven here |
| `NO_GUARANTEE` | Nothing declared, or the provider issues no receipt |

| Evidence | Meaning |
| --- | --- |
| `VERIFIED` | The doctor read or compared it in this run |
| `CLAIMED` | Taken from the manifest or from `CONNECTOR_GUARANTEE_CLAIM` |
| `NONE` | Neither |

| Variable | Use |
| --- | --- |
| `CONNECTOR_MANIFEST` | Path of another manifest. Default: `manifest.json` |
| `CMSSY_FINGERPRINT` | The approved fingerprint, 64 lower-case hex characters. Without it the runtime stays `UNVERIFIED` |
| `CONNECTOR_GUARANTEE_CLAIM` | `SOURCE_RECEIPT`, `READBACK` or `NONE`. What the provider is said to support |

- `manifest vs engine` fails when the manifest declares an operation, a contract version or a signal that the engine does not carry out.
- With a fingerprint the doctor sends `integration.runtimeGeneration` and `integration.connectorAllowed`, both queries. A preflight confers no write.
- A guarantee never reaches `PASS`. Only the server's verifier confirms a receipt, at runtime, per write. `automaticTransfer` is always `false`.
- An older client sees the checks it always had. Missing settings read `UNVERIFIED`, not `FAIL`.

## Lifecycle

```js
import { createLifecycle } from "./src/lifecycle.mjs";

const lifecycle = createLifecycle({ connector, execute, fingerprint }); // one per boot
await lifecycle.claim();
await lifecycle.turn(); // one pass: poll, run what is allowed, report
lifecycle.status(); // { claimed, stopped, desired, command, unknown, intake, unresolved }
```

`execute(query, variables)` is the authenticated transport of the integration key. For runtime control the worker uses `runtimeGeneration`, `claimRuntime`, `pollRuntime` and `reportRuntime` only. The reference connector carries one stream, `LISTINGS`, and a `turn()` runs at most one bounded `sync()`.

When implementing a custom `runOnce` check, use `check(stream, gate)` and call `await gate()` just before a claim or a new write. Stop on false or error and recheck the command deadline after the poll. Calling `worker.poll()` inside the check returns `BUSY`.

The operator's GraphQL calls for bind, review, approve, resume, pause and revocation, with the variables and the revision each one needs, are in the [installation transcript](./GUIDE.md#independent-installation-operator-and-worker). `PAUSE` and `RESUME` control the worker only. A paused worker still sends heartbeats. After a revoked key it stops and starts again only with a new boot.

| Situation | Reported |
| --- | --- |
| Paused, or no `RESUME` yet | A heartbeat. Nothing runs |
| A run, also one that changed nothing | `SUCCESS`, acknowledged |
| A clear refusal from Cmssy | A failed sample: `AUTH_FAILED`, `RATE_LIMITED`, `UNAVAILABLE`, `INVALID_DATA` or `FAILED` |
| No answer while no command is past its claim | `UNAVAILABLE` |
| No answer after a command was claimed, or a command left for the operator | `UNKNOWN`. Intake closes |
| A stream the connector does not carry | `FAILED`, never `SUCCESS` |
| A state or field this client does not know | The worker stops |
| `RECOVER` | Reads the operator’s decision, including interrupted writes and reports. Managed workers also check durable intents after restart. Acknowledgement requires zero pending effects. `UNKNOWN` stays |

A completed scan can report zero changes. A missing result or a timeout never counts as success. Retries and restarts leave `UNKNOWN` in place.

## Recovery examples

| What happened | What to do |
| --- | --- |
| A write got no answer and left no trace | Nothing is sent again. The operator checks the marketplace and settles the command with `reconcileCommand` as in the [guide](./GUIDE.md#pitfalls-and-recovery). The manager then requests `RECOVER` and the worker reads the decision back |
| The worker crashed or lost its lease | Start a new process. It claims with the current generation and inherits `unknown` |
| The runtime refuses the worker | It stops and does not claim again. Check the scope `connector:runtime` and whether a rebind changed the fingerprint, then start again with the approved one |
| Cmssy was unreachable during a read | The sample is `UNAVAILABLE`. The next turn reads again |
| A signal was lost or doubled | Nothing. The scan of `openCommands` finds the command |
| The journal is lost or restored from a backup | Stop all writers manually. In write mode, the local `openJournal` accepts a restored file and creates a new file if missing. Only the [progress store](../CONTRACT.md#handoff) blocks writes automatically after restore. Check uncertain effects against independent marketplace evidence and reconcile open commands before restarting a single writer |

## Managed and external

| | Managed (`MANAGED`) | External (`SELF_HOSTED`) |
| --- | --- | --- |
| Who runs the worker | The Cmssy Connectors host | You |
| Marketplace credentials | The host's [vault](../credentials/README.md) | Yours. Never in the manifest or in Cmssy |
| Progress | A shared store with a lease, see [MANAGED.md](./MANAGED.md) | The local journal, one process per account |
| Live writes | A synthetic sandbox rehearsal only | Your decision, on your own account |
| Usage samples | Measured by the host | Self-reported |

The same for both: the manifest, the approval and its fingerprint, the four worker operations, the paused start and the rule that only the operator settles `UNKNOWN`. The hosting mode is part of the binding, so a change of hosting is a new approval and a new session.

## Permissions

Start with the command scopes for this walkthrough. Add the rows for the features you enable. Signal delivery checks the destination connection. Reading a command after delivery still requires a key with `listings:commands`.

| Step | Connection and key | Connection only |
| --- | --- | --- |
| `doctor` and `sync` for all commands | `listings:schema`, `listings:commands`, `catalog:content`, `sales:import` | - |
| Offer import | `listings:import` | `listings:sync` |
| Runtime control | `connector:runtime` | - |
| Signal `listing.command` | - | `listings:commands` |
| Signal `listing.changed` | - | `events:read`, `listings:read` |

The grantor needs `integrations:manage` for `connector:runtime`.
Granting `events:read` requires `webhooks:view`. See the [guide](./GUIDE.md#scopes) for the other grantor permissions and selectable fields.

Only an operator can use `integration.bindConnector`, `reviewConnector`, `approveConnector`, `runtime`, `requestRuntime`, `listing.reconcileCommand` and `listing.createSignalEndpoint`.

## Signal verification

Signals are optional and the reference connector polls. If your adapter subscribes, verify every delivery before you act on it.

```js
import { verifySignal } from "./src/index.mjs";

const signal = verifySignal({ secrets, header: request.headers["x-cmssy-signature"], body: rawBody });
if (!signal) return reply(400);
```

- The header is `t=<ms>,v1=<hex>` with the time in milliseconds. Each `v1` is the HMAC-SHA256 of `<t>.<body>` over the raw body under one active secret. During a rotation there are two.
- Verify the raw body before parsing it. A body that was parsed and serialized again does not verify.
- A delivery older or newer than five minutes is refused. That window is this reference's default.
- The envelope is `{ id, event, createdAt, data }`. Store `id` and drop a repeat.
- A verified signal authorizes nothing. Read the command with the key and keep scanning `openCommands`.
- The secret is shown once when the operator creates the endpoint. Keep it out of the manifest, the journal and logs.
- A manifest with subscriptions fails `manifest vs engine` until your adapter verifies signals: pass `{ operations, signals: true }` as the engine to `manifestChecks`.

## Migration

1. **Key-only.** Change nothing. Without a manifest and a fingerprint every path works as before.
2. **Manifest.** Add the file, run the offline doctor, let the operator approve it. The approval grants no scope.
3. **Runtime.** Add `connector:runtime` and `runtimeStreams`, approve the new fingerprint. The session starts paused until the manager resumes it.
4. **Guarantee.** Declare a class only when the provider supports it. Until the server confirms a receipt the result is `UNKNOWN`.
5. **A change of hosting, version or account.** It is a new binding and a new fingerprint. The old one is refused. Stop the old writer first and follow the [handoff](../CONTRACT.md#handoff).

To return to key-only sync, stop the runtime worker and disable its automatic restart. Verify outstanding writes against the marketplace and settle open commands before starting a single key-only writer. Unsetting `CMSSY_FINGERPRINT` only skips runtime and preflight checks in `npm run doctor`. It leaves the worker and server approval unchanged. Key-only support has no end date.

## Proof

```sh
npm run conformance
npm run lifecycle:mutants
LIFECYCLE_ADAPTER=./my-lifecycle.mjs node --test conformance/lifecycle.test.mjs
CONFORMANCE_PROVIDER=./my-provider.mjs npm run conformance
```

The lifecycle fixtures run for both hosting modes. `lifecycle:mutants` drops one guard at a time in a copy and each must turn the fixtures red. See [Conformance](./conformance/README.md) for the provider scenarios.

## Limits

- The doctor cannot prove a guarantee and manifest v1 has no field for one. The host supplies the class.
- A confirmed pending receipt reports `UNAVAILABLE` with a backlog until the next permitted read. An uncertain effect reports `UNKNOWN` and needs reconciliation. A pause can park an unsent claim.
- `verifySignal` is checked against the frozen signature vector, not against a live delivery.
- Nothing here runs against a real marketplace.
