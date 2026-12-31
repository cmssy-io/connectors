# Allegro Sandbox cutover rehearsal and runbook

Scope: an **offline rehearsal** of moving the Sandbox connector from a Mac to a cloud writer and back. It uses synthetic data only. It never calls `launchctl`, a marketplace, Render, a vault or the network, and it changes no production code. Real SQLite stores, leases, the `cli.mjs` backup and restore are used on temporary files. The Mac, LaunchAgent, receiver, marketplace view and credential references are stand-ins in `scripts/cutover.mjs`.

```sh
node --experimental-sqlite --test --test-concurrency=1 test/sqlite-cutover.test.mjs
node --experimental-sqlite --test --test-concurrency=1 scripts/cutover-mutants.mjs   # breaks each guard once, runs only its own test
CUTOVER_MUTANTS=drift,reboot node --experimental-sqlite --test --test-concurrency=1 scripts/cutover-mutants.mjs   # subset by test key or label fragment; an unknown word fails instead of running nothing
```

## What the rehearsal proves

| Step | Guard | Refusal code |
|---|---|---|
| Disable agent | the marker is a file read back after the write; rebuilding the `Machine` keeps it, the restored path and an unresolved refresh | `AGENT_NOT_DISABLED` |
| Close admission | every worker stops admitting sends **before** the drain, so a late send gets a clean refusal, not a closed-store error | `ADMISSION_CLOSED` |
| Drain | in-flight sends finish before the owner stops | - |
| Refresh owner | an unresolved refresh is refused whether the refresh worker is running, stopped or its lease expired; it is never replayed | `REFRESH_UNRESOLVED` |
| Stopped | the cutover must claim the writer **and** refresh leases on the old store, so an unknown process holding one is detected | `WRITER_ALIVE` |
| References | both expected references (and nothing else) must be listed and resolve; `hasRef` may be async and only a literal `true` counts (a rejected, thrown or truthy non-boolean answer fails); checked before anything is sealed | `CREDENTIAL_REF_MISSING` |
| Destination | the handoff pins the destination and checks both workers against that path before transfer, after asynchronous reads and during startup. Failure cleanup targets the pinned file | `DESTINATION_MISMATCH` |
| Duplicate | a second cutover of a claimed source is refused before it disables, closes admission or stops anything, so a healthy cloud writer keeps sending | `TRANSFER_CLAIMED` |
| Identity | every source partition has the exact expected workspace, integration, environment and account; checked before sealing | `SCOPE_MISMATCH` |
| Ownership ledger | `<store>.owner.json` is created exclusively next to the source. It names the one transfer (id, destination) that owns the move | `TRANSFER_CLAIMED` |
| Seal | every old partition is blocked `TRANSFER`. A block the transfer did not place (operator, restore, unknown) is refused, never transferred as active. Only the ledger's own seal (same revisions) is accepted on a retry | `PREBLOCKED` |
| Source gate | with a ledger present, `Worker.start` and every `send` refuse, **whatever the LaunchAgent marker says**: a lost marker cannot start a writer or a second refresh owner, and a send to a stream with no partition yet cannot create one | `SOURCE_DEACTIVATED` |
| Backup | `cli.mjs export`, then `import` into a new file; every cloud partition is `BLOCKED/RESTORED` | `BACKUP_FAILED` |
| Fidelity | content digest (cursors, cycles, mappings, receipts) equal before and after | `DIGEST_MISMATCH` |
| Pending / unknown | settled only from a terminal receiver receipt matching the **complete scope, operation id**, fingerprint and kind; failed readback, another operation, another stream or account, mismatch or non-terminal stays pending | `UNRESOLVED_INTENT` |
| Cursor | each partition cursor equals the receiver's confirmed checkpoint | `CURSOR_DIRTY` |
| Read-only check | seller, workspace and exactly 12 well-formed, unique offers map 12/12 to the stored mappings of the `offers` stream; stored mappings without a listed offer, or mappings in another stream, fail; the check has a read function only | `SELLER_MISMATCH` |
| Pin | the unblock uses the revisions of the verified snapshot. A partition that moved (even inside the read callback) is refused before and, if it moves later, during the loop | `SNAPSHOT_DRIFT`, `REVISION_CONFLICT` |
| Enable | partitions unblocked with an evidence digest. A final read verifies the content digest, partition count, restore ids, evidence and exactly one revision advance per partition. Any failure blocks the already unblocked ones again and marks the transfer `AMBIGUOUS` | `SNAPSHOT_DRIFT` |
| Boot | the Mac closes dispatch before starting either owner. Both must hold leases and pass the final checks before admission opens | - |
| Refresh flag | both sides check their durable refresh flags before moving, after reference and seller reads, and before enabling dispatch. A pending outcome blocks the handoff even after worker replacement | `FLAG_REQUIRED`, `REFRESH_UNRESOLVED` |
| Activation | cloud admission stays closed until writer **and** refresh owner both started. A partial start stops both, keeps admission closed, blocks the destination (`OPERATOR`) and records `ACTIVATION_FAILED` | - |
| Dispatch | a replay of an already known operation id returns the stored receipt and is **not** sent again (the receiver counts invocations) | - |
| Stale fence | a writer that lost its fence re-claims and retries the same operation id once; a contested lease surfaces `LEASE_HELD`; other refusals do not re-claim | - |
| Rollback | before stopping the live writer, verify the enabled source ledger names the cloud file. Restore from the stopped, sealed store to a new file. Recheck both refresh flags before re-enabling the Mac | same codes |

### Ledger states

`TRANSFERRING` -> `UNBLOCKING` -> `ENABLED`. After a clean refusal before `UNBLOCKING`, the ledger becomes `ABORTED` **only if** the destination file is absent or every restored partition still matches the source seal by scope and revision. A later block cannot prove that the writer never ran. Even a partial reconciliation changing a revision needs manual review; then (and only then) a retry may use a new destination file and a new transfer id (the old one is kept in `history`). `ENABLED`, `AMBIGUOUS` (failure during unblock, a destination that turned active, a half seal, a crash) and `ACTIVATION_FAILED` are never cleared by code: a second cutover of the same source fails with `TRANSFER_CLAIMED`. Clearing is an operator decision that needs evidence about which side is live.

After a refusal past the seal step both sides stay blocked. `REFRESH_UNRESOLVED`, `WRITER_ALIVE`, `CREDENTIAL_REF_MISSING`, `SCOPE_MISMATCH`, `PREBLOCKED` and `TRANSFER_CLAIMED` happen before anything is sealed (or before the ledger is replaced): the old store keeps its state. Fix the cause, then rerun; after `ABORTED` use a new target file and `attempt` number (backups never overwrite).

The cutover log (`CutoverLog`) holds step names, refusal codes, counts and short digests. A code is logged only if it is on the allowlist (`safeCode`: our codes and the store's); anything else a callback threw is logged as `ERROR`. A test checks it for workspace, seller, offer, SKU, cursor, reference, operation and path canaries, on success and on a refusal.

## Operator runbook (live, outside this repository)

Nothing below is automated or exercised here.

1. Rehearse first with synthetic state (this suite). Announce a freeze on the old Sandbox account.
2. **Back up** the QA configuration and the journal with an *external, encrypted* mechanism (for example an encrypted volume or `age`/`gpg` over the `cli.mjs` export file). The rehearsal writes plaintext synthetic JSON in a `0700` temp directory. Do not copy that part. Keep backups out of the repository and logs.
3. **Disable the LaunchAgent persistently** with the operator's own `launchctl` procedure, then confirm it is still disabled after a real reboot. Prefer removing the plist from the load path over unloading it.
4. Stop new intake, wait for in-flight work, stop the writer and the refresh owner. Verify no process holds either (process list and lease claim). Never proceed while a refresh outcome is unknown.
5. Run the transfer against the real stopped store: seal, `cli.mjs export`, `import` into a new file on the cloud host, digest check.
6. Move credentials by **reference** through the vault's own secure path. Never place a token in the progress store, a backup or a log.
7. Settle pending intents only from receiver evidence for the same scope and operation. Never replay an unknown refresh; reauthorize instead.
8. Run the read-only seller, workspace and 12-offer check against the live Sandbox before unblocking. Unblock one partition, verify the next report and cursor, then the rest.
9. Rollback: stop the cloud writer, wait for its lease, repeat the transfer in reverse, restore references, re-enable the LaunchAgent last, reboot once and confirm exactly one writer.
10. Keep the redacted cutover log; delete working copies of backups per policy.

## Mutation sweep

`scripts/cutover-mutants.mjs` breaks one guard at a time in a throwaway copy and runs **only the test aimed at it** (`--test-name-pattern`). `scripts/cutover-verdict.mjs` decides, and a test covers the decision itself. KILLED needs all of: the same test count as the unmutated focused run; at least one failure; every failure an assertion (`ERR_ASSERTION`); every failing test the aimed one. A load error, a crash, an unexpected rejection, a shrunken run or a stray test is `CRASHED` or `WRONG_TEST` and fails the sweep. Success steps in the suite go through `ok()` so that an unexpected refusal shows up as an assertion. `STALE` (a pattern that no longer matches exactly once) also fails. A mutant is only as good as its test: it proves the aimed test notices the removal, not that the guard is complete.

## Limits and self-critique

- **The gates are cooperative.** `SOURCE_DEACTIVATED`, `ADMISSION_CLOSED` and the ledger are enforced by this rehearsal's `Worker`/`Machine`. A process that opens the SQLite file directly ignores them (the late-write test does exactly that, and the digest check, not the gate, catches it). The store itself still accepts a write to a *new* partition of the old file and mapping writes to blocked ones. A real guarantee needs the same check inside the runtime/store (not changed here) and the operator's process check.
- **Seal is store-local.** Old and new store are different files, so leases do not fence across them. Safety rests on the ledger, the disabled agent, the `TRANSFER` block and the operator's process check.
- **Gate check and write are not atomic.** `send` checks the ledger before it records an intent; a deactivation landing in that gap is not stopped (a recorded pending intent is reconciled, not dispatched twice).
- **The ledger is a plain sidecar file** (exclusive hard-link create, rename replace). It is not fsynced beyond `flush`, not encrypted and not replicated; copying the database file elsewhere does not carry it. A crash can leave `TRANSFERRING`, which is treated as ambiguous: that is deliberate, not a bug.
- **Unresolved refresh is a file flag** in the synthetic machine directory. A real refresh outcome must be recorded in whatever the real refresh owner persists; this only proves the cutover reads it regardless of process state.
- **Leases are not renewed** in the rehearsal (60 s). A real worker must renew; a send whose commit lands after loss of the lease and re-claim hits `INTENT_CONFLICT` (inherited intent), not a clean retry. The stale-fence test covers loss before `begin` only. A refusal inside the transfer may leave the destination's 60 s leases until they expire.
- **Late unblock window.** Seal releases its leases before export; a lease holder could unblock the old store in between and the digest ignores mode. Operator must keep the old agent disabled and re-check the old store is `BLOCKED/TRANSFER` afterwards.
- **Unblock is per partition, not atomic.** The pin refuses drift and a mid-loop failure re-blocks the earlier partitions, but that compensation is best effort (it is swallowed on failure) and the transfer is `AMBIGUOUS` either way. The CLI maps every failure to `BACKUP_FAILED`. The cursor check is keyed by stream only (one account per file, enforced by `SCOPE_MISMATCH`).
- **Offer check scope.** It validates shape, uniqueness and equality with the stored `offers` mappings. It does not prove the offers belong to the seller beyond the stand-in's `sellerId`, nor Allegro paging or rate behaviour.
- **Stand-ins can be wrong.** `Machine.reboot`, the receiver and the marketplace view model behaviour; they do not prove real launchd semantics (KeepAlive, other plists, login items), Allegro read behaviour or paging.
- **Cursor check is a simple equality** against a synthetic receiver checkpoint. Real report checkpoints may need richer rules.
- **Clock.** Leases use the store host clock; the rehearsal runs on one host and cannot test skew between Mac and cloud.
- **Backup confidentiality and cloud transport are external requirements.** No encryption was written here.
- **Pending intents** are settled from receiver readback on the target, before any new dispatch; the rehearsal does not use `runEffect` authorization, so live approval checks remain unproven.
- **Activation-failure cleanup is best effort.** If blocking the destination fails the failure is logged (`destinationBlocked: false`), the ledger still says `ACTIVATION_FAILED`, and the operator must verify both stores. A destination blocked `OPERATOR` is refused as `PREBLOCKED` by a later rollback until the operator decides.
- A failed rehearsal run leaves nothing outside its temp directory, but a forced kill can leave one.

## Left for the operator

Real LaunchAgent disable and reboot proof; encrypted backup and secure transfer; vault reference migration; live read-only Sandbox check; cloud host, scheduler and monitoring setup; approval and authorization wiring; a store-level (not cooperative) source deactivation; owner sign-off of the redacted cutover log and independent review.
