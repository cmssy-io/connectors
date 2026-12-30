# Offline SQLite progress CLI

Run from `progress/` on a local POSIX filesystem with Node 22.13+ and hard-link support. Stop all writers first. Use a private working directory outside the checkout. Use regular files owned by you with mode `0600` and directories owned by you with mode `0700`. Keep source copies intact. The CLI uses no network, connector credentials or environment configuration.

```sh
node cli.mjs inspect "$STATE/current.db"
node cli.mjs export "$STATE/current.db" "$STATE/backup.json"
node cli.mjs import "$STATE/backup.json" "$STATE/restored.db"
node cli.mjs legacy-channel "$STATE/channel.json" "$STATE/journal.jsonl" "$STATE/channel.db"
node cli.mjs legacy-allegro "$STATE/allegro.json" "$STATE/legacy-store" "$STATE/allegro.db"
```

- `inspect` and `export` open an existing progress database read-only. Export covers **every partition**. Treat the JSON as private. Its digest detects corruption, so verify the source separately before importing.
- Imports validate and restore into a **new** database with dispatch blocked. Reconcile pending work against independent evidence before authorising any writer. This CLI has no unblock, dispatch or merge command.
- Each output is staged privately and linked into place without replacing an existing file. Avoid SQLite sidecar names. A crash can leave a private `.progress-*` directory. Check for an already published output before retrying.
- Success prints one JSON object with partition, blocked partition, pending intent, receipt and mapping counts. Failure exits 1 with a code or usage. Inputs and snapshots must fit in memory.

## Legacy configuration

Each command imports one explicit stream. Use a separate config file outside the source directory. Verify the approved workspace, integration, environment, SalesAccount, stream and seller binding independently. The offline reader cannot check live grants.

Example channel config with synthetic identifiers. Use the exact API address recorded by the old writer. For Allegro channel rows include `origin.sellerId`.

```json
{
  "scope": { "workspaceId": "ws1", "integrationId": "integration1", "environment": "SANDBOX", "accountId": "account1", "stream": "orders" },
  "origin": { "apiUrl": "https://example.invalid/graphql", "workspaceId": "ws1", "accountId": "account1" },
  "kinds": ["sale", "cursor"]
}
```

For the Allegro JSON directory use the same scope shape, `"origin": {"workspaceId":"ws1","sellerId":"seller1"}` and e.g. `"kinds": ["order","cursor"]`. The seller-to-SalesAccount binding is declared by the operator. Supply only the legacy store directory. The CLI counts auth and temporary filenames without opening them.

See [legacy formats and supported kinds](LEGACY.md). A locked journal, torn tail, empty selection, multiple selected cursors or several mapping namespaces fail the import. Revisions are generated locally. A partition stores one cursor value and one mapping namespace. Pending receipts have no result. Keep the original for legacy states, cursor names, derived fingerprint provenance and unconfirmed remote IDs or codes. Check `pendingHints`, `released` (refused before effect) and `legacy` counts including excluded and non-portable rows before reconciliation.

The CLI refuses parent traversal and WAL databases. Use a stopped rollback-journal source. After an interrupted publish or `OUTPUT_NEEDS_CHECK`, check the destination before retrying. If link count is two, verify ownership and matching device and inode of the destination and the private staging file. Only then remove the redundant staging link. Validate the output again before use.
