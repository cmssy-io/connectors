# Connector credential vault

Encrypted seller grants (access token, refresh token, expiry) per installation, with one durable owner per refresh. Storage and bookkeeping only - nothing here calls a marketplace; `verify` and `refresh` are supplied by the adapter. The adapter selects the verified installation before opening a grant.

- `src/vault.mjs` - grant state machine. `src/contract.mjs` - validation and sealing, no I/O.
- `src/sqlite.mjs` - `node:sqlite` store. `src/mongo.mjs` - MongoDB store on an injected client; the package has no runtime dependency.
- `src/secrets.mjs` - reads keys and service secrets from mounted files.
- `conformance/suite.mjs` - vault tests every store must pass.

Needs Node 22.13+. `npm ci && npm test` uses real SQLite files in a private temp directory and new random databases on the local replica at `127.0.0.1:27318`, dropped afterwards. `npm run test:local` skips MongoDB. `npm run mutants` breaks one guard at a time and expects the suite to turn red. All data is synthetic.

## Interface

```js
import { createVault, openSqliteCredentials, readKeys } from "../credentials/index.mjs";

const store = await openSqliteCredentials({ filename });            // or openMongoCredentials({ client, dbName })
const vault = createVault({ store, keys: readKeys({ directory }), activeKeyId: "v2" }); // now defaults to Date.now
const grant = vault.scope({ workspaceId, integrationId, environment, accountId, marketplace, sellerId, clientId });

const { revision } = await grant.status();                          // when the login starts
await grant.authorize({ accessToken, refreshToken, expiresAt }, verify, revision);
const token = await grant.accessToken({ refresh, verify });         // force: true after the marketplace rejected a token
await grant.disconnect();
await grant.rotateKey();                                            // { rotated, keyId }
await vault.keyUsage();                                             // { v1: 3, v2: 40 }
await store.close();
```

- `verify(accessToken)` resolves when the token belongs to `sellerId` and throws otherwise. `refresh(refreshToken)` returns `{ accessToken, refreshToken, expiresAt }`. `expiresAt` is epoch milliseconds. Tokens are printable ASCII up to 8192 characters, no other fields.
- The scope is the whole tuple; `environment` is `SANDBOX` or `PRODUCTION`. A missing field never selects a neighbouring grant.
- Errors are `CredentialError` with a stable `code`. Messages name fields, files and key ids, never values. Errors thrown by `verify` and `refresh` are not passed on, they may quote a token. The package logs nothing and has no export or dump.
- `status()` returns `{ state, revision, keyId, expiresAt, updatedAt }` and no secret.

## Grant states

Every write is a swap at the revision that was read. `ACTIVE` is the only state that serves a token.

| State | Meaning | `accessToken` |
| --- | --- | --- |
| `ACTIVE` | verified tokens | serves; refreshes inside 60 s of expiry or with `force` |
| `REFRESHING` | a refresh was claimed; the refresh token is no longer stored | `REFRESH_UNRESOLVED` |
| `UNVERIFIED` | rotated tokens stored, seller not confirmed yet | verifies first; `VERIFY_FAILED` until it passes, `REAUTH_REQUIRED` once expired |
| `REAUTH` | revoked, tokens wiped | `REAUTH_REQUIRED` |
| `DISCONNECTED` | tombstone, tokens wiped | `NOT_CONNECTED` |

- **Login.** `authorize` verifies first and stores only if the grant is still at the revision the login started from, else `SUPERSEDED`. Pass the revision read before redirecting the seller; without it the revision read at the call is used. A disconnect, another login or a refresh in between wins - start the login again.
- **Refresh.** The claim (`REFRESHING` plus a random id) is stored before `refresh` is called, so one worker dispatches. Other processes get `REFRESH_UNRESOLVED` until the result is recorded. The result is recorded only while that claim still stands; after a disconnect or a new login it is dropped with `SUPERSEDED`.
- **Refresh outcome.** Throw an error with `code: "NOT_SENT"` when the request provably never left (the claim is released, `REFRESH_NOT_SENT`, retry later) or `code: "REVOKED"` when the marketplace refused the grant (`REAUTH`). Anything else - timeout, lost response, malformed answer, crash - leaves the claim in place: the refresh token may be spent, so the grant stays blocked until a new `authorize`. There is no timeout that releases it.
- **Disconnect** always writes, also over nothing, so logins and refreshes in flight lose.
- Without `refresh`, an expired token is `EXPIRED`.

## Keys and secrets

Rows hold `revision`, `state`, `claim`, `keyId`, `updatedAt` and one AES-256-GCM box. The box authenticates all of those plus the scope, so a row copied to another scope, replayed at another revision or edited in place fails with `SEAL_INVALID`. Both stores refuse rows outside this shape. `disconnect` and `authorize` still work on a damaged row.

`keys` is a plain object of key id to 32 bytes (raw or base64url). `readKeys({ directory })` reads one file per key version, named by key id. `readSecret({ directory, name })` reads any other service secret, such as an OAuth client secret. Files must be regular, single-link, owned by the service user or root, closed to other users and not group-writable (mode `0400` or `0440`), at most 4096 bytes. Links are followed only inside the directory, which covers a Kubernetes secret volume. Mount secrets read-only and set the volume `defaultMode`; the default `0644` is refused. For managed workers, use a read-only secret mount. Keep keys out of the database, manifests and source control.

Rotation:

1. Mount the new key beside the old one and set `activeKeyId` to it. New logins seal with it; old grants stay readable.
2. Call `grant.rotateKey()` for each installation. It re-encrypts in place, also during a refresh.
3. Drain all writers configured with the previous active key. Remove the old key once `vault.keyUsage()` no longer lists it. A vault without a grant's key fails with `KEY_MISSING`.

## Stores

- SQLite: absolute path to a file owned by you with mode `0600` in a directory only you can write; created if missing. No symlinks, hard links, URIs or `:memory:`.
- `secureFile(filename)` applies the same file rules to another private SQLite file kept beside the vault and returns its resolved path.
- MongoDB: pass a connected client and a database name. Needs a replica set (majority writes and reads). `close()` detaches the store and leaves the client open.

## Limits

- A whole old row written back (same scope, its own revision) still opens; the box cannot detect a database rolled back in full. Treat a restored database as untrusted and authorize again.
- A row is not bound to the database it lives in. Use separate keys per environment.
- No list of grants, no bulk re-encryption and no revocation call to the marketplace.
- Tokens are held in process memory while in use.
