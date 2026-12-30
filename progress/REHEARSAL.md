# Local recovery rehearsal

Run `node progress/scripts/rehearsal.mjs` from the repository root. It needs Node 22.13+, installed `progress/` dependencies, Docker Desktop with the local amd64 image `cmssy-worker-qa:local` and a disposable Mongo replica set on loopback port 27318. Both the host and containers must reach that same writable primary. The containers use `host.docker.internal` and a direct connection.

The script uses two fresh read-only containers with Node as the entry point. It mounts only `progress/src`, the rehearsal script and `progress/node_modules` read-only. It never pulls an image or contacts a marketplace. Only the local replica receives synthetic data. The harness creates two random databases named `qa_progress_<uuid>` and `qa_progress_<uuid>_restored` and drops both on exit, including assertion failures. A forced stop of the host can interrupt cleanup.

1. Worker A saves a cursor and an intent, takes a logical backup, records a synthetic effect and dies by SIGKILL before confirming it. The simulated receiver logs every dispatch in a separate collection outside the backup.
2. Worker B retries on the original store, verifies the pending receipt and restores the backup into the empty target. Dispatch stays blocked. Even with evidence, the store refuses to unblock unresolved work.
3. Worker B checks the receiver by full partition, operation, kind and fingerprint. It commits the confirmed outcome and mapping, unblocks with the evidence digest, advances the cursor and retries the same operation.
4. After both workers exit, the host reopens the store. It checks the receipt and mapping against the receiver, exactly one effect, cursor `event-42` and a still-blocked second account with independent progress despite identical operation and listing IDs.

Success prints one JSON line with distinct container IDs, effect count, cursor and peer mode. This exercises the Mongo progress store with a synthetic caller. Live authorization, writer leases, provider evidence and managed deployment remain outside this check.
