import { createCipheriv, createDecipheriv, createSecretKey, randomBytes } from "node:crypto";

export const ENVIRONMENTS = ["SANDBOX", "PRODUCTION"];
// ACTIVE is the only state that serves a token. REFRESHING holds no secret: the refresh token may be spent.
export const STATES = ["ACTIVE", "UNVERIFIED", "REFRESHING", "REAUTH", "DISCONNECTED"];
export const MAX_INT = 2147483647;
export const MAX_TOKEN = 8192;
export const PATTERNS = {
  id: /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/,
  keyId: /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/,
  claim: /^[a-f0-9]{32}$/,
  sealed: /^[A-Za-z0-9_-]{43,32768}$/,
};
const KEY_TEXT = /^[A-Za-z0-9_-]{43}$/;
const SEAL_FORMAT = "cmssy-credentials-v1";

for (const values of [ENVIRONMENTS, STATES, PATTERNS]) Object.freeze(values);

export class CredentialError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "CredentialError";
    this.code = code;
  }
}

export const fail = (code, message) => {
  throw new CredentialError(code, message);
};

const plain = (value) =>
  value !== null && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype &&
  Object.values(Object.getOwnPropertyDescriptors(value)).every((field) => Object.hasOwn(field, "value"));
const text = (pattern) => (value) => typeof value === "string" && pattern.test(value);
const oneOf = (list) => (value) => list.includes(value);
const nullable = (ok) => (value) => value === null || ok(value);
const int = (min) => (value) => Number.isSafeInteger(value) && value >= min;
const secret = (value) => typeof value === "string" && value.length >= 1 && value.length <= MAX_TOKEN && /^[\x21-\x7e]+$/.test(value) && !/["\\]/.test(value);

// Messages name the field, never the value: rejected input may be a secret.
function check(name, value, spec, code = "INVALID") {
  if (!plain(value)) fail(code, `${name} must be a plain object`);
  if (!Object.keys(value).every((key) => Object.hasOwn(spec, key))) fail(code, `${name} has a field outside the whitelist`);
  for (const [key, ok] of Object.entries(spec)) if (!ok(value[key])) fail(code, `${name}.${key} is missing or malformed`);
  return Object.fromEntries(Object.keys(spec).map((key) => [key, value[key]]));
}

const id = text(PATTERNS.id);
const SCOPE = { workspaceId: id, integrationId: id, environment: oneOf(ENVIRONMENTS), accountId: id, marketplace: id, sellerId: id, clientId: id };
const TOKENS = { accessToken: secret, refreshToken: secret, expiresAt: int(1) };
const ROW = {
  revision: (value) => int(1)(value) && value <= MAX_INT,
  state: oneOf(STATES),
  claim: nullable(text(PATTERNS.claim)),
  keyId: text(PATTERNS.keyId),
  sealed: text(PATTERNS.sealed),
  updatedAt: int(0),
};

// The grant key is the whole tuple: a missing or extra field never selects a neighbouring grant.
export const scopeKey = (input) => JSON.stringify(Object.values(check("scope", input, SCOPE)));
export const tokensOf = (name, input) => check(name, input, TOKENS);
export function rowOf(input) {
  const row = check("stored grant", input, ROW, "STORE_INVALID");
  if ((row.state === "REFRESHING") !== (row.claim !== null)) fail("STORE_INVALID", "stored grant has a claim outside a refresh");
  return row;
}
export const timeOf = (value) => (int(0)(value) ? value : fail("INVALID", "now must return epoch milliseconds"));
export const newClaim = () => randomBytes(16).toString("hex");

// Keys become opaque KeyObjects at once, so the raw bytes cannot be printed from vault state.
export function keysOf(input) {
  if (!plain(input)) fail("INVALID", "keys must be a plain object of key id to 32-byte key");
  const ring = new Map();
  for (const [keyId, value] of Object.entries(input)) {
    if (!PATTERNS.keyId.test(keyId)) fail("INVALID", "keys has a malformed key id");
    const bytes = typeof value === "string" && KEY_TEXT.test(value) ? Buffer.from(value, "base64url") : value;
    if (!(bytes instanceof Uint8Array) || bytes.length !== 32 || (typeof value === "string" && bytes.toString("base64url") !== value))
      fail("INVALID", `keys.${keyId} must be 32 bytes, raw or base64url`);
    ring.set(keyId, createSecretKey(bytes));
  }
  if (!ring.size) fail("INVALID", "keys must hold at least one key");
  return ring;
}

// Everything stored beside the ciphertext is authenticated with it: a row moved to another scope,
// replayed at another revision or edited in place fails to open.
const bound = (k, row) => Buffer.from(JSON.stringify([SEAL_FORMAT, k, row.revision, row.state, row.claim, row.keyId, row.updatedAt]));

export function seal(key, k, row, tokens) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(bound(k, row));
  const data = Buffer.concat([cipher.update(JSON.stringify(tokens)), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), data]).toString("base64url");
}

export function unseal(key, k, row) {
  let tokens;
  try {
    const raw = Buffer.from(row.sealed, "base64url");
    const decipher = createDecipheriv("aes-256-gcm", key, raw.subarray(0, 12), { authTagLength: 16 });
    decipher.setAAD(bound(k, row));
    decipher.setAuthTag(raw.subarray(12, 28));
    tokens = JSON.parse(Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString());
  } catch {
    fail("SEAL_INVALID", "the stored grant failed authentication");
  }
  const holds = row.state === "ACTIVE" || row.state === "UNVERIFIED";
  if (holds ? tokens === null : tokens !== null) fail("SEAL_INVALID", "the stored grant does not match its state");
  return holds ? check("stored grant", tokens, TOKENS, "SEAL_INVALID") : null;
}
