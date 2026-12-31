# Offline load and recovery simulation

[Polski](./LOAD.pl.md)

Synthetic, offline, deterministic. No database, network, vendor data or real
clock. Every number is a measurement of this model, not a price list, an SLO
or a guarantee. All parameters in `load/params.mjs` are SYNTHETIC placeholders,
labelled so in every record (`config.modelLabel`) and in the command output.

```
npm run load                           # smoke, about a second
npm run load -- --matrix --dry-run     # plan only
npm run load -- --matrix --allow-large # 2940 runs, 5k/10k/20k SKU x 2 offers, 30 seeds
npm run load:mutants                   # each guard removed in a copy must turn tests red
node --test --test-concurrency=1 load/load.test.mjs
```

Two orgs (a main one and an independent control org, alone and sharing the
workers), full import and a delta day, 429, outage, quota exhaustion with
window reset, kills and restarts. An independent receiver and oracle check the
trace, not the connector's claims. Planted faults must be detected, by name.

## What is simulated

- One timeline of events. A turn is three moments: the request reaches the
  marketplace, the answer comes back, the connector commits. Connector state
  changes only at the commit; other bindings keep dispatching meanwhile and see
  none of it. Nothing is dispatched on a result before its commit, and the run
  never ends before its latest commit.
- A run lasts its whole horizon (DELTA 24 h, FULL 2 h), idle or not; empty polls
  are counted like any other. Work still owed after the horizon is the drain,
  reported apart (`sim.drainMs`, `units.horizon` / `units.drain`).
- Scarcity: default `workers` is 2 for 4 bindings; `lowQuota` is 2 per window,
  below the 4 polls a minute, so a QUOTA fault is exhausted in DELTA too.
- Mirrors of `progress` (a test fails if the source lines change): a restock
  never cancels a queued withdrawal; from the third failure in a row a binding
  waits at least 60 s, counted from the response; nothing is committed after the
  lease ran out (the commit is refused, the answer counts as lost); a write whose
  answer never came is held and its receipt is read back, never sent again blind.
  A write found not applied goes out again under the same key.
- A request applied without an answer is recorded `lost:true` and counted
  (`answersLost`, `lostApplied`).

## What the oracle takes from nobody

- Per-order truth is recomputed from sales, restocks and stock, not from the
  connector's `alloc` / `short`. Interventions must match the orders that are
  really short. The final state of every offer, short SKUs included, is compared.
- Duplicate effects are judged by the intent behind a key: another key for the
  same payload with no sale or restock in between is the same intent. Billing
  counts intents, so a new key after a lost answer fails as `DUP_INTENT` and `METER`.
- Zeroing is confirmed by a read that starts at `tStart + k * controlReadMs`
  and takes `controlReadCostMs`; it counts only if answered within
  `finalObserveMs` after the end of the run. Nothing is inferred beyond it.
  Oversales clamp at zero, for episodes and ledger alike.
- Fault exposure: a requested fault that touched nothing (no 429 from a storm,
  no outage refusal, no quota refusal, no kill, no restart) fails the run
  (`FAULT_UNEXPOSED`) unless it cannot apply to the layout. Counts are in `exposure`.
- A control that cannot be planted throws; it never passes silently.

A zero-stock event received while a write is in flight survives a restock.
After refusal or a negative receipt check, recompute the desired state before retrying.
Readback counts as a transport attempt only. It adds no logical operation.
A process restart and a worker kill are separate faults. Seeds are unsigned 32-bit integers.

## Output

- `--out` raw records, one line per run (`cmssy-load-run/1`).
- `--events` one NDJSON per run, enough to replay without the generator: `RUN`
  (config, model), `INIT` (initial state and scheduled restocks), `REQ`, `EFFECT`,
  `SALE`, `AVAIL`, `JOB` (queue transitions with depth), `COMMIT`,
  `COMMIT_REFUSED`, `KILL`, `RESTART`, `CLAIMS` (ledger, meter, interventions,
  peak), `SCAN` (final read), `END`. Line index is `i`. `replayRun` rebuilds the run.
- p95 is nearest rank, always with its count. An unconfirmed zeroing aborts the run.
- Thresholds (`aggregate`) refuse failed runs, mixed models and repeated seeds.
  Seeds and counts must be whole numbers; `pageSize` must exceed `orderOverlap`.

The scheduling policy of `progress` is mirrored, not executed (it needs MongoDB).
