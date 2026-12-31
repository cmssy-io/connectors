# Device authorization service (Allegro Sandbox)

A private first-party service that Cmssy Core calls to connect one Allegro Sandbox seller to one installation with the OAuth device flow. It keeps the grant in its own [credential vault](../credentials/README.md) and tells Core only the state. It is separate from the [Allegro CLI](../allegro-connector/README.md): another Allegro application, another vault file, other keys. It never shares or reads the CLI's `.state` or `.env`.

Sandbox only. There is no production host, no callback or redirect flow and no write call to Allegro in this package. One process on one QA host; it is not built to run as several replicas.

- `src/contract.mjs` - input validation and the response union, no I/O.
- `src/service.mjs` - sessions, epochs and the calls into the vault.
- `src/allegro.mjs` - the three Sandbox OAuth calls and `GET /me`.
- `src/ledger.mjs` - the durable epoch per installation (`node:sqlite`).
- `src/server.mjs` - `startServer`, the HTTP route. `main.mjs` - the entry point that reads configuration.

Needs Node 22.13+ and no dependency. `npm test` is offline: it starts the real HTTP server on loopback against `test/fake-allegro.mjs`, with temp state directories and synthetic tokens. `npm run mutants` breaks one guard at a time and expects the suite to turn red.

## Contract v1

Before any assignment Core sends an authenticated `{"action":"DESCRIBE"}` to the same endpoint. The reply contains only `marketplace`, `connectorId`, `version`, `environment` and `verificationOrigin`. Core checks all five before starting a login. Only `DISCONNECT` accepts a retired numeric release for cleanup. Keep the service reachable at its original origin until every grant is disconnected.

`POST /v1/device` with `Authorization: Bearer <server secret>` and `Content-Type: application/json`. The body is flat and exact; an unknown, missing or malformed field rejects the request.

| Field | Value |
| --- | --- |
| `action` | `BEGIN`, `CHECK`, `DISCONNECT` or `TEST` |
| `workspaceId`, `integrationId`, `accountId` | 24 lower-case hex |
| `marketplace` | `allegro` |
| `sellerId` | digits, from `SalesAccount.account` |
| `connectorId`, `version`, `environment` | `allegro-sandbox`, `1.0.0`, `SANDBOX` |
| `fingerprint` | 64 lower-case hex, the approval that covers `READ_LISTINGS` only |
| `sessionId` | UUID v4, private to Core |
| `epoch` | positive safe integer, strictly increasing per `workspaceId` + `integrationId` on `BEGIN` and `DISCONNECT`; `CHECK` and `TEST` repeat the epoch of their `BEGIN` |
| `expiresAt` | Unix milliseconds, `BEGIN` time + 10 minutes; not enforced on `DISCONNECT` and `TEST` |

Every answer to an authenticated, well-formed request is HTTP 200 with exactly these fields:

| Answer | When |
| --- | --- |
| `{ state: "PENDING", verificationUrl, interval }` | `BEGIN`, or a `CHECK` the seller has not answered. `verificationUrl` is Allegro's `verification_uri_complete` on `https://allegro.pl.allegrosandbox.pl`, `interval` is 1..120 seconds |
| `{ state: "VERIFIED", sellerId }` | `CHECK` or `TEST`: a grant is stored and `GET /me` named exactly this seller |
| `{ state: "DISCONNECTED" }` | `DISCONNECT`, also when repeated at the same epoch or when nothing was connected |
| `{ state: "DENIED" }` | the seller refused |
| `{ state: "EXPIRED" }` | the session or the device code ran out, or the pending login was lost in a restart |
| `{ state: "WRONG_SELLER" }` | `GET /me` named another seller; nothing was stored on login |
| `{ state: "REAUTH_REQUIRED" }` | the request is not for the current session (stale or reused epoch, other session, seller, account or fingerprint), or the grant is gone or revoked. Start again with a higher epoch |
| `{ state: "UNAVAILABLE" }` | Allegro or the store did not give a usable answer, the bound on pending logins is reached, or Allegro issued a token with missing or extra permissions. Check configuration and disconnect before starting a new login |

Requests that never reach the contract get an empty body and no state: `401` (secret), `404` (path), `405` (method), `413` (body over 4096 bytes), `415` (content type), `400` (shape). Core should treat them like a lost response.

### What each action does

- **BEGIN** needs an epoch above the stored one; a repeated or lower epoch is `REAUTH_REQUIRED` and changes nothing. It wipes the installation's previous grant (also under a previous seller or account), stores the epoch, then asks Allegro for a device code. If that last step fails the answer is `UNAVAILABLE` and the epoch is used up.
- **CHECK** must repeat the `BEGIN` exactly, `expiresAt` included. It polls Allegro no faster than `interval`, and only one poll per session is in flight; a concurrent `CHECK` gets the same answer. Once the device code is redeemed it is never sent again: a `CHECK` after a failed `GET /me` only verifies the tokens already held, and a `CHECK` after `VERIFIED` reads the stored grant until the original deadline. Tokens are stored only if the vault is still at the revision read at `BEGIN`, so a grant that arrives after a `DISCONNECT` or a newer `BEGIN` is dropped.
- **TEST** must match the `BEGIN` except for `expiresAt`. It takes the token from the vault, which refreshes it when due, and asks `GET /me`. A `401` on a cached token forces one refresh. Rejection during verification of a new token requires login again. A refresh whose outcome is unknown blocks the grant (`REAUTH_REQUIRED`) rather than spend the refresh token twice.
- **DISCONNECT** needs an epoch above the stored one and wipes the grant. A retry with the same epoch and the same fields answers `DISCONNECTED` again, also after a restart.

After a network failure Core cannot know whether a request arrived. Retry `DISCONNECT` at the same epoch until it answers, then `BEGIN` with a higher one.

### Limits Core must know

- The fingerprint is opaque here. The service binds the session to it and refuses a `CHECK` or `TEST` that names another, but it cannot tell which operations the fingerprint approves. Core sends only approvals limited to `READ_LISTINGS`.
- The device request asks for both read scopes. The `scope` in Allegro's token response must be exactly the pair `allegro:api:profile:read` and `allegro:api:sale:offers:read`, on login and on every refresh. A generic grant is rejected. TEST checks identity with GET /me and does not import offers. Restrict the Sandbox application to those two scopes; an unrestricted application always ends in `UNAVAILABLE`.
- Device codes, unverified tokens and the outcomes `DENIED`, `EXPIRED` and `WRONG_SELLER` live in memory (64 pending logins by default). After a restart, or once a settled login is evicted, `CHECK` answers `EXPIRED`.
- `DISCONNECT` deletes the stored tokens and makes no revocation call to Allegro. The seller removes the application in the Sandbox account settings.

## Configuration

`main.mjs` refuses to start when the environment holds any `ALLEGRO_*`, `CMSSY_*`, `OLX_*` or `MONGODB_*` variable, so it cannot pick up the CLI's or a worker's settings.

| Variable | Meaning |
| --- | --- |
| `DEVICE_AUTH_CLIENT_ID` | client id of the Sandbox application registered for the device flow, used by this service only |
| `DEVICE_AUTH_SECRETS_DIR` | absolute directory with the files `server-secret` (32 to 512 printable characters, shared with Core) and `allegro-client-secret` |
| `DEVICE_AUTH_KEYS_DIR` | absolute directory with one 32-byte vault key per file, named by key id |
| `DEVICE_AUTH_ACTIVE_KEY` | key id that seals new grants |
| `DEVICE_AUTH_STATE_DIR` | absolute, existing directory writable only by the service user; holds `grants.sqlite` and `epochs.sqlite` |
| `DEVICE_AUTH_HOST`, `DEVICE_AUTH_PORT` | default `127.0.0.1` and `8788` |
| `DEVICE_AUTH_TLS_KEY_FILE`, `DEVICE_AUTH_TLS_CERT_FILE` | PEM files; required for any host other than loopback |

Secret and key files follow the [vault's rules](../credentials/README.md#keys-and-secrets): regular files, mode `0400` or `0440`, owned by the service user or root. Use keys that no other service holds. Keep both state files together and on a persistent disk: losing `epochs.sqlite` lets an old epoch be replayed, and a restored copy of either file is untrusted - disconnect and log in again.

## Start

```sh
umask 077
mkdir -p /srv/device-auth/secrets /srv/device-auth/keys /srv/device-auth/state
openssl rand -hex 32 > /srv/device-auth/secrets/server-secret
openssl rand -base64 32 | tr '+/' '-_' | tr -d '=' > /srv/device-auth/keys/v1
# write the Sandbox client secret to /srv/device-auth/secrets/allegro-client-secret
chmod 0400 /srv/device-auth/secrets/* /srv/device-auth/keys/*

cd device-auth
env -i PATH="$PATH" \
  DEVICE_AUTH_CLIENT_ID=<sandbox client id> \
  DEVICE_AUTH_SECRETS_DIR=/srv/device-auth/secrets \
  DEVICE_AUTH_KEYS_DIR=/srv/device-auth/keys \
  DEVICE_AUTH_ACTIVE_KEY=v1 \
  DEVICE_AUTH_STATE_DIR=/srv/device-auth/state \
  npm start
```

Each request is logged as one JSON line with `at`, `status`, `action`, `workspaceId`, `integrationId`, `epoch`, `state` and `ms`. Headers, bodies, tokens, device codes, verification links and session ids are never logged, and errors from Allegro are dropped rather than printed.

## Network and TLS

The route is for Core only. Do not publish it to the internet or put it behind a public load balancer.

- Same host as Core: keep the default loopback address.
- Another host on the private network: set `DEVICE_AUTH_HOST` to the private address and give a key and certificate from a private CA that Core trusts. The service refuses to serve plain HTTP on any address but loopback, because the bearer secret would cross the network in the clear. Restrict the port to Core's address in the firewall or security group.
- Outbound, the service needs only `allegro.pl.allegrosandbox.pl` and `api.allegro.pl.allegrosandbox.pl` on 443. It refuses redirects from both.

Rotate the server secret by replacing the file on both sides and restarting; there is one secret at a time.

## Tests from another package

```js
import { startServer } from "../device-auth/index.mjs";
import { fakeAllegro } from "../device-auth/test/fake-allegro.mjs";

const fake = fakeAllegro({ clientId, clientSecret });
const service = await startServer({
  fetch: fake.fetch,        // the only way out to Allegro
  secret,                   // bearer secret, 32..512 printable characters
  clientId, clientSecret,
  stateDir,                 // absolute, existing, private directory
  keys: { v1: key },        // 32 bytes, raw or base64url
  activeKeyId: "v1",
  // optional: host = "127.0.0.1", port = 0 (free port), tls: { key, cert },
  //           now = Date.now, log = (entry) => {}, maxPending = 64
});
// service.url -> "http://127.0.0.1:<port>", service.port, await service.close()

fake.approve("44001234");   // or fake.deny(), fake.expire(), fake.revoke(), fake.reassign(sellerId)
fake.once("token", async () => { /* wait, throw or return a Response */ });
```

`now` drives the session deadline, the polling interval and token expiry, so a test moves time without waiting.
