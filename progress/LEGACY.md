# Legacy import reader (CMS-2882)

`legacy.mjs` turns state written by the old connectors into one portable, validated document for the progress store. It is pure: no file, network or clock access, no packages. The caller reads the bytes and passes them in. Nothing is executed and nothing is written.

```js
import fs from "node:fs";
import { readLegacyJournal, readLegacyAllegroStore, JOURNAL_KINDS } from "./legacy.mjs";

const doc = readLegacyJournal({
  text: fs.readFileSync(dir + "/journal.jsonl", "utf8"),
  scope: { workspaceId, integrationId, environment: "SANDBOX", accountId, stream: "listing" },
  kinds: ["command", "allegro.apply"], // legacy kinds this stream owns
  origin: { apiUrl, workspaceId, accountId, sellerId }, // sellerId only for Allegro rows
});

const store = readLegacyAllegroStore({
  files: fs.readdirSync(state).map((name) => ({ name, text: fs.readFileSync(state + "/" + name, "utf8") })),
  scope: { workspaceId, integrationId, environment: "SANDBOX", accountId, stream: "orders" },
  kinds: ["order", "cancel", "refund", "return", "review", "cursor", "inventory"],
  origin: { workspaceId, sellerId },
});
```

## Sources

| Source | Written by | Kinds a stream may take | Counted, never carried |
| -- | -- | -- | -- |
| `channel-journal` | `channel-connector/src/journal.mjs`, also used by the Allegro channel | `command` `sale` `import` `categories` `cursor` `allegro.apply` `allegro.created` `allegro.sku` `allegro.seller` | `turn` `allegro.reservations` |
| `allegro-store` | `allegro-connector/src/store.js` | `order` `cancel` `review` `refund` `return` `cursor` `inventory` | `sync` `evidence` `inventory.cycle` `inventory.last` `inventory.report`, inventory observations |

## Output

Frozen, keys sorted, rows sorted, with a sha256 `digest` over the rest. The same input gives the same bytes. Row order between distinct keys and file order do not change it.

- `scope` - the five-part partition, exactly as given.
- `origin` - the legacy identity that was checked. For the store, `accountBinding: "DECLARED"`.
- `dispatch` - always `{ mode: "BLOCKED", reason: "RESTORED" }`. `unresolved` counts PENDING receipts.
- `receipts` - `{ operationId, kind, status, legacyState, fingerprint, fingerprintOrigin, result: { remoteId, code } }`. Status is PENDING, SUCCEEDED or FAILED.
- `released` - operations the legacy writer recorded as refused before any effect. No receipt, still listed.
- `mappings` - `{ kind, localId, remoteId }`. `cursors` - `{ name, value }`.
- `counts` - `rows = superseded + imported + credentials + orphanTemp + excluded + notPortable`. `tornTail` flags a cut final journal line.

## Rules

- Identity is never inferred. All five scope fields are required and no other field is accepted. Nothing is read from a path, a hostname or a previous run.
- Journal origin is proven by its header: sha256 of `[apiUrl, workspaceId, accountId]`, the same digest the legacy writer stored. Target workspace and account must equal it. Every key must carry that prefix. Allegro rows need `origin.sellerId`, and the journal's own seller row must agree.
- Store origin is proven by the key prefix `hosted/<workspaceId>/<sellerId>/` and by `account` on each order receipt. The store names a seller, not a SalesAccount, so the account is taken from `scope` and reported as declared.
- Only a state the legacy writer recorded as final becomes SUCCEEDED or FAILED. Everything else is PENDING, including an unknown outcome, a blocked sale, a stock command that was sent without a confirmed result and every review.
- A fingerprint is LEGACY when the old writer stored one (`sent`, `action`, `fingerprint`). Otherwise it is DERIVED from the legacy identity. A derived one never equals a new request fingerprint, so a retry under that operationId conflicts instead of dispatching again.
- An operationId is `<kind>:<legacy id>`. A legacy id with other characters is replaced by `sha256:<hex>` of it.
- Only whitelisted, type-checked fields are carried. Lease tokens, OAuth files, payloads, order lines, amounts and the API address stay behind. `auth-*.json` is counted and never parsed. Errors name a field, never a value.
- One bad row refuses the whole import with a `LegacyError` code: `INVALID`, `CORRUPT`, `MISMATCH`, `AMBIGUOUS`, `UNKNOWN_KIND`, `ORIGIN_MISMATCH`, `ORIGIN_UNVERIFIED`.

## Not supported

- Allegro stores without the `hosted/<workspaceId>/` prefix (old slug or no workspace) are refused: the workspace cannot be proven.
- QA evidence stored under another workspace label is refused as a foreign key. Remove it from the copy first.
- The reader does not write to a progress store and does not unblock one. Unblocking needs external evidence.

## Tests

```bash
node --test progress/legacy.test.mjs
```

Fixtures are synthetic and produced by the real `openJournal` and `createStore`. 43 mutants of `legacy.mjs` were run by hand against the suite and all died: origin and scope checks, every state mapping, counting, redaction, canonical order, freezing.

Allegro sources are Sandbox only. The channel journal must contain the matching seller marker. A shared SKU pointing at several offers cannot be represented as a one-to-one mapping. Selecting it returns `AMBIGUOUS`. Keep the source and resolve the mapping offline before retrying.
