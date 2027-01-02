// @ts-check
import { fileURLToPath } from "node:url";
import { mkdirSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { readConfig } from "../../channel-connector/src/index.mjs";
import { createSession, sessionScope } from "./session.mjs";
import { loginServer } from "./login.mjs";
import { OlxError } from "./olx.mjs";
import { answerSample, readSample } from "./catalog-probe.mjs";
import { discoverAccount } from "./discovery.mjs";
import { inspect } from "./connector.mjs";

async function login(session, env, dir) {
  const port = Number(env.OLX_LOGIN_PORT ?? 4099);
  if (!Number.isInteger(port) || port < 1024 || port > 65535)
    throw new OlxError("Invalid local login port");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, "start-url");
  return new Promise((resolve, reject) => {
    const { start, server, expire } = loginServer(
      session,
      env.OLX_REDIRECT_URI,
      finish,
    );
    const timer = setTimeout(expire, 300000);
    let created = false;
    function finish(ok) {
      clearTimeout(timer);
      server.close(() => {
        if (created) rmSync(file, { force: true });
        if (ok) resolve({ sellerVerified: true });
        else reject(new OlxError("OLX login failed or expired"));
      });
    }
    server.on("error", expire);
    server.listen(port, "127.0.0.1", () => {
      try {
        writeFileSync(file, start, { mode: 0o600, flag: "wx" });
        created = true;
        console.error(
          "Open the one-time address in " + file + " within five minutes",
        );
      } catch {
        expire();
      }
    });
  });
}

export async function openLocalVault(env, stateRoot, now = Date.now) {
  const key = env.OLX_VAULT_KEY;
  if (
    typeof key !== "string" ||
    key.length !== 43 ||
    Buffer.from(key, "base64url").toString("base64url") !== key
  )
    throw new OlxError("Set OLX_VAULT_KEY to a private 32-byte base64url key");
  const { createVault, openSqliteCredentials } = await import(
    "../../credentials/index.mjs"
  );
  mkdirSync(stateRoot, { recursive: true, mode: 0o700 });
  const store = await openSqliteCredentials({
    filename: join(stateRoot, "credentials.sqlite"),
  });
  try {
    const vault = createVault({
      store,
      keys: { v1: key },
      activeKeyId: "v1",
      now,
    });
    return { vault, close: () => store.close() };
  } catch (error) {
    await store.close();
    throw error;
  }
}

export async function run(
  env,
  mode,
  stateRoot = fileURLToPath(new URL("../.state/", import.meta.url)),
) {
  process.umask(0o077);
  if (
    ![
      "doctor",
      "preview",
      "login",
      "orders",
      "disconnect",
      "discover",
      "probe",
    ].includes(mode)
  )
    throw new OlxError("Unknown OLX command");
  env = { ...env };
  const config = readConfig(env);
  const sample = mode === "probe" ? await readSample(process.stdin) : null;
  if (env.OLX_ACCESS_TOKEN) {
    if (
      mode === "login" ||
      mode === "disconnect" ||
      env.OLX_CLIENT_ID ||
      env.OLX_CLIENT_SECRET ||
      env.OLX_REDIRECT_URI ||
      env.OLX_VAULT_KEY
    )
      throw new OlxError("Remove OLX_ACCESS_TOKEN before using OAuth");
    if (sample !== null)
      return answerSample(config, env, sample, () => env.OLX_ACCESS_TOKEN);
    if (mode === "discover")
      return discoverAccount(
        config,
        env,
        () => env.OLX_ACCESS_TOKEN,
        fetch,
        stateRoot,
      );
    return inspect(env, mode === "preview", fetch, mode === "orders");
  }
  let local;
  try {
    if (sample !== null)
      return await answerSample(config, env, sample, async (valid) => {
        local = await openLocalVault(env, stateRoot);
        valid();
        return createSession({
          env,
          config,
          vault: local.vault,
        }).discoveryToken(valid);
      });
    local = await openLocalVault(env, stateRoot);
    const session = createSession({ env, config, vault: local.vault });
    if (mode === "disconnect") {
      await session.disconnect();
      return { disconnected: true };
    }
    if (mode === "login")
      return await login(
        session,
        env,
        join(stateRoot, sessionScope(config, env)),
      );
    if (mode === "discover")
      return await discoverAccount(
        config,
        env,
        (checkConsent) => session.discoveryToken(checkConsent),
        fetch,
        stateRoot,
      );
    return await inspect(
      { ...env, OLX_ACCESS_TOKEN: await session.accessToken() },
      mode === "preview",
      fetch,
      mode === "orders",
    );
  } finally {
    await local?.close();
  }
}
