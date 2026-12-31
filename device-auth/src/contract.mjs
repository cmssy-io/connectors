// Private service contract v1. Pure: no I/O.
const text = (pattern) => (value) => typeof value === "string" && pattern.test(value);
const only = (...allowed) => (value) => allowed.includes(value);
const counter = (value) => Number.isSafeInteger(value) && value >= 1;
const objectId = text(/^[a-f0-9]{24}$/);

export const TARGET = Object.freeze({ marketplace: "allegro", connectorId: "allegro-sandbox", version: "1.0.0", environment: "SANDBOX" });

const INPUT = {
  action: only("BEGIN", "CHECK", "DISCONNECT", "TEST"),
  workspaceId: objectId,
  integrationId: objectId,
  accountId: objectId,
  marketplace: only(TARGET.marketplace),
  sellerId: text(/^\d{1,32}$/),
  connectorId: only(TARGET.connectorId),
  version: text(/^\d{1,8}\.\d{1,8}\.\d{1,8}$/),
  environment: only(TARGET.environment),
  fingerprint: text(/^[a-f0-9]{64}$/),
  sessionId: text(/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/),
  epoch: counter,
  expiresAt: counter,
};
const FIELDS = Object.keys(INPUT);

// Flat and exact: an unknown, missing or malformed field rejects the whole request.
export function parseInput(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  const keys = Object.keys(value);
  if (keys.length !== FIELDS.length || !FIELDS.every((field) => Object.hasOwn(value, field) && INPUT[field](value[field]))) return null;
  if (value.action !== "DISCONNECT" && value.version !== TARGET.version) return null;
  return Object.fromEntries(FIELDS.map((field) => [field, value[field]]));
}

const outcome = (state) => Object.freeze({ state });
export const DISCONNECTED = outcome("DISCONNECTED");
export const DENIED = outcome("DENIED");
export const EXPIRED = outcome("EXPIRED");
export const WRONG_SELLER = outcome("WRONG_SELLER");
export const REAUTH_REQUIRED = outcome("REAUTH_REQUIRED");
export const UNAVAILABLE = outcome("UNAVAILABLE");
export const verified = (sellerId) => ({ state: "VERIFIED", sellerId });
export const pending = (verificationUrl, interval) => ({ state: "PENDING", verificationUrl, interval });
