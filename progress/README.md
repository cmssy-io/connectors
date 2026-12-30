# Connector progress store

Durable progress for a connector, per `CONTRACT.md` v1: intents and receipts, mappings, an event cursor and a stock cycle, scoped to one partition and committed atomically. Storage only - nothing here calls a marketplace or Cmssy.

- `src/contract.mjs` - portable rules: validation, state transitions, snapshot format. No I/O.
- `src/mongo.mjs` - MongoDB adapter (driver 7, transactions, needs a replica set).
- `conformance/suite.mjs` - contract tests every adapter must pass.

- [SQLite and offline CLI](CLI.md) require Node 22.13+ and a private local directory. Import the adapter from `cmssy-connector-progress/sqlite`.
- [Legacy sources](LEGACY.md) include channel journals and Allegro Sandbox stores.
- [Recovery rehearsal](REHEARSAL.md) uses disposable local workers and a synthetic receiver.

Keep existing connector commands unchanged. This package has no live writer or ownership lease.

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

## Adding an adapter

Reuse `scopeOf`, `intentOf`, `commitOf`, `planBegin`, `planCommit`, `planBlock`, `planUnblock`, `sealSnapshot`, `openSnapshot`, then:

```js
import { progressStoreConformance } from "cmssy-connector-progress/conformance";

progressStoreConformance({ name: "sqlite", create: async () => /* new, empty, isolated store */ });
```

## Tests

```bash
npm test          # conformance + MongoDB storage tests
npm run mutants   # breaks 30 guards one by one in a temp copy; each must turn the suite red
```

Tests use only `mongodb://127.0.0.1:27318/?directConnection=true`, create databases named `progress_test_<random>` and drop them afterwards. The URL is pinned in `test/mongo.test.mjs` on purpose.


A mapping swap that collides with an occupied remote key fails with `MAPPING_CONFLICT` and rolls back. During offline reconciliation remove the old mapping before assigning it in a separate commit. Corrupt ownership or restore generations fail closed with `STORE_INVALID` or `SNAPSHOT_INVALID`. A digest checks integrity only. Require a trusted backup source and external reconciliation before resuming.
