import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import { createServer as createTlsServer } from "node:https";
import { isAbsolute, join } from "node:path";
import { createVault, openSqliteCredentials } from "../../credentials/index.mjs";
import { createAllegro, VERIFICATION_ORIGIN } from "./allegro.mjs";
import { TARGET, UNAVAILABLE, parseInput } from "./contract.mjs";
import { openLedger } from "./ledger.mjs";
import { createService } from "./service.mjs";

const ROUTE = "/v1/device";
const MAX_BODY = 4096;
const LOOPBACK = ["127.0.0.1", "::1"];
const invalid = (message) => {
  throw new TypeError(message);
};

async function bodyOf(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY) return null;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/**
 * Starts the private authorization service and resolves once it listens.
 * `fetch` is the only way out to Allegro. `stateDir` holds grants.sqlite (vault) and epochs.sqlite (ledger).
 * Plain HTTP is served on loopback only; any other host needs `tls: { key, cert }`.
 * Resolves to { url, port, close }.
 */
export async function startServer({ fetch, secret, clientId, clientSecret, stateDir, keys, activeKeyId, host = "127.0.0.1", port = 0, tls, now = Date.now, log = () => {}, maxPending = 64 }) {
  if (typeof fetch !== "function" || typeof now !== "function" || typeof log !== "function") invalid("fetch, now and log must be functions");
  if (typeof secret !== "string" || !/^[\x21-\x7e]{32,512}$/.test(secret)) invalid("secret must be 32 to 512 printable characters without spaces");
  if (typeof clientId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(clientId)) invalid("clientId is malformed");
  if (typeof clientSecret !== "string" || !clientSecret) invalid("clientSecret is missing");
  if (typeof stateDir !== "string" || !isAbsolute(stateDir)) invalid("stateDir must be an absolute directory path");
  if (!Number.isSafeInteger(maxPending) || maxPending < 1 || maxPending > 1024) invalid("maxPending must be between 1 and 1024");
  if (!LOOPBACK.includes(host) && !(tls?.key && tls.cert)) invalid("plain HTTP is served on loopback only, pass tls for another host");

  // The comparison runs over fixed-length digests under a per-process key, so timing tells nothing about the secret.
  const macKey = randomBytes(32);
  const mac = (value) => createHmac("sha256", macKey).update(value).digest();
  const expected = mac("Bearer " + secret);
  const authorized = (req) => timingSafeEqual(mac(typeof req.headers.authorization === "string" ? req.headers.authorization : ""), expected);

  const store = await openSqliteCredentials({ filename: join(stateDir, "grants.sqlite") });
  let ledger;
  let handle;
  try {
    ledger = openLedger({ filename: join(stateDir, "epochs.sqlite") });
    handle = createService({
      provider: createAllegro({ fetch, clientId, clientSecret, now }),
      vault: createVault({ store, keys, activeKeyId, now }),
      ledger,
      clientId,
      now,
      maxPending,
    });
  } catch (error) {
    ledger?.close();
    await store.close();
    throw error;
  }

  async function answer(req) {
    if (req.url !== ROUTE) return { status: 404 };
    if (req.method !== "POST") return { status: 405 };
    if (!authorized(req)) return { status: 401 };
    if (!/^application\/json\s*(;|$)/i.test(req.headers["content-type"] ?? "")) return { status: 415 };
    const body = await bodyOf(req);
    if (body === null) return { status: 413 };
    let input;
    try {
      const data = JSON.parse(body);
      if (data?.action === "DESCRIBE" && Object.keys(data).length === 1)
        return { status: 200, result: { ...TARGET, verificationOrigin: VERIFICATION_ORIGIN } };
      input = parseInput(data);
    } catch {
      input = null;
    }
    if (!input) return { status: 400 };
    return { status: 200, input, result: await handle(input) };
  }

  // Logs carry routing facts only: never a header, body, token, link or session id.
  async function serve(req, res) {
    const started = now();
    let reply;
    try {
      reply = await answer(req);
    } catch {
      reply = { status: 200, result: UNAVAILABLE };
    }
    const { status, input, result } = reply;
    const payload = result ? JSON.stringify(result) : "";
    res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(payload), "cache-control": "no-store", ...(result ? {} : { connection: "close" }) });
    res.end(payload);
    try {
      log({ at: new Date(started).toISOString(), status, action: input?.action, workspaceId: input?.workspaceId, integrationId: input?.integrationId, epoch: input?.epoch, state: result?.state, ms: now() - started });
    } catch {
      // A broken log sink must not take the service down.
    }
  }

  const server = tls ? createTlsServer({ key: tls.key, cert: tls.cert }, serve) : createServer(serve);
  server.headersTimeout = 5000;
  server.requestTimeout = 10_000;
  const close = async () => {
    await new Promise((resolve) => {
      server.close(resolve);
      server.closeAllConnections();
    });
    ledger.close();
    await store.close();
  };
  try {
    await new Promise((resolve, reject) => server.once("error", reject).listen(port, host, resolve));
  } catch (error) {
    ledger.close();
    await store.close();
    throw error;
  }
  const bound = server.address().port;
  return { url: `${tls ? "https" : "http"}://${host.includes(":") ? `[${host}]` : host}:${bound}`, port: bound, close };
}
