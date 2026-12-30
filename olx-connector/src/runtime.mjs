// @ts-check
import { fileURLToPath } from "node:url";
import { writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { openJournal, readConfig } from "../../channel-connector/src/index.mjs";
import { createSession, sessionScope } from "./session.mjs";
import { loginServer } from "./login.mjs";
import { OlxError } from "./olx.mjs";
import { inspect } from "./connector.mjs";

async function login(session, env, dir) {
  const port = Number(env.OLX_LOGIN_PORT ?? 4099);
  if (!Number.isInteger(port) || port < 1024 || port > 65535)
    throw new OlxError("Invalid local login port");
  const file = join(dir, "start-url");
  return new Promise((resolve, reject) => {
    const { start, server } = loginServer(
      session,
      env.OLX_REDIRECT_URI,
      finish,
    );
    const timer = setTimeout(() => finish(false), 300000);
    let created = false;
    function finish(ok) {
      clearTimeout(timer);
      server.close(() => {
        if (created) rmSync(file, { force: true });
        if (ok) resolve({ sellerVerified: true });
        else reject(new OlxError("OLX login failed or expired"));
      });
    }
    server.on("error", () => finish(false));
    server.listen(port, "127.0.0.1", () => {
      try {
        writeFileSync(file, start, { mode: 0o600, flag: "wx" });
        created = true;
        console.error(
          "Open the one-time address in " + file + " within five minutes",
        );
      } catch {
        finish(false);
      }
    });
  });
}

export async function run(env, mode) {
  process.umask(0o077);
  if (!["doctor", "preview", "login", "orders"].includes(mode))
    throw new OlxError("Unknown OLX command");
  const config = readConfig(env);
  if (mode !== "login" && env.OLX_ACCESS_TOKEN)
    return inspect(env, mode === "preview", fetch, mode === "orders");
  const scope = sessionScope(config, env);
  const dir = fileURLToPath(
    new URL("../.state/" + scope + "/", import.meta.url),
  );
  const journal = openJournal({ dir, scope });
  try {
    const session = createSession({ env, config, journal });
    if (mode === "login") return await login(session, env, dir);
    return await inspect(
      { ...env, OLX_ACCESS_TOKEN: await session.accessToken() },
      mode === "preview",
      fetch,
      mode === "orders",
    );
  } finally {
    journal.close();
  }
}
