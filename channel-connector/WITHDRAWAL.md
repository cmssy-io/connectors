# Withdrawal evidence contract v1

Before Cmssy moves units from one offer to another, it must know the old offer can no longer sell them. This contract defines the only evidence that releases such an allocation. Polish: [WITHDRAWAL.pl.md](./WITHDRAWAL.pl.md).

Version 1 is frozen and versioned apart from Cmssy core. It is offline: the records in this repository are synthetic and prove nothing about a real marketplace. No live transfer is allowed. A `PRODUCTION` installation always ends in `UNKNOWN`.

## Who attests

- An adapter never attests its own write. A connector key cannot submit, select or upgrade evidence.
- The verifier runs on the server, outside the adapter. Every fact comes from six read functions that the server host supplies. Nothing in this package opens an API or calls a provider.
- The source gives a proof: a receipt it issued or an independent readback. The verifier binds that proof to the account, environment and allocation, because the source does not know them.

## Three states

| Status | Meaning | Allocation |
| --- | --- | --- |
| `CONFIRMED` | Every trusted record is present and matches the exact target | The server may release it after its own checks |
| `UNKNOWN` | Something is missing, unavailable, open or late. A later attempt may differ | Held |
| `REJECTED` | A trusted record contradicts this target. Final for this target | Held |

A zero quantity, an empty answer, a timeout and a lost lease are all `UNKNOWN`. None of them is a success. `CONFIRMED` exists only as an object the verifier created: `confirmedEvidence(result)` returns `null` for any copy or look-alike.

## Guarantee classes

The host passes the class from the approved installation as `scope.guarantee`. It is not read from a job, a payload or the adapter.

| `guarantee` | Who | Result |
| --- | --- | --- |
| absent | An existing key-only client. It keeps working unchanged | `UNKNOWN` `KEY_ONLY_CLIENT`, no read runs |
| `NONE` | The provider issues no receipt and offers no independent readback | `UNKNOWN` `NO_RECEIPT_SUPPORT`, no read runs |
| `SOURCE_RECEIPT` | The source issues a receipt for the write | Verified |
| `READBACK` | The server reads the write back independently | Verified |

Without a guarantee there is no automatic transfer. A declared class is a claim, not a proof: the receipt must carry the same class, or the result is `REJECTED`.

## What is bound

| Dimension | Target and scope fields |
| --- | --- |
| Operation | `commandId`, `request` |
| Version | `revision`, `listingRevision`, `currentListingRevision`, `assignmentRevision`, `salesRevision`, `stockRevision`, `sourceVersion`, `appliedVersion`, `observedVersion`, `expectedQuantity` |
| Source | `scope.marketplace`, `namespace`, `externalOfferId` |
| Account | `workspaceId`, `accountId`, `integrationId`, `salesIntegrationId`, `scope.sellerId` |
| Environment | `scope.environment` |
| Allocation | `planId`, `epoch`, `bindingId`, `listingId` |

The target is the server's `Withdrawal` object in its JSON form, 22 fields, nothing more. `targetHash` is the server's canonical SHA-256 (keys sorted). Each field is also echoed by at least one trusted record, so records of another target never confirm this one.

## Trusted reads

Each read gets `(target, { signal })` and returns one plain record with exactly the listed fields. An extra field, a missing field, `null` or an error is `UNKNOWN`. So is each of these:

- An ID or version that is empty or contains whitespace or a control character. `"receipt-1 "` is not `"receipt-1"`.
- An instant not written exactly as `YYYY-MM-DDTHH:mm:ss.sssZ`, or one that names no real moment. `2026-11-31` and hour `24` are refused, not shifted to the next day.
- A list with a hole or with more than 20,000 items.

| Read | Record | Must hold |
| --- | --- | --- |
| `allocation` | `workspaceId planId revision epoch accountId listingId bindingId assignmentRevision salesIntegrationId salesRevision currentListingRevision request stage` | All equal the target. `stage` is `WAIT_PROOF` |
| `command` | `commandId operation status workspaceId accountId listingId bindingId integrationId assignmentRevision listingRevision request epoch stockRevision sourceVersion quantity expectedQuantity stockConflict claimedAt` | The matched command: `UPDATE_STOCK` to 0, no stock conflict, `SUCCEEDED`. A lost lease leaves it `UNKNOWN` |
| `olderWrites` | `accountId listingId bindingId before complete writes[{ commandId status }]` | Every earlier write to the offer, `complete: true`, each `SUCCEEDED` or `REJECTED` |
| `receipt` | `receiptId guarantee commandId marketplace environment sellerId namespace externalOfferId quantity observedQuantity previousVersion appliedVersion observedVersion noChange appliedAt readAt` | Same command, source, seller, environment and class. Quantity 0 written and observed. The three versions equal the target's |
| `sourceCut` | `cutId closed marketplace environment sellerId namespace externalOfferId version quantity cutoff salesThrough saleIds[]` | `closed: true`, quantity 0 at `observedVersion`, all sales of the offer sold up to `cutoff` |
| `saleReceipts` | `[{ saleId receiptId accountId listingId bindingId soldAt }]`, called with `{ saleIds }` | One receipt per sale ID in the cut, for this listing and binding. Each sale has its own `receiptId`: two sales on one receipt are `REJECTED`. Matched per record, never by count |

A version that did not change (`sourceVersion` equals `appliedVersion`) counts only as an attested zero-to-zero no-op: `expectedQuantity` 0 and `noChange: true`.

The original version can only report zero if its expected quantity was already zero. Sale IDs must already be NFC-normalized and at most 128 UTF-16 code units long. A noncanonical ID keeps the allocation on hold.

Time order: `claimedAt ≤ appliedAt ≤ readAt ≤ now`, `appliedAt ≤ cutoff ≤ salesThrough ≤ now`, every `soldAt ≤ cutoff`. A receipt that landed after the cut leaves the cut open. A `readAt` or `salesThrough` after the verifier's clock is `UNKNOWN`. So is a `cutoff` older than 15 minutes: fresh sales do not renew an old cut.

The whole verification has at most 5 seconds, measured on a monotonic clock. The deadline is checked before each read, when its answer arrives and when the verdict is issued, so a read that holds the thread cannot outrun it. An answer that arrives with the deadline is late, whatever it says. After the deadline or the caller's abort nothing is `CONFIRMED`.

## Evidence

```json
{
  "targetHash": "564eb6f346373f502bd7f5e7ac41c0870d02c7de8ae6e45fe43ea6ef8082b452",
  "receiptId": "receipt-1",
  "evidenceId": "wev1:b45927287ed96c977fe74432f319a9d7f74f7dd39acc418c8405136d70f50f1a",
  "olderWrites": "DRAINED",
  "exposure": "WITHDRAWN",
  "cutoff": "2026-12-28T10:00:10.000Z",
  "salesThrough": "2026-12-28T10:05:00.000Z"
}
```

`cutoff` and `salesThrough` are `Date` objects. `noChange: true` appears only for the no-op. `evidenceId` is a digest over the target hash, environment, marketplace, seller, class, receipt, cut, drained writes and every sale receipt. Evidence is necessary, not sufficient: the server still compares the hash, its own claim time, the latest stock reading and the plan revision before it commits.

## Use on the server

```js
import { createWithdrawalVerifier } from "./src/index.mjs";

const verifier = createWithdrawalVerifier({
  scope: { environment: "SANDBOX", marketplace, sellerId, guarantee }, // resolved by the server
  reads: { allocation, command, olderWrites, receipt, sourceCut, saleReceipts },
});
const evidence = await verifier.verify(target, signal); // evidence or null
```

`verify` never throws and returns `null` for `UNKNOWN` and `REJECTED`. A server or client that predates this contract therefore reads no success. For the reason, call `verifyWithdrawal({ target, scope, reads, now, signal, timeoutMs })` and read `status` and `reason`.

## Reasons

| Status | Reasons |
| --- | --- |
| `UNKNOWN` | `KEY_ONLY_CLIENT` `NO_RECEIPT_SUPPORT` `LIVE_DISABLED` `READS_MISSING` `TIMEOUT` `ALLOCATION_UNAVAILABLE` `ALLOCATION_NOT_HELD` `COMMAND_UNAVAILABLE` `COMMAND_NOT_SETTLED` `OLDER_WRITES_UNAVAILABLE` `OLDER_WRITES_OPEN` `RECEIPT_UNAVAILABLE` `CUT_UNAVAILABLE` `CUT_OPEN` `CLOCK_UNTRUSTED` `EVIDENCE_LATE` `SALE_RECEIPTS_UNAVAILABLE` `SALE_RECEIPT_MISSING` |
| `REJECTED` | `TARGET_INVALID` `SCOPE_INVALID` `ALLOCATION_MISMATCH` `COMMAND_MISMATCH` `OLDER_WRITES_MISMATCH` `RECEIPT_MISMATCH` `CUT_MISMATCH` `SALE_RECEIPT_MISMATCH` |

`UNKNOWN` leaves through a later verification with complete records or through the operator's audited reconciliation in Cmssy. A retry by the adapter never upgrades it.

## Conformance

```sh
cd channel-connector
npm run withdrawal                              # prints every fixture and its verdict
node --test conformance/withdrawal.test.mjs     # 6 positive and 77 negative fixtures
npm run withdrawal:mutants                      # drops one guard at a time in a copy; each must turn red
WITHDRAWAL_VERIFIER=./my-verifier.mjs node --test conformance/withdrawal.test.mjs
```

Node.js 22.12+, no dependencies, no network, no credentials. Another implementation exports the same names as `src/withdrawal-evidence.mjs`. The fixtures cover the lying adapter, a replay of each of the 22 target fields, a write after a lost lease, a late receipt, a key-only client, a provider without receipts, a list with a hole, two sales on one receipt, a date that does not exist and a read that holds the thread past the deadline. `withdrawalWorld()` and `openReads(world)` from `conformance/index.mjs` build a world for your own case.

A pass shows how the verifier decides over simulated records. It does not show that a marketplace issues such receipts. Verify every receipt at runtime too.

## Compatibility

- Key-only and custom connectors need no change. They declare nothing, get `UNKNOWN` and no automatic transfer.
- The connector engine, its journal and the listing commands are untouched. This contract adds exports only.
- A new field, read or reason is a new contract version. The pinned lists in `conformance/withdrawal.mjs` turn red first.

## Glossary

| Term | Meaning | Example |
| --- | --- | --- |
| Allocation | The units a stock plan grants one offer in one pool epoch | `planId plan-1`, `epoch 3`, `bindingId binding-1` |
| Lease | The 300-second right to settle one claimed command. It cannot be extended | A report after the deadline leaves the command `UNKNOWN` |
| Sale receipt | The server's record that one marketplace sale was imported and matched to the listing | `{ saleId: "sale-1", receiptId: "sale-receipt-1" }` |
| Source cut | A closed statement by the source: the offer shows 0 and these are all its sales up to `cutoff` | `cutId cut-1`, `saleIds ["sale-1", "sale-2"]` |

## Not decided here

- No end date for key-only support.
- Manifest v1 has no guarantee field. The host supplies the class.
- Keys, rotation and tenant isolation of a signed source receipt belong to the server's `receipt` read.
