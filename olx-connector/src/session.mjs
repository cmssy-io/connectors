// @ts-check
import { createOAuth, OAuthError } from "./oauth.mjs";
import { createOlxReader, identifier, OlxError, OlxRateLimit } from "./olx.mjs";
import { digest } from "../../channel-connector/src/config.mjs";

function binding(config, env) {
  if (
    (config.environment !== undefined && config.environment !== "PRODUCTION") ||
    typeof config.apiUrl !== "string" ||
    !config.apiUrl
  )
    throw new OlxError("Invalid OLX installation");
  return {
    workspaceId: config.workspaceId,
    integrationId: config.integrationId,
    environment: "PRODUCTION",
    accountId: config.accountId,
    marketplace: "olx-pl",
    sellerId: identifier(env.OLX_SELLER_ID),
    // A client registration is specific to its callback and Cmssy server.
    clientId: digest([env.OLX_CLIENT_ID, env.OLX_REDIRECT_URI, config.apiUrl]),
  };
}

export function sessionScope(config, env) {
  return digest(binding(config, env));
}

export function createSession({
  config,
  env,
  vault,
  transport = fetch,
  now = Date.now,
}) {
  const installation = binding(config, env);
  const scope = digest(installation);
  const oauth = createOAuth({
    clientId: env.OLX_CLIENT_ID,
    clientSecret: env.OLX_CLIENT_SECRET,
    redirectUri: env.OLX_REDIRECT_URI,
    transport,
    now,
  });
  const grant = vault.scope(installation);
  const verify = (token) =>
    createOlxReader({
      token,
      sellerId: installation.sellerId,
      transport,
    }).verifySeller();

  async function refresh(refreshToken) {
    try {
      return await oauth.refresh(refreshToken);
    } catch (error) {
      if (error instanceof OAuthError && error.revoked)
        throw new OAuthError("REVOKED", "OLX authorization revoked");
      throw error;
    }
  }

  let pending;
  return {
    async begin(sessionId) {
      const { revision } = await grant.status();
      const flow = oauth.begin({ scope, sessionId });
      pending = { authorization: flow.pending, revision };
      return flow.url;
    },
    async finish(sessionId, params) {
      const attempt = pending;
      pending = null;
      if (attempt && (await grant.status()).revision !== attempt.revision)
        throw new OAuthError("SUPERSEDED", "OLX session changed during login");
      const tokens = await oauth.finish({
        scope,
        sessionId,
        params,
        take: async () => attempt?.authorization,
      });
      if (now() >= attempt.authorization.expiresAt)
        throw new OAuthError("expired", "OLX authorization expired");
      await grant.authorize(tokens, verify, attempt.revision);
    },
    accessToken() {
      return grant.accessToken({ refresh, verify });
    },
    async discoveryToken(checkConsent) {
      // Restore only the local consent error or the typed backoff signal
      // after the vault has settled the refresh.
      let throttled;
      let expired;
      const requireConsent = () => {
        try {
          checkConsent();
        } catch (error) {
          expired = error;
          throw new OAuthError("NOT_SENT", "OLX read consent expired");
        }
      };
      try {
        const token = await grant.accessToken({
          refresh: (token) => {
            requireConsent();
            return refresh(token);
          },
          verify: async (token) => {
            requireConsent();
            try {
              await verify(token);
            } catch (error) {
              if (error instanceof OlxRateLimit) throttled = error;
              throw error;
            }
          },
        });
        const { revision } = await grant.status();
        const changed = () => {
          throw new OAuthError(
            "SUPERSEDED",
            "OLX session changed during discovery",
          );
        };
        // Pair this token with a revision even if a concurrent login won
        // between the vault read and status(). Never refresh a second time.
        if ((await grant.accessToken({ verify: () => false })) !== token)
          changed();
        const assertActive = async () => {
          const current = await grant.status();
          if (
            current.state !== "ACTIVE" ||
            current.revision !== revision ||
            current.expiresAt <= now()
          )
            changed();
          checkConsent();
        };
        await assertActive();
        return { token, assertActive };
      } catch (error) {
        if (
          expired &&
          (error?.code === "REFRESH_NOT_SENT" ||
            error?.code === "VERIFY_FAILED")
        )
          throw expired;
        if (throttled && error?.code === "VERIFY_FAILED") throw throttled;
        throw error;
      }
    },
    async disconnect() {
      pending = null;
      await grant.disconnect();
    },
  };
}
