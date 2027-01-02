# Connector progress store

Durable progress for a connector, per `CONTRACT.md` v1: intents and receipts, mappings, an event cursor and a stock cycle, scoped to one partition and committed atomically. Stores perform no external calls. An opt-in [recovery helper](#interrupted-effects) invokes host callbacks.

- `src/contract.mjs` - portable rules: validation, state transitions, snapshot format. No I/O.
- `src/mongo.mjs` - MongoDB adapter (driver 7, transactions, needs a replica set).
- `conformance/suite.mjs` - contract tests every adapter must pass.

- [SQLite and offline CLI](CLI.md) require Node 22.13+ and a private local directory. Import the adapter from `cmssy-connector-progress/sqlite`.
- [Legacy sources](LEGACY.md) include channel journals and Allegro Sandbox stores.
- [Recovery rehearsal](REHEARSAL.md) uses disposable local workers and a synthetic receiver.
- [Cutover rehearsal and runbook](CUTOVER.md) covers an offline Mac to cloud move and rollback.

- [Leases](#leases-guarded-mode) are optional: without them every call below behaves as before.

Existing commands are unchanged. This package has no live writer.

### Offline queue trace

Run `node scripts/shadow.mjs` from this directory with the local MongoDB replica at
`127.0.0.1:27318`. It creates a fresh random test database, drops it on exit
and prints a synthetic JSON trace for replay against a read-only budget preview.
The real worker and queue run against a fake control plane and seller. The clock
is simulated. No live calls, credentials, billing changes or admission control.

Replay `timeline` in order. Each entry names an index into either `events` or
`decisions`. A send is an attempt, including a failed transport attempt.
The two stock attempts share an operation id. Stock zero leaves the offer
visible. Even a late acknowledgement of the separate withdrawal cannot settle
the uncertain operation until the synthetic seller confirms invisibility.
These checks do not replace a provider receipt or a Sandbox trial.

## Interface

All methods are async except `scope`. Errors are `ProgressError` with a stable `code`; messages name fields, never values.

```js
import { openMongoProgressStore } from "cmssy-connector-progress";

const store = await openMongoProgressStore({ client, dbName });
const part = store.scope({ workspaceId, integrationId, environment, accountId, stream });

const { restoreId } = await part.read();      // { restoreId, revision, mode, blockReason, evidence, pending, cursor, cycle }
await part.begin({ restoreId, operationId, fingerprint, kind });   // { created, revision, receipt }
await part.commit({ restoreId, expectedRevision, outcomes, mappings, cursor, cycle });   // new state
await part.receipt(operationId);   // receipt or null
await part.pending();              // unresolved receipts
await part.mapping(localId);       // remoteId or null
await part.block({ restoreId, expectedRevision, reason });
await part.unblock({ restoreId, expectedRevision, evidence });

const snapshot = await store.snapshot();
await otherStore.restore(snapshot);   // { partitions, mode: "BLOCKED" }
```

The caller resolves the scope from an authorised installation and rechecks grants before dispatch or retry. The store does neither.

## Invariants

1. **Partition** - state is keyed by all five scope fields. `environment` is `SANDBOX` or `PRODUCTION`. Nothing is inferred; a missing field is `INVALID`.
2. **Intent first** - `begin` stores a `PENDING` receipt before any effect. Same `operationId` with the same `fingerprint` and `kind` returns the stored receipt and creates nothing. Different input is `FINGERPRINT_CONFLICT`. Receipts are never deleted.
3. **Revision** - every write increments the partition revision. `commit`, `block` and `unblock` require `expectedRevision`; a stale one is `REVISION_CONFLICT`. `begin` also increments the revision for a new operation, so a commit racing a new intent loses.
4. **Atomic commit** - outcomes, mappings, cursor and cycle land together or not at all.
5. **No advance over unresolved work** - cursor or cycle changes need zero pending intents after the commit's own outcomes (`UNRESOLVED`).
6. **Outcomes** - only a `PENDING` receipt can be resolved, once, to `SUCCEEDED` or `FAILED` (`NOT_PENDING`).
7. **Mappings** - one `localId` to one `remoteId` and back (`MAPPING_CONFLICT`). `remoteId: null` removes.
8. **Stock cycle** - `{ digest, offset, total }`, `offset <= total`. Under one digest the total is fixed and the offset never decreases (`CYCLE_REGRESSION`). `null` ends the cycle.
9. **Blocked mode** - `begin` and cursor or cycle changes are refused (`BLOCKED`), including a retry of a known intent. Outcomes and mappings stay writable so in-flight work can be reconciled. `unblock` needs zero pending and an evidence digest. Reasons: `RESTORED`, `TRANSFER`, `OPERATOR`.
10. **Restore** - only into an empty store (`NOT_EMPTY`). Every partition comes back `BLOCKED/RESTORED`, and so does any partition first touched in a restored store.
11. **Restore generation** - each restore mints a `restoreId` (32 hex), returned by `read()` and kept on every head. In a restored store every write (`begin`, `commit`, `block`, `unblock`) must pass the current `restoreId`; a missing or older one is `RESTORE_CONFLICT`. In a fresh store it is `null` and may be omitted. An approval issued before a restore cannot be replayed after it.
12. **Scope binding** - a stored head whose scope no longer matches its partition key is refused (`STORE_INVALID` on use, `SNAPSHOT_INVALID` on export), as are rows without a head and a backup that would not pass its own restore validation.

`violations(partition)` checks the structural part of these on a snapshot partition.

## Leases (guarded mode)

One writer per external resource, whichever installation or stream it works through. Both adapters, same API.

```js
const store = await openMongoProgressStore({ client, dbName, requireLease: true });   // same option on openSqliteProgressStore
store.requireLease;   // true

const resource = { marketplace, environment, sellerId, kind, resourceId };
const fence = await store.claim({ resource, owner, ttlMs });   // { resource, owner, generation, epoch, expiresAt }
try {
  const renewed = await store.renew(fence, ttlMs);
  const inherited = await store.unresolved(renewed);            // [{ scope, operationId, generation }]
  const part = store.scope(existingScope, renewed);              // same API as store.scope(existingScope)
  // Reconcile inherited effects before beginning fresh work.
} finally {
  await store.release(fence);
}
```

- `resource` - four opaque ids plus `environment` (`SANDBOX` or `PRODUCTION`). It holds no workspace, integration or stream, so every installation of one seller contends for one lease. `owner` is an id unique per worker process. `ttlMs` is an integer 1..3600000 (`MAX_LEASE_TTL_MS`).
- `fence` is plain data. Pass it back unchanged; `expiresAt` (ms, store clock) is information only.

Rules:

1. **One holder** - `claim` succeeds only on a lease that was never taken, was released or has expired (`LEASE_HELD` otherwise, also for the same `owner`).
2. **Generation** - each claim returns `generation + 1`. The lease record survives release and expiry, so the number never repeats within an `epoch`. `renew` keeps the generation.
3. **Fenced writes** - every write of a guarded partition checks, in its own transaction, that the fence is the current epoch, generation and owner (`LEASE_LOST`) and not expired (`LEASE_EXPIRED`). An expired lease refuses writes even when nobody took it over; `renew` refuses too, claim again. In MongoDB the check writes the lease document, so a takeover and a guarded write conflict and one retries. In SQLite both run under the file write lock.
4. **Store clock** - expiry is judged by `$$NOW` on the MongoDB server or by SQLite on the host of the file. A worker never supplies a time.
5. **Inherited intents** - an intent begun under a lease is recorded against the resource until it gets an outcome. Release and expiry do not remove it. A later generation is refused `begin` (new or retry) and any cursor or cycle change, in every partition, until it is settled (`INTENT_CONFLICT`). `unresolved(fence)` lists them; commit an outcome through `store.scope(thatScope, fence)`. Outcomes and mappings stay writable. Intents of the holder's own generation do not block it.
6. **One resource per intent** - a fence of another resource can neither retry nor settle a recorded intent (`INTENT_CONFLICT`); a batch holding one such outcome is refused whole. A guarded outcome must name an intent recorded against the holder's resource, or a restored one.
7. **requireLease** - `store.scope(scope)` without a fence refuses `begin`, `commit`, `block`, `unblock`, and `restore` is refused (`LEASE_REQUIRED`). Reads and `snapshot` need no lease. The open itself is refused (`INTENT_CONFLICT`) while any `PENDING` receipt has no resource recorded, i.e. was begun unfenced: settle it offline first. The option belongs to the open call, not to the data.
8. **Restore** - leases are not in the snapshot. A restore deletes every lease, so the next claim starts at generation 1 under a new `epoch` and no earlier fence matches. Each restored `PENDING` receipt lost its resource and therefore blocks every resource of its environment until settled; `unresolved` lists it with `generation: null`.
9. **No external I/O in a transaction** - `begin` commits the intent, the caller dispatches, `commit` stores the outcome. A lease lost in between surfaces at `commit`.

### Upgrade, rollback and restore

1. Stop all workers and revoke their store access. Run restore offline with exclusive access. An overlapping first claim can survive a restore because the restore snapshot cannot see later inserts.
2. Open with `requireLease: true`. A pre-lease or unfenced `PENDING` receipt without a ledger entry rejects the open with `INTENT_CONFLICT`. Inspect the pending receipts offline using the original unguarded API. Reconcile against external evidence and commit each verified outcome before retrying. Never replay an unknown effect.
3. Allow only managed writers to resume. Before rolling back, stop managed writers and reconcile outstanding work offline. An older binary cannot enforce these leases. Repeat the check on returning to managed mode.

Limits:

- The lease fences store writes only. A paused worker can still send a request it began before it lost the lease; the next holder is made to reconcile that intent, not protected from the request.
- The caller maps partitions to resources. The store binds a pending intent to its resource. Other writes such as mappings still rely on the caller selecting the correct resource.
- A process that opens the store without `requireLease` can write unfenced, as the offline CLI does. An unfenced intent is not recorded against a resource: it blocks nobody across partitions, a fenced commit cannot settle it, and it is caught only by the next managed open. Unfenced outcomes do settle recorded intents.
- A resource is the whole conflict domain: one inherited intent blocks all dispatch on it. After a restore one unreconciled receipt blocks its whole environment.
- Guarded writes on one resource serialise, across partitions.
- SQLite: one file on one host. No network filesystem, no second host, and a wall clock stepped backwards can revive an expired lease that nobody took (a taken one stays fenced by generation). MongoDB: the clock is the primary's; a failover to a server with a different clock shifts expiry by the skew.
- SQLite lease tables are added on the first writable open and the file version stays 1. Read-only handles on older files can inspect progress. Until the first writable open, `unresolved` and opening with both `readOnly: true` and `requireLease: true` fail with `LEASE_UNAVAILABLE`. On a read-only handle with `requireLease: true`, an unfenced write fails first with `LEASE_REQUIRED`. Writes reaching the read-only transaction fail with `READ_ONLY`.
- Generations end at 2147483647 (`LEASE_LIMIT`).

## Interrupted effects

```js
import { runEffect } from "cmssy-connector-progress/recovery";

const effect = { scope, resource, operationId, kind, fingerprint, cursor };
const options = { store, owner, ttlMs, effect, approvalFingerprint, authorize, readback };
const receipt = await runEffect({ ...options, dispatch });
// On RECOVER use await runEffect(options) without dispatch.
```

- Use a guarded store. Choose one resource for all conflicting writes, a stable operation ID per partition and a SHA-256 fingerprint of the exact immutable request. Retain the original input upstream. The stored fingerprint also binds scope, resource, kind, operation ID and optional cursor. Supply the same inputs on recovery. Serialize cursor deliveries in source order. Use a separate stream for independent writes without a cursor. When a checkpoint is requested, unresolved work in that stream prevents a new dispatch. The optional expectedRevision on begin rejects a stale read in the same transaction that creates the intent.
- The host supplies `authorize(phase, request)`. Resolve current permissions and return `{ allowed: true, approvalFingerprint, scope, resource }` from trusted identity. Check inspection before cache access, dispatch before intent and again before sending, readback before reconciliation and settlement before commit (INSPECT, DISPATCH, READBACK, SETTLE). Enforce runtime intake and grants independently. Only pass dispatch when permitted. Do not retry transport writes internally.
- Both callbacks receive `{ scope, resource, operationId, kind, fingerprint }`. Require an independently verified terminal receiver receipt containing exactly those fields plus `receiptId` and `status` (SUCCEEDED or irrevocably REJECTED). Never manufacture proof by echoing the request, inspecting current stock or treating absence as rejection. Bound callback timeouts in the host. Size the lease for worst-case renewal and read latency. The helper measures from the start of renewal, so a slow response can stop dispatch even when the store still considers the lease valid. Inspect the pending intent before resuming. A terminal receipt saves its reference in `result.remoteId` and source in `result.code`. Success advances the cursor atomically when active. Rejection saves FAILED without moving the cursor.
- After renewal the host checks current authority, then rereads the partition for a concurrent block before external I/O. The receiver must still enforce its own authority at the point of effect. If this **new** attempt fails those preflight checks before invoking the adapter, only its current lease holder may record a local `FAILED` receipt with code `NOT_DISPATCHED`. This cannot advance the cursor. A redelivery returns the same receipt. Revalidate the original work before starting a new operation ID.
- If the lease has expired, cleanup fails or the worker crashes without saving that proof, the intent remains pending. Reconcile under a new lease. A missing remote record alone cannot prove that the worker stopped before dispatch. Never infer absence of an effect from a timeout, revoked permission, or a stale lease.
- During a block, a verified success settles the intent but cannot move the cursor. A receipt with `result.code` equal to `READBACK_DEFERRED` or `OPERATOR_DEFERRED` records that fact even on replay. After audited unblocking, take a fresh lease, verify the predecessor and the source order, then commit the missing checkpoint with the current restore ID and expected revision. Skip it if progress has already passed it. Never replay a remote write to repair a cursor.
- A lost reply, early miss or ambiguous proof returns `{ status: "UNKNOWN" }`. The PENDING intent blocks that resource across claims. Subsequent attempts only read back. On lease, permission or store error stop and inspect durable state. Escalate unresolved operations to an operator with the original identity and independent evidence. Keep runtime UNKNOWN until audited resolution (below). This helper cannot clear runtime quarantine, prove a restored intent's resource or fence the receiver after a process pause.

### Operator resolution

For a `PENDING` intent that readback cannot settle. It runs the same guarded path as a readback-only `runEffect`: it takes no `dispatch`, creates no intent and cannot settle anything a recovering worker could not.

```js
import { resolutionDigest, resolveEffect } from "cmssy-connector-progress/recovery";

const receipt = await resolveEffect({
  store, owner, ttlMs, effect, approvalFingerprint, authorize, // as for runEffect
  actor, evidenceDigest, authorizeOperator, evidence,
});
```

- **Two authorities, both current.** `authorize` is the integration's own and is asked first, with the phases of a recovery (INSPECT, READBACK, SETTLE). `authorizeOperator(phase, request)` is asked at the same three points and must return exactly `{ allowed: true, operation: "effect.resolve", actor, evidenceDigest, scope, resource, operationId, kind, fingerprint }` from the operator's authenticated identity. A worker grant, another actor, other evidence, a different request or any extra field is `UNAUTHORIZED`. An operator grant never replaces a missing integration grant, a lease held by a worker (`LEASE_HELD`) or `requireLease`.
- **Evidence.** `evidence(request)` reads the entry from the trusted external audit: the request fields plus `status` (SUCCEEDED or irrevocably REJECTED), the receiver's `receiptId`, `actor` and `evidenceDigest`. `evidenceDigest` is the sha256 of the evidence document held there. An all-zero digest, the request fingerprint, the stored intent digest or the approval fingerprint is `INVALID` before anything is claimed. A missing entry, a non-terminal status, no receiver receipt, another actor or digest, or any extra field returns `{ status: "UNKNOWN" }` and the intent stays `PENDING`. Absence never means rejected.
- **Audit.** The receipt stores `result.code` `OPERATOR` (`OPERATOR_DEFERRED` when a block held the cursor back) and `result.remoteId` = sha256 of `JSON.stringify(["resolution-v1", request, cursor ?? null, status, receiptId, actor, evidenceDigest])`, in the same commit as the outcome. `request` is `{ scope, resource, operationId, kind, fingerprint }` with scope keys in the order `workspaceId, integrationId, environment, accountId, stream` and resource keys `marketplace, environment, sellerId, kind, resourceId`. `status` is the entry's, SUCCEEDED or REJECTED. An auditor recomputes it from the external entry with `resolutionDigest({ effect, status, receiptId, actor, evidenceDigest })` and compares.
- **Replay.** The first resolution wins. An authorized repeat acquires and releases a new lease, advancing its generation. A busy lease can return `LEASE_HELD`. Replay returns the stored receipt without rereading evidence or changing partition progress. Compare `result.remoteId` with your own digest to learn whether yours is the one recorded. Success advances the cursor as readback does; rejection stores FAILED and leaves it.

Limits:

- The helper checks that the entry matches; it cannot check that the evidence is independent or that the external audit is trustworthy. The host must write the audit entry before calling, from a source other than the request itself.
- The actor and the evidence digest are not stored as fields, only inside `result.remoteId`. Without the external audit entry the receipt names nobody. The digest is unkeyed: it links the receipt to the entry and proves nothing about who wrote the store.
- A restored intent that lost its resource is still refused (`INTENT_CONFLICT`); settle it offline as in "Upgrade, rollback and restore".
- It does not clear runtime quarantine, unblock a partition or commit a deferred checkpoint.

Run `npm run test:local` for offline SQLite crash, takeover and resolution tests, and `npm run mutants:local` to break each resolution guard in a temp copy and see the suite turn red.

## Persisted data

Whitelisted keys only; an unknown key is refused, not dropped. Values:

| Field | Allowed |
|---|---|
| ids (`workspaceId`, `operationId`, `localId`, `remoteId`...) | `[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}` |
| `fingerprint`, cycle `digest`, `evidence` | sha256 hex |
| `kind` | `[a-z][a-z0-9_.]{0,63}` |
| result | `{ remoteId?, code? }`, code `[A-Z][A-Z0-9_]{0,63}` |
| `cursor` | `[A-Za-z0-9_.:=+/-]{1,256}` |
| counters | integers 0..2147483647 |

There is no free-text field, so payloads and remote error text have nowhere to go. MongoDB enforces the same whitelist with `$jsonSchema` validators (`additionalProperties: false`), so a write that bypasses this package is refused too.

Limit: an opaque id or cursor is checked for shape, not meaning. A caller that puts a token into `cursor` defeats this. Store the marketplace's cursor, never a credential.

## Snapshot

`{ format: "cmssy-progress-snapshot", version: 1, digest, partitions }` - read in one snapshot transaction, canonical order, sha256 digest over the content. `restore` refuses an unknown version, a digest mismatch, unknown fields and broken invariants (`SNAPSHOT_INVALID`). Snapshot and restore each run in a single transaction, so they are bound by MongoDB's transaction size and time limits.

### Move one hosted account to a self-hosted store

`snapshot()` always covers the entire database. Both adapters reject arguments. Keep full backups and store handles private to the operator. For one account, a trusted Mongo host can use the following procedure.

1. Authenticate the operator. Resolve the installation within its organization and workspace, and the canonical marketplace and seller from verified host records. Provision one destination and persist its identity in the host's records. Upgrade all Mongo writers together before the first transfer. Earlier versions do not check the new admission records. Stop admission across all installations, drain workers and revoke their access. Reopen with `requireLease: true`. Never mix in unfenced writers.
2. Block each active stream under a lease with reason `TRANSFER`, recording the resulting revisions. On retry, accept only this transfer's recorded blocks. Stop for any other block. Resolve pending work offline and require independent evidence before a separate operator unblock and fresh transfer. Release all leases. Keep the source offline, including receipt settlement and new streams.
3. Build the approved roster from the host's records after blocking. Include the current generation (`null` on a fresh store) and each stream's revision. The required `destination` is a stable 64-character lowercase hex digest of the host's unique destination identity. Authenticate that destination separately. The digest is an identifier, never a password or a login credential. Supply a host-owned policy callback that checks current entitlement to export this exact account and roster to this destination. Never accept a policy from the caller.

```js
const snapshot = await hosted.exportAccount({
  workspaceId, integrationId, environment, accountId, marketplace, sellerId, restoreId, destination,
  streams: [
    { stream: "listings", expectedRevision: listingsRevision },
    { stream: "stock", expectedRevision: stockRevision },
  ],
}, authorizeTransfer);
```

4. The callback receives `(phase, request)` before reading data (`INSPECT`) and before releasing the result (`RELEASE`). Both decisions must return or resolve to literal `true`. Both reads reject live seller leases, unresolved shared effects outside the roster (including restored effects without a known resource), and pending resources of another seller within the roster. The final transaction rechecks the heads and reserves the canonical seller and the installation account together. An unsuccessful check rolls both reservations back. If the response is lost, retry the same authorized request. Any different binding or a changed snapshot is refused (`TRANSFER_CONFLICT`).
5. Send the v1 snapshot over a private authenticated channel. It contains mapping IDs, checkpoints and receipts. Its digest detects corruption and does not authenticate the sender. The export loads one account in memory and is subject to Mongo transaction limits. The source retains the data for recovery. A successful export permanently stops new leases and renewals for the seller in this Mongo store and stops mutations of the installation account, including new streams. Independent sellers in other accounts continue to work.
6. On the destination, call `await freshSqliteStore.restore(snapshot)` with exclusive access to a new empty store. Verify each cursor, cycle, mapping and receipt. Resolve pending effects from independent evidence before unblocking. Leases and login credentials do not transfer. Reauthorize locally. Confirm that all previous writers and refresh owners remain disabled before starting the sole approved destination.
7. The snapshot is reusable. The store does not authorize activation. If activation or delivery is uncertain, stop and reconcile with the recorded destination. Never activate a second copy or restart the source on timeout. See the [cutover runbook](CUTOVER.md).

The Mongo adapter stores one `progress_transfers` record per seller and per installation account, keyed independently. Claims, renewals and new streams write these records. Existing streams keep their own write locks. The final transaction marks every source stream as transferred and clears expired ownership, forcing a conflict with any outstanding lease writes. The two records contain a changing nonce and, after export, a reciprocal reference and a fingerprint of both keys, generation, destination and snapshot digest. The collection has no TTL and must stay with the source database. Portable backups omit these records. Never restore an older backup to resume a transferred source or delete a reservation to roll back. The host must keep its own durable activation ledger across databases, verify the restored generation, account and seller, and keep credential refresh disabled on all other hosts. The adapter cannot stop a request already sent to a marketplace or police independent copies.

## Adding an adapter

Reuse `scopeOf`, `intentOf`, `commitOf`, `planBegin`, `planCommit`, `planBlock`, `planUnblock`, `sealSnapshot`, `openSnapshot`, then:

```js
import { progressStoreConformance } from "cmssy-connector-progress/conformance";

progressStoreConformance({ name: "sqlite", create: async () => /* new, empty, isolated store */ });
```

## Tests

Run files serially to isolate the SQLite contention and lease timing tests from other suites. The contention test still starts six simultaneous writers and checks every acknowledged write.

```bash
npm test          # conformance + MongoDB storage tests
npm run mutants   # breaks guards one by one in a temp copy to verify the suite detects each change
```

`conformance/lease.mjs` (`cmssy-connector-progress/conformance/lease`) is the lease contract for an adapter: `leaseConformance({ name, create, reopen })`.

Tests use only `mongodb://127.0.0.1:27318/?directConnection=true`, create databases named `progress_test_<random>` and drop them afterwards. The URL is pinned in `test/mongo.test.mjs` on purpose.


A mapping swap that collides with an occupied remote key fails with `MAPPING_CONFLICT` and rolls back. During offline reconciliation remove the old mapping before assigning it in a separate commit. Corrupt ownership or restore generations fail closed with `STORE_INVALID` or `SNAPSHOT_INVALID`. A digest checks integrity only. Require a trusted backup source and external reconciliation before resuming.

## Opt-in scheduling for a managed worker

Use `openSchedule({ db })` from `cmssy-connector-progress/schedule` on a private Mongo database for one trusted pool of booted runtime sessions. Use a single registration per approved seller binding. The key is the approved fingerprint, which includes the workspace, account, environment and assignment. Never source the key from a webhook body. Keep the active worker map private to the host. A registration confers no authority.

1. Claim the [runtime session](../runtime/README.md) and await `schedule.register(fingerprint)` at startup. Repeated registration preserves the timer and any cooldown. A new approval requires a new worker. After revoking and draining the superseded worker, call `schedule.retire(oldFingerprint)`. This permanently excludes the old binding, including late registrations. The scheduler has no default path to live providers.
2. Keep polling each runtime through `schedule.manual(worker)` (even while rate limited) at least every 30 s to renew control and collect a new SYNC_NOW request. The control poll can acknowledge a pause even during provider cooldown. Serialize operations per worker. The scheduler does not own timers. The host can run multiple non-overlapping worker loops on independent bindings.
3. For an incoming webhook, call `schedule.webhook(fingerprint, raw, verify)`. The host supplies a trusted verifier that checks signature, recipient, time and live assignment. Return a verified `{ fingerprint, id }` or null. A false result means no new wake. Acknowledge only after the durable update. The 128 recent IDs suppress duplicate wakes, never replace the immutable event journal. Events must remain replayable at the source.
4. Call `schedule.step({ workerFor, check })` for one turn, yielding between turns and sleeping on a null result. Resolve the claimed session with `workerFor(fingerprint)`. The callback `check({fingerprint, stream, full, limit})` must observe the 50-item ceiling per enabled stream, use durable checkpoints and enforce seller access and write leases independently. Bound the total turn below 90 s. Return the runtime sample plus optional integer retryAfterMs. Never convert uncertain writes into a retryable failure.
5. A newly enabled stream starts with a full cycle. A null backlog cannot complete a full scan. Continue the same full checkpoint while pages remain. On a lost cursor report INVALID_DATA with cursorExpired true to start a new full cycle. At zero backlog the next incremental check is due in 15 s, with an hourly full pass. RATE_LIMITED stops the rest of the turn. New wakes cannot shorten a cooldown. `schedule.status(fingerprint)` returns operational timing, without the claim token or deduplication history.

This is a worker library. It does not expose a public route, install a timer or change Render, Cmssy or marketplace settings.

### Priority work for managed sessions

Use `openPriorityQueue({ client, dbName, verifyResolution })` from
`cmssy-connector-progress/priority` instead of opening a second scheduler.
The Mongo client must support transactions. Use a single private runtime pool
and the registration, retirement, webhook and control loop described above.

After authenticating a source event and persisting its immutable payload in
the host journal, await `queue.enqueue(fingerprint, item)` before acknowledging
receipt. Reuse an opaque id on redelivery. Never send buyer data or secrets.

- Orders, payments and refunds use `{ stream, id }`. Each id remains distinct.
- Inventory and listings add `{ listing, revision, zero }`. Use increasing
  positive revisions per binding, listing and stream. Only inventory withdrawals
  may set zero. A newer increase cannot supersede a pending withdrawal.
- A false return means a duplicate or stale snapshot. A conflict requires review.

Call `queue.step({ workerFor, check, deliver })`. The usual check reads a bounded
page. Every eighth busy turn and manual sync reserve a read pass. A delivery
receives `{ fingerprint, item }` and returns `{ result, changed, retryAfterMs? }`.
Look up the exact source revision and use the existing progress journal,
authorization, current stock allocation and write leases at dispatch. Never
treat the queue claim alone as permission to write or increase inventory.

Only return UNAVAILABLE or RATE_LIMITED for a known safe retry. They stop the
turn. After three failures the controller waits at least a minute before one
probe. Throw for an ambiguous outcome. Use `queue.inspect(fingerprint, stream,
id)` to check a reference. REVIEW and orphaned RUNNING records are never sent
again automatically. After runtime recovery, call `queue.resolve(fingerprint,
stream, id)` on a drained binding. The trusted verifyResolution callback must
check a terminal receipt for this binding and operation plus clearance to
release dependent work. Return APPLIED or REJECTED only with proof. The
latter closes this reference without replay. Retain the journal and queue
identities together throughout the replay horizon.
