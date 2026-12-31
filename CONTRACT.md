# Installation and progress contract v1

The host resolves an authorised installation from Cmssy. The connector never reads the Cmssy database. Treat wire IDs as opaque strings. Use server-resolved IDs, not user labels, hostnames, token IDs or owner IDs.

- The state partition is the tuple (workspaceId, integrationId, environment, accountId, stream). accountId is the stable SalesAccount ID. environment is SANDBOX or PRODUCTION. Never infer missing scope from a filename or the last installation.
- Integration is stable. A binding has connectorId, version, hostingMode (MANAGED or SELF_HOSTED), environment, accountId and a monotonic bindingRevision. Permission plans v2 include bindingRevision, approvalRevision and separate sales and listing assignment revisions. A plan confers no permissions. Recheck live grants, enabled status and relevant assignments before dispatch or retry. A stale plan cannot resume after A to B to A.
- Hosting, ownership, token and version are not progress keys. A hosting transfer requires new approval, stopping the old writer and reconciling in-flight requests. A seller or environment change selects a different partition. Returning to a partition preserves receipts and requires fresh authorisation.
- Store intent with a stable operationId and request fingerprint before external effects. Reject reuse with different input. Keep unresolved effects pending. Commit outcomes, mapping or cycle changes and progress together with a revision precondition. Do not advance over unresolved work. A restored backup cannot prove what happened later. Block dispatch until verified against external evidence.
- No credentials or raw customer payloads in operational exports. No live execution in this release. A separate ownership lease and reconciliation are required before enabling a managed writer. Local and hosted stores must pass the same contract tests.

Pause, resume, sync and recovery of an approved installation follow the [connector runtime contract](./runtime/README.md). It carries control only and grants no marketplace access.

## Withdrawal evidence

Units move between offers only on evidence bound to the operation, version, source, account, environment and allocation. The [withdrawal evidence contract v1](./channel-connector/WITHDRAWAL.md) ([po polsku](./channel-connector/WITHDRAWAL.pl.md)) is frozen and versioned apart from core.

- A server-side verifier decides from trusted read functions only. An adapter never attests its own write and no input can upgrade a result.
- Confirmation needs the matched command, terminal older writes, a receipt with the exact revisions and a closed source cut with a receipt for every sale before the withdrawal.
- Zero, no result, a timeout and a lost lease are `UNKNOWN`. So is anything missing, unavailable or late.
- Key-only and custom connectors keep working. Without a declared guarantee there is no automatic transfer. No live transfer in this release.

## Installation API

In the admin GraphQL API a manager calls `integration.bindConnector(id, revision, target)`, then queries `integration.reviewConnector(id, revision, manifest)` using the returned revision. Review the exact version, environment, account, hosting mode and requested capabilities. Submit that manifest, revision and returned fingerprint to `integration.approveConnector`. All three operations need a workspace session with integration view, manage and the rights to grant the installation scopes. The approval flow uses a v1 manifest. The v1 SDK upgrade comparison remains advisory. An explicit replacement always needs v2 approval.

The optional target fields `salesRevision` and `listingsRevision` name independent seller roles. Supply at least one current assignment. Rebind when `connectorBinding.requiresRebind` is true. Disabling or reducing scopes clears the approval. Granting scopes again cannot revive it. The connector key can query `integration.connectorAllowed(operation, fingerprint)` only with a relevant scope. A positive result is a preflight. It cannot confer ownership of the writer or bypass the actual operation's checks.

## Handoff

Stop writers and verify the source partition. Capture an offline snapshot and import it into a fresh store. A restored store starts blocked even for accounts absent from the snapshot. Include the current restoreId in every write. Use independent evidence for uncertain effects before unblocking and advancing the cursor. Roll back via a fresh export from the last writer. An old copy alone cannot prove a safe resume.
