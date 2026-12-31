import { readFileSync } from "node:fs";
import { readKeys, readSecret } from "../credentials/index.mjs";
import { startServer } from "./src/server.mjs";

process.umask(0o077);
const { env } = process;
// This service has its own app, vault and keys. Refuse to start beside the CLI's or a worker's configuration.
if (Object.keys(env).some((name) => /^(ALLEGRO_|CMSSY_|OLX_|MONGODB_)/i.test(name)))
  throw new Error("Start the device authorization service with a clean environment, without ALLEGRO_*, CMSSY_*, OLX_* or MONGODB_* variables");
function need(name) {
  if (!env[name]) throw new Error(`Set ${name}`);
  return env[name];
}

const secrets = need("DEVICE_AUTH_SECRETS_DIR");
const tls = env.DEVICE_AUTH_TLS_KEY_FILE || env.DEVICE_AUTH_TLS_CERT_FILE
  ? { key: readFileSync(need("DEVICE_AUTH_TLS_KEY_FILE")), cert: readFileSync(need("DEVICE_AUTH_TLS_CERT_FILE")) }
  : undefined;

const service = await startServer({
  fetch: globalThis.fetch,
  secret: readSecret({ directory: secrets, name: "server-secret" }),
  clientId: need("DEVICE_AUTH_CLIENT_ID"),
  clientSecret: readSecret({ directory: secrets, name: "allegro-client-secret" }),
  stateDir: need("DEVICE_AUTH_STATE_DIR"),
  keys: readKeys({ directory: need("DEVICE_AUTH_KEYS_DIR") }),
  activeKeyId: need("DEVICE_AUTH_ACTIVE_KEY"),
  host: env.DEVICE_AUTH_HOST || "127.0.0.1",
  port: Number(env.DEVICE_AUTH_PORT || 8788),
  tls,
  log: (entry) => console.log(JSON.stringify(entry)),
});
console.log(JSON.stringify({ at: new Date().toISOString(), listening: service.url }));
for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, () => service.close());
