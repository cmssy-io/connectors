import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { chmodSync, linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { inspect } from "node:util";
import { createVault, openSqliteCredentials, readKeys, readSecret } from "../index.mjs";

// Synthetic secrets only, in a private temp directory removed after the run.
const root = realpathSync(mkdtempSync(join(tmpdir(), "credentials-secrets-")));
after(() => rmSync(root, { recursive: true, force: true }));
let seq = 0;
function mount(files = {}) {
  const directory = join(root, `mount-${++seq}`);
  mkdirSync(directory, { mode: 0o700 });
  for (const [name, [content, mode = 0o400]] of Object.entries(files)) {
    writeFileSync(join(directory, name), content, { mode });
    chmodSync(join(directory, name), mode);
  }
  return directory;
}
const key = () => randomBytes(32).toString("base64url");
const refused = (work, code, why, secret) =>
  assert.throws(work, (error) => {
    assert.equal(error.name, "CredentialError", why);
    assert.equal(error.code, code, why);
    if (secret) assert.equal(inspect(error, { depth: 8 }).includes(secret), false, "A refused secret must not be echoed in the error.");
    return true;
  }, why);

test("a mounted secret is read from a private regular file", () => {
  const secret = "synthetic-client-secret";
  const directory = mount({ "client-secret": [`${secret}\n`], shared: [secret, 0o440] });
  assert.equal(readSecret({ directory, name: "client-secret" }), secret, "The secret is the file content without the trailing newline editors add.");
  assert.equal(readSecret({ directory, name: "shared" }), secret, "A group-readable mount (fsGroup) is still private to the service.");
});

test("a secret anyone else could read or swap is refused", () => {
  const secret = "synthetic-client-secret";
  const directory = mount({ world: [secret, 0o444], writable: [secret, 0o460], good: [secret], big: ["x".repeat(5000)], empty: [""] });
  refused(() => readSecret({ directory, name: "world" }), "SECRET_UNSAFE", "A world-readable secret is not a secret.", secret);
  refused(() => readSecret({ directory, name: "writable" }), "SECRET_UNSAFE", "A group-writable secret can be replaced by another account.", secret);
  refused(() => readSecret({ directory, name: "missing" }), "SECRET_UNSAFE", "A missing secret must not read as empty.");
  refused(() => readSecret({ directory, name: "big" }), "SECRET_UNSAFE", "An oversized file is not a mounted secret.");
  refused(() => readSecret({ directory, name: "empty" }), "SECRET_UNSAFE", "An empty secret must not be used as a credential.");

  const outside = mount({ target: [secret] });
  symlinkSync(join(outside, "target"), join(directory, "escape"));
  refused(() => readSecret({ directory, name: "escape" }), "SECRET_UNSAFE", "A link leaving the mount could expose any file the service can read.", secret);
  linkSync(join(directory, "good"), join(directory, "twin"));
  refused(() => readSecret({ directory, name: "good" }), "SECRET_UNSAFE", "A hard-linked secret is reachable through a path nobody checked.", secret);

  for (const name of ["../good", "a/b", "", ".hidden", "..", null])
    refused(() => readSecret({ directory, name }), "INVALID", "A secret name must be a plain file name inside the mount.");
  refused(() => readSecret({ directory: "relative", name: "good" }), "INVALID", "A relative mount would resolve against whatever cwd the worker has.");
  refused(() => readSecret({ directory: join(root, "nowhere"), name: "good" }), "SECRET_UNSAFE", "A missing mount must fail, not fall back.");
});

test("versioned keys are loaded through the mount's own links and feed a vault", async () => {
  // The layout a Kubernetes secret volume produces: names link into a hidden, atomically swapped directory.
  const [v1, v2] = [key(), key()];
  const directory = mount();
  mkdirSync(join(directory, "..2026_12_31"), { mode: 0o700 });
  for (const [name, value] of [["v1", v1], ["v2", `${v2}\n`]]) {
    writeFileSync(join(directory, "..2026_12_31", name), value, { mode: 0o400 });
    symlinkSync(join("..data", name), join(directory, name));
  }
  symlinkSync("..2026_12_31", join(directory, "..data"));
  const keys = readKeys({ directory });
  assert.deepEqual(keys, { v1, v2 }, "Every visible file is one key version; hidden mount bookkeeping is skipped.");

  const filename = join(root, "vault.db");
  const store = await openSqliteCredentials({ filename });
  after(() => store.close());
  const scope = { workspaceId: "ws_1", integrationId: "int_1", environment: "SANDBOX", accountId: "acct_1", marketplace: "allegro", sellerId: "seller_1", clientId: "client_1" };
  const grant = createVault({ store, keys, activeKeyId: "v2", now: () => 1 }).scope(scope);
  await grant.authorize({ accessToken: "synthetic-access-1", refreshToken: "synthetic-refresh-1", expiresAt: 100_000 }, async () => {});
  assert.equal((await grant.status()).keyId, "v2", "Keys read from the mount must be usable as they are.");
});

test("a key directory with anything but keys is refused", () => {
  const good = key();
  refused(() => readKeys({ directory: mount() }), "SECRET_UNSAFE", "An empty key mount must not start a vault without keys.");
  refused(() => readKeys({ directory: mount({ v1: [good], v2: [good, 0o444] }) }), "SECRET_UNSAFE", "One exposed key version must fail the whole load.", good);
  refused(() => readKeys({ directory: mount({ v1: ["malformed"] }) }), "SECRET_UNSAFE", "Invalid key material must fail at mount time.");
  const directory = mount({ v1: [good] });
  mkdirSync(join(directory, "v2"));
  refused(() => readKeys({ directory }), "SECRET_UNSAFE", "A directory is not a key.");
  refused(() => readKeys({ directory: mount({ "bad name": [good] }) }), "SECRET_UNSAFE", "A file that cannot be a key version must not be skipped silently.");
});
