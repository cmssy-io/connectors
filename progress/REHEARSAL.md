# Local recovery rehearsal

Run `node progress/scripts/rehearsal.mjs` from the repository root. It needs Node 22.13+, installed `progress/` dependencies, Docker Desktop with the local amd64 image `cmssy-worker-qa:local` and a disposable Mongo replica set on loopback port 27318. Both the host and containers must reach that same writable primary. The containers use `host.docker.internal` and a direct connection.

The script uses two fresh read-only containers with Node as the entry point. It mounts only `progress/src`, the rehearsal script and `progress/node_modules` read-only. It never pulls an image or contacts a marketplace. Only the local replica receives synthetic data. The harness creates two random databases named `qa_progress_<uuid>` and `qa_progress_<uuid>_restored` and drops both on exit, including assertion failures. A forced stop of the host can interrupt cleanup.

1. Worker A saves a cursor and an intent, takes a logical backup, records a synthetic effect and dies by SIGKILL before confirming it. The simulated receiver logs every dispatch in a separate collection outside the backup.
2. Worker B retries on the original store, verifies the pending receipt and restores the backup into the empty target. Dispatch stays blocked. Even with evidence, the store refuses to unblock unresolved work.
3. Worker B checks the receiver by full partition, operation, kind and fingerprint. It commits the confirmed outcome and mapping, unblocks with the evidence digest, advances the cursor and retries the same operation.
4. After both workers exit, the host reopens the store. It checks the receipt and mapping against the receiver, exactly one effect, cursor `event-42` and a still-blocked second account with independent progress despite identical operation and listing IDs.

Success prints one JSON line with distinct container IDs, effect count, cursor and peer mode. This exercises the Mongo progress store with a synthetic caller. Live authorization, writer leases, provider evidence and managed deployment remain outside this check.

## Offline failure exercise

Use a fresh clone, Node 22.13+ and a private temporary directory. No installation, account, network or environment file is required for these checks.

```sh
(cd runtime && npm test)
(cd credentials && npm run test:local)
(cd progress && npm run test:local)
```

The SQLite resilience suite uses the real runtime client, credential vault and progress journal. It generates grants and keys locally. The control plane and receiver are synthetic. Four bindings deliberately reuse integration, operation and resource IDs across two workspaces and two account IDs. The suite checks all twelve misrouted report and receipt pairs. It also checks for plaintext canaries in the local files, progress snapshot and reports. The separate SQLite recovery tests stop a child process with SIGKILL or SIGTERM after receiver acceptance and before local acknowledgement.

## Recovery procedure

1. **On-call operator**. At the first unknown outcome, stop intake for the affected binding. Record the time, opaque operation ID, approval fingerprint and last confirmed cursor in restricted incident storage. Keep tokens, provider errors, payloads and personal data out of alerts. If any worker might still send requests, isolate it and revoke its write access. Keep the affected inventory reserved.
2. **Check authority**. Confirm workspace, integration, approved seller account, environment, stream and current permission. An unresolved refresh requires inspecting the vault. If its result cannot be recovered, reauthorize the seller. Never replay a refresh token with an unknown outcome.
3. **Reconcile**. Stop the former worker and its heartbeats. Wait for the runtime lease (90 seconds from the last accepted heartbeat) and any outstanding effect leases to expire. Only then claim with a fresh worker and request `RECOVER`. Lease expiry alone does not establish a write outcome. Inspect the pending intent under a new lease. Call [runEffect](README.md#interrupted-effects) with readback only. Match the entire request identity, fingerprint and terminal receiver receipt. A missing, delayed or mismatched answer stays unknown. If automated readback is unavailable, escalate to the integration owner for an audited [operator resolution](README.md#operator-resolution) with independent evidence. Keep the binding paused while evidence is missing.
4. **After a backup restore**. Stop all writers first. Restore a logical snapshot into an empty store offline. Confirm a fresh epoch, the restore ID and blocked partitions. Reapply revocations and erasures since the backup from an independent record before granting any access. Check receiver history from the backup boundary through the last possible write, including operations absent from the snapshot. An unattributed pending receipt requires offline reconciliation. A missing intent cannot be resolved by online readback. Keep that partition blocked until a verified journal and receiver history agree.
5. **Before resumption**. The incident owner checks one terminal outcome per effect, cursor, mappings, allocations, absence of outstanding writes and current approvals. Record the evidence digest and the decision. A recovery acknowledgement leaves `UNKNOWN` latched. Use the authorized control-plane resolution and resume process only after clearance. Start with one binding, verify the next report and cursor, then extend. Pause again on a mismatch.

A lease protects local commits. A provider can still accept an already dispatched request after local expiry. The offline exercise checks a delayed pre-dispatch takeover and refusal of a late local commit. It cannot certify provider idempotency, external fencing, production authorization or managed hosting. Verify the provider's idempotency window, authoritative receipt lookup and handling of delayed requests independently before enabling writes.
