// The operator passes a challenge, never provider credentials or expected data.
// Only the configured Cmssy endpoint receives the nonce.
const CHECK = `mutation CheckCatalogProbe($planId: ID!, $expectedRevision: String!,
    $accountId: ID!, $successorIntegrationId: ID!, $tokenId: ID!, $nonce: String!,
    $source: SaleSourceInput!, $keys: [ListingCatalogProbeKeyInput!]!) {
  listing {
    checkCatalogProbe(planId: $planId, expectedRevision: $expectedRevision,
      accountId: $accountId, successorIntegrationId: $successorIntegrationId,
      tokenId: $tokenId, nonce: $nonce, source: $source, keys: $keys) {
      expiresAt answered
    }
  }
}`;
const ANSWER = `mutation AnswerCatalogProbe($planId: ID!, $expectedRevision: String!,
    $nonce: String!, $offers: [ListingDiscoveryOfferInput!]!) {
  listing {
    answerCatalogProbe(planId: $planId, expectedRevision: $expectedRevision,
      nonce: $nonce, offers: $offers) { matched }
  }
}`;

function requireValid(value) {
  if (!value) throw new TypeError("Invalid catalog probe");
}

function timestamp(value) {
  const ms = typeof value === "string" ? Date.parse(value) : NaN;
  requireValid(Number.isFinite(ms) && new Date(ms).toISOString() === value);
  return ms;
}

export function readProbe(input, config) {
  let probe;
  try {
    probe = JSON.parse(input);
  } catch {
    throw new TypeError("Invalid catalog probe");
  }
  const id = (v) => typeof v === "string" && /^[0-9a-f]{24}$/.test(v);
  requireValid(
    probe &&
      Object.keys(probe).length === 8 &&
      id(probe.planId) &&
      id(probe.tokenId) &&
      probe.accountId === config.accountId &&
      probe.successorIntegrationId === config.integrationId &&
      typeof probe.expectedRevision === "string" &&
      /^[0-9a-f]{64}$/.test(probe.expectedRevision) &&
      typeof probe.nonce === "string" &&
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(
        probe.nonce,
      ) &&
      Array.isArray(probe.keys) &&
      probe.keys.length > 0 &&
      probe.keys.length <= 16,
  );
  timestamp(probe.expiresAt);
  const unique = new Set();
  for (const key of probe.keys) {
    requireValid(
      key &&
        Object.keys(key).length === 2 &&
        typeof key.namespace === "string" &&
        key.namespace &&
        typeof key.externalOfferId === "string" &&
        key.externalOfferId,
    );
    unique.add(JSON.stringify([key.namespace, key.externalOfferId]));
  }
  requireValid(unique.size === probe.keys.length);
  return probe;
}

export function catalogProbePort(cmssy) {
  return {
    async check(probe, source) {
      const {
        planId,
        expectedRevision,
        accountId,
        successorIntegrationId,
        tokenId,
        nonce,
        keys,
      } = probe;
      let data;
      try {
        data = await cmssy.execute(CHECK, {
          planId,
          expectedRevision,
          accountId,
          successorIntegrationId,
          tokenId,
          nonce,
          source,
          keys,
        });
      } catch (error) {
        // Only check disambiguates a rejected sample from a conflicting replay.
        if (error?.code === "CONFLICT" && error?.reason === "PROBE_CONSUMED")
          return { mismatch: true };
        throw error;
      }
      const result = data?.listing?.checkCatalogProbe;
      requireValid(typeof result?.answered === "boolean");
      return {
        answered: result.answered,
        deadline: timestamp(result.expiresAt),
      };
    },
    async answer({ planId, expectedRevision, nonce }, offers) {
      const data = await cmssy.execute(ANSWER, {
        planId,
        expectedRevision,
        nonce,
        offers,
      });
      const matched = data?.listing?.answerCatalogProbe?.matched;
      requireValid(typeof matched === "boolean");
      return matched;
    },
  };
}
