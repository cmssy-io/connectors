# Connector manifest v1

Run `npm ci && npm test` here on Node 22.12+. Copy [catalog.json](examples/catalog.json) for a read-only export or [allegro-sandbox.json](examples/allegro-sandbox.json) for a polling listing adapter. These describe supported operations, not credentials or live installations. The latter is a listing subset, not the entire Allegro application.

```js
import { readFileSync } from "node:fs";
import { validateManifest, planUpgrade } from "./index.mjs";

const manifest = validateManifest(JSON.parse(readFileSync("./examples/catalog.json", "utf8")));
const binding = { workspaceId: "qa", integrationId: "export", accountId: "seller", assignmentRevision: 1, approvalRevision: 0 };
console.log(planUpgrade(null, manifest, binding).requiresConsent); // ["READ_PRODUCTS"]
```

## Public contract

Supply plain JSON, never import an adapter to inspect its manifest. Bound the document size before parsing. The bundled [schema](schema.json) defines the closed v1 operation list, contract versions and exact minimum Cmssy grants. The validator also rejects duplicate config keys and operations. Add new operations through a reviewed schema change. Connector release versions use three numeric components independent of schema and operation versions.

- Auth describes the external service. Secret references and webhook recipients are opaque host-managed names. Never put tokens, URLs, executable expressions or runtime configuration values in the manifest. Bind each reference immutably within an installation. Rotate credentials separately. Changing a destination or credential owner requires a new reference and consent.
- Polling uses empty webhook arrays. A write may subscribe to `{"topic":"listing.command","recipient":"primary"}`. WATCH_LISTINGS requires at least one listing.changed recipient. A signal only prompts a fresh authorized read. It never authorizes a write.
- Schema publication, seller assignment, workspace access and capability announcements remain separate host prerequisites. The manifest cannot grant a scope, enable an operation or change the current local connector.

## Host approval protocol

Pass a trusted binding from Cmssy and the last approved snapshot `{ manifest, fingerprint }` from that binding's store, or null on first install. A fingerprint identifies a normalized permission plan. It is public and carries no proof of approval.

1. Apply removals immediately, even when additions are declined. Keep the prior release with revoked operations and recipients removed. For a mixed recipient change, keep only the intersection on the old operation. Drop a watch with no remaining recipient. Recalculate the reduced snapshot via `planUpgrade(null, reduced, binding).fingerprint` or clear it if empty. Use a conditional save as below. Keep the previous definition for other unapproved changes.
2. Reload the baseline. Display the connector identity, release, account, auth, credential reference, config definitions, operation versions, grants, subscriptions and recipients. Only `retained` is covered for the candidate. Keep the prior release if the candidate cannot isolate unapproved changes.
3. On explicit approval, recompute the plan against the current assignment and compare its reviewFingerprint with the one displayed. Reject stale approvals. Save the approved manifest and its fingerprint atomically only if assignmentRevision and approvalRevision still match the displayed revisions. Increment approvalRevision on every change including clearing the snapshot. Restart review on a conflict. Persist reductions too so reinstatement requires consent. Never save a rejected expansion.
4. At every dispatch and retry, check the installed build, current workspace, integration, seller assignment, approved operation and live grants. Reject revoked access, including for queued work. Installation storage and execution enforcement belong to the host. This package only validates and plans.
