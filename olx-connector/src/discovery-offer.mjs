// @ts-check
import { createHash } from "node:crypto";
import { fixedPrice, identifier, OlxError } from "./olx.mjs";

// "paused" exists only for the synthetic adapter (simulation); real reads are "active".
const STATES = { active: "ACTIVE", paused: "PAUSED" };
const ISO =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?(Z|[+-]\d{2}:\d{2})$/;

// Strict, calendar-valid ISO timestamp -> normalized UTC ISO string, else null.
export function isoInstant(value) {
  if (typeof value !== "string") return null;
  const m = ISO.exec(value);
  if (!m) return null;
  const [y, mo, d, h, mi, s] = m.slice(1, 7).map(Number);
  const local = new Date(Date.UTC(y, mo - 1, d, h, mi, s));
  if (
    local.getUTCFullYear() !== y ||
    local.getUTCMonth() !== mo - 1 ||
    local.getUTCDate() !== d ||
    h > 23 ||
    mi > 59 ||
    s > 59
  )
    return null;
  let offset = 0;
  if (m[8] !== "Z") {
    const oh = Number(m[8].slice(1, 3));
    const om = Number(m[8].slice(4, 6));
    if (oh > 23 || om > 59) return null;
    offset = (oh * 60 + om) * (m[8][0] === "-" ? -1 : 1) * 60000;
  }
  const ms = m[7] ? Number(m[7].padEnd(3, "0")) : 0;
  const t = new Date(local.getTime() - offset + ms);
  return Number.isNaN(t.getTime()) ? null : t.toISOString();
}

// OLX also sends local wall times. Keep them distinct from UTC instants.
function providerTime(value) {
  if (
    typeof value === "string" &&
    /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(value)
  )
    return isoInstant(value.replace(" ", "T") + "Z") ? value : null;
  return isoInstant(value);
}

function observed(value) {
  if (typeof value !== "string" || !value.endsWith("Z") || !isoInstant(value))
    throw new OlxError("Invalid OLX observation time");
  return value;
}

/**
 * Pure mapping of one OLX advert row to a discovery offer. Errors carry no row data.
 * The fingerprint covers stable business fields plus normalized provider
 * activated_at / valid_to (when valid); no observation time, contact data or images. SKU and quantity are never inferred.
 */
export function discoveryOffer(row, observedAt) {
  const at = observed(observedAt);
  const externalOfferId = identifier(row?.id);
  const state =
    typeof row.status === "string" && Object.hasOwn(STATES, row.status)
      ? STATES[row.status]
      : null;
  if (!state) throw new OlxError("Unsupported OLX status");
  if (typeof row.title !== "string" || !row.title.trim())
    throw new OlxError("Missing OLX title");
  const categoryId =
    row.category_id === undefined || row.category_id === null
      ? null
      : identifier(row.category_id);
  const price = fixedPrice(row.price);
  const title = row.title.trim().replace(/\s+/g, " ");
  const fingerprint = createHash("sha256")
    .update(
      JSON.stringify([
        "adverts",
        externalOfferId,
        categoryId,
        state,
        title,
        price ? [price.amountMinor, price.currency] : null,
        providerTime(row.activated_at),
        providerTime(row.valid_to),
      ]),
    )
    .digest("hex");
  return {
    namespace: "adverts",
    externalOfferId,
    categoryId,
    state,
    sku: null,
    quantity: null,
    fingerprint,
    ...(price ? { price: { ...price, observedAt: at } } : {}),
  };
}
