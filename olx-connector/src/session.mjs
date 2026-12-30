// @ts-check
import { randomBytes, createCipheriv, createDecipheriv } from "node:crypto";
import { createOAuth } from "./oauth.mjs";
import { createOlxReader, identifier, OlxError } from "./olx.mjs";
import { digest } from "../../channel-connector/src/config.mjs";

export function sessionScope(config, env) {
  return digest([
    "olx-pl",
    config.apiUrl,
    config.workspaceId,
    config.integrationId,
    config.accountId,
    identifier(env.OLX_SELLER_ID),
    env.OLX_CLIENT_ID,
    env.OLX_REDIRECT_URI,
  ]);
}

// openJournal holds a single-writer process lock for the entire login / refresh.
export function createSession({
  config,
  env,
  journal,
  transport = fetch,
  now = Date.now,
}) {
  const scope = sessionScope(config, env);
  const key = Buffer.from(env.OLX_VAULT_KEY ?? "", "base64url");
  if (key.length !== 32 || key.toString("base64url") !== env.OLX_VAULT_KEY)
    throw new OlxError("Set OLX_VAULT_KEY to a private 32-byte base64url key");
  const oauth = createOAuth({
    clientId: env.OLX_CLIENT_ID,
    clientSecret: env.OLX_CLIENT_SECRET,
    redirectUri: env.OLX_REDIRECT_URI,
    transport,
    now,
  });
  const name = "tokens:" + scope;
  async function save(tokens, rotation = false) {
    const sealed = seal(tokens);
    if (rotation) journal.put(name, { ...sealed, unverified: true });
    await createOlxReader({
      token: tokens.accessToken,
      sellerId: env.OLX_SELLER_ID,
      transport,
    }).verifySeller();
    journal.put(name, sealed);
    return tokens.accessToken;
  }
  function seal(tokens) {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", key, iv);
    cipher.setAAD(Buffer.from(scope));
    const data = Buffer.concat([
      cipher.update(JSON.stringify(tokens)),
      cipher.final(),
    ]);
    return {
      iv: iv.toString("base64url"),
      tag: cipher.getAuthTag().toString("base64url"),
      data: data.toString("base64url"),
    };
  }
  async function load() {
    const sealed = journal.get(name);
    if (!sealed?.data) throw new OlxError("Run OLX login again");
    let tokens;
    try {
      const decipher = createDecipheriv(
        "aes-256-gcm",
        key,
        Buffer.from(sealed.iv, "base64url"),
      );
      decipher.setAAD(Buffer.from(scope));
      decipher.setAuthTag(Buffer.from(sealed.tag, "base64url"));
      tokens = JSON.parse(
        Buffer.concat([
          decipher.update(Buffer.from(sealed.data, "base64url")),
          decipher.final(),
        ]).toString(),
      );
    } catch {
      throw new OlxError("Cannot authenticate encrypted OLX credentials");
    }
    if (sealed.unverified && tokens.expiresAt > now()) return save(tokens);
    if (tokens.expiresAt > now() + 60000) return tokens.accessToken;
    // Once dispatched the refresh token may be spent, even when the response is lost.
    journal.put(name, { refreshPending: true });
    let rotated;
    try {
      rotated = await oauth.refresh(tokens.refreshToken);
    } catch (error) {
      if (error.code === "rate_limited") journal.put(name, sealed);
      throw error;
    }
    return save(rotated, true);
  }
  let pending, active;
  return {
    begin(sessionId) {
      const flow = oauth.begin({ scope, sessionId });
      pending = flow.pending;
      return flow.url;
    },
    async finish(sessionId, params) {
      const tokens = await oauth.finish({
        scope,
        sessionId,
        params,
        take: async () => {
          const result = pending;
          pending = null;
          return result;
        },
      });
      await save(tokens);
    },
    accessToken() {
      if (!active)
        active = load().finally(() => {
          active = null;
        });
      return active;
    },
  };
}
