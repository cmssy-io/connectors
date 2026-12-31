import { createHmac, timingSafeEqual } from "node:crypto";

// Cmssy signs `${t}.${body}` with HMAC-SHA256 and sends
// `x-cmssy-signature: t=<ms>,v1=<hex>[,v1=<hex>]`, one v1 per active secret.
// A verified signal only prompts a fresh authorized read. It authorizes nothing.
export const SIGNAL_TOLERANCE_MS = 300_000;
const HEADER = /^t=(\d{1,16})((?:,v1=[0-9a-f]{64}){1,8})$/;
const FIELDS = ["createdAt", "data", "event", "id"];

// body is the raw request text, untouched. Returns { id, event, createdAt, data } or null.
export function verifySignal({ secrets, header, body, now = Date.now(), toleranceMs = SIGNAL_TOLERANCE_MS }) {
  const parts = typeof header === "string" ? HEADER.exec(header) : null;
  if (!parts || typeof body !== "string" || !Array.isArray(secrets) || !secrets.length ||
      !secrets.every((secret) => typeof secret === "string" && secret !== "")) return null;
  const sentAt = Number(parts[1]);
  if (!Number.isSafeInteger(now) || !(Math.abs(now - sentAt) <= toleranceMs)) return null;
  const sent = parts[2].split(",v1=").slice(1).map((hex) => Buffer.from(hex, "hex"));
  const signed = secrets.some((secret) => {
    const expected = createHmac("sha256", secret).update(`${sentAt}.${body}`).digest();
    return sent.some((signature) => timingSafeEqual(signature, expected));
  });
  if (!signed) return null;
  try {
    const signal = JSON.parse(body);
    const exact = signal !== null && typeof signal === "object" && !Array.isArray(signal) &&
      Object.keys(signal).length === FIELDS.length && FIELDS.every((field) => Object.hasOwn(signal, field));
    return exact && typeof signal.id === "string" && typeof signal.event === "string" ? signal : null;
  } catch {
    return null;
  }
}
