// @ts-check
import { MarketplaceError } from "../../channel-connector/src/index.mjs";
import { digest } from "../../channel-connector/src/config.mjs";
import { costCode, freshStock } from "./adoption.mjs";
import { isoInstant } from "./discovery-offer.mjs";
import { fixedPrice, identifier, isInactive, OlxError } from "./olx.mjs";

export function requireAction(condition, code = "UNSUPPORTED") {
  if (!condition) throw new MarketplaceError(code);
}
const text = (v) => typeof v === "string" && v.trim().length > 0;
const units = (n) => Number.isSafeInteger(n) && n >= 0 && n <= 1000;
const same = (left, right) =>
  left?.currency === "PLN" &&
  right?.currency === "PLN" &&
  left.amountMinor === right.amountMinor;

function olxPrice(price) {
  requireAction(
    price?.currency === "PLN" &&
      Number.isSafeInteger(price.amountMinor) &&
      price.amountMinor > 0 &&
      price.amountMinor <= 2147483647,
  );
  return {
    value: price.amountMinor / 100,
    currency: "PLN",
    negotiable: false,
    trade: false,
    budget: false,
  };
}

// Omit quantity on edits unrelated to stock. Never replay a seller's stale count.
export function createBody(offer, profile, externalId, quantity) {
  requireAction(
    text(offer.sku) && text(offer.title) && text(offer.description),
  );
  const category = profile.categories.find((c) => c.id === offer.categoryId);
  requireAction(
    category &&
      text(profile.contact?.name) &&
      Number.isSafeInteger(profile.location?.city_id) &&
      profile.location.city_id > 0 &&
      ["business", "private"].includes(profile.advertiserType),
  );
  const attributes = offer.values.map((field) => {
    const spec = category.schema.fields.find(
      (item) => item.id === field.fieldId,
    );
    requireAction(
      spec &&
        field.values?.length === 1 &&
        field.source === "SET" &&
        text(field.values[0]),
    );
    const value = field.values[0];
    requireAction(
      spec.type === "ENUM" && spec.options.some((o) => o.id === value),
    );
    return { code: spec.id, value };
  });
  const selected = new Set(attributes.map((a) => a.code));
  requireAction(
    selected.size === attributes.length &&
      category.schema.fields.every((f) => !f.required || selected.has(f.id)),
  );
  const images = offer.media.map((item) => {
    const url = new URL(item);
    requireAction(url.protocol === "https:" && !url.username && !url.password);
    return { url: url.href };
  });
  requireAction(Number.isSafeInteger(quantity) && quantity > 0);
  const packages = profile.deliveryPackages;
  if (packages != null)
    requireAction(
      Array.isArray(packages) &&
        packages.length > 0 &&
        packages.every(text) &&
        units(quantity) &&
        quantity > 0,
    );
  return {
    title: offer.title,
    description: offer.description,
    category_id: Number(identifier(category.id)),
    external_id: externalId,
    advertiser_type: profile.advertiserType,
    contact: profile.contact,
    location: profile.location,
    images,
    attributes,
    price: olxPrice(offer.price),
    auto_extend_enabled: false,
    ...(profile.productSafety?.[offer.sku] && {
      product_safety_regulation: profile.productSafety[offer.sku],
    }),
    ...(packages && {
      quantity,
      ad_delivery: { delivery_package_ids: packages },
    }),
  };
}

// Compare only fields we own. Unknown seller edits must not be overwritten by a PUT.
export function editable(row) {
  const keys = [
    "title",
    "description",
    "category_id",
    "advertiser_type",
    "external_id",
    "contact",
    "location",
    "images",
    "attributes",
    "ad_delivery",
    "auto_extend_enabled",
    "product_safety_regulation",
    "external_url",
    "courier",
    "salary",
  ];
  return Object.fromEntries(
    keys.filter((k) => row[k] != null).map((k) => [k, row[k]]),
  );
}

export function readManaged(row, link, { observation = false } = {}) {
  if (
    identifier(row?.id) !== link.id ||
    (link.reference
      ? digest(row.external_id ?? null) !== link.reference
      : String(row.external_id) !== link.externalId)
  )
    throw new OlxError("Foreign OLX advert");
  if (observation && row.status !== "removed_by_user" && isInactive(row.status))
    return {
      id: link.id,
      sku: link.sku,
      title: row.title,
      state: "REVIEW",
      reason: row.status,
      price: null,
      quantity: null,
      version: digest(row),
    };
  const price = fixedPrice(row.price);
  if (!price || !text(row.title) || !text(row.status))
    throw new OlxError("Incomplete advert readback");
  const quantity =
    row.ad_delivery?.delivery_package_ids?.length > 0 && units(row.quantity)
      ? row.quantity
      : null;
  const state =
    row.status === "active"
      ? "ACTIVE"
      : row.status === "removed_by_user"
        ? link.pause?.snapshot === digest(row)
          ? "PAUSED"
          : "ENDED"
        : null;
  if (!state) throw new OlxError("OLX advert awaiting review");
  return {
    id: link.id,
    sku: link.sku,
    title: row.title,
    state,
    price,
    quantity,
    version: digest([
      link.id,
      link.reference ?? link.externalId,
      state,
      quantity,
      row.updated_at ?? null,
    ]),
  };
}

// The pilot transport provides a monotonic revision. Never infer ownership
// from removed_by_user or an OLX timestamp. Missing evidence disables this path.
export function visibilityChange({ action, row, link, key, journal, command }) {
  const pause = action.operation === "PAUSE";
  const seen = readManaged(row, link, { observation: true });
  requireAction(
    link.approval &&
      command?.operation === action.operation &&
      command.listingId === link.listingId &&
      command.assignmentRevision === link.assignmentRevision &&
      (pause || action.operation === "RESUME") &&
      seen.state === (pause ? "ACTIVE" : "PAUSED") &&
      digest(editable(row)) === link.content &&
      Number.isSafeInteger(row.revision) &&
      row.revision >= 0 &&
      row.revision < Number.MAX_SAFE_INTEGER,
  );
  if (!pause) {
    const decision = journal.get(link.pause.key);
    requireAction(
      decision?.state === "DONE" &&
        decision.outcome === "SUCCEEDED" &&
        decision.command.operation === "PAUSE" &&
        decision.command.listingId === link.listingId &&
        decision.command.assignmentRevision === link.assignmentRevision,
    );
    // Activating does not restore delivery quantity. Never expose a stale or empty allocation.
    if (row.ad_delivery != null) requireAction(seen.quantity > 0);
  }
  const status = pause ? "removed_by_user" : "active";
  const snapshot = digest({ ...row, status, revision: row.revision + 1 });
  const validUntil = Date.parse(isoInstant(row.valid_to) ?? "");
  return {
    plan: {
      method: "POST",
      path: "adverts/" + link.id + "/commands",
      body: pause
        ? { command: "deactivate", is_success: false }
        : { command: "activate" },
    },
    state: pause ? "PAUSED" : "ACTIVE",
    snapshot,
    // Synchronous host evidence, re-evaluated at the last possible moment.
    authorize(evidence, available, now) {
      requireAction(
        now < validUntil &&
          evidence?.reason === "rule" &&
          !costCode(evidence.costMinor),
      );
      const { ev } = freshStock({
        stock: evidence,
        now,
        limits: { stockMaxAgeMs: 60000 },
      });
      requireAction(
        ev && ev.sourceRevision >= 0 && ev.availableUnits === available,
      );
      if (pause) {
        requireAction(
          available === 0 &&
            Number.isSafeInteger(ev.consecutiveZero) &&
            ev.consecutiveZero >= 2,
        );
        return {
          ...link,
          pause: {
            key,
            snapshot,
            source: digest(ev.source),
            sourceRevision: ev.sourceRevision,
          },
        };
      }
      requireAction(
        digest(ev.source) === link.pause.source &&
          ev.sourceRevision > link.pause.sourceRevision &&
          ev.observedAt > link.pause.at &&
          available >= (seen.quantity ?? 1),
      );
      const { pause: consumed, ...active } = link;
      return active;
    },
  };
}

export async function planUpdate({
  action,
  row,
  link,
  allowIncrease,
  profile,
}) {
  const seen = readManaged(row, link, { observation: true });
  requireAction(seen.state === "ACTIVE");
  const base = editable(row);
  requireAction(digest(base) === link.content);
  if (action.type === "STATE" && action.state === "ENDED")
    return {
      method: "POST",
      path: "adverts/" + link.id + "/commands",
      body: { command: "deactivate", is_success: false },
    };
  const update = { method: "PUT", path: "adverts/" + link.id };
  switch (action.type) {
    case "CONTENT": {
      requireAction(
        action.content.sku === link.sku &&
          action.content.categoryId === String(row.category_id),
      );
      const draft = createBody(
        { ...action.content, price: seen.price },
        profile,
        link.externalId,
        1,
      );
      const body = {
        ...base,
        title: draft.title,
        description: draft.description,
        images: draft.images,
        attributes: draft.attributes,
        price: row.price,
      };
      return { ...update, body };
    }
    case "PRICE":
      if (same(seen.price, action.price)) return null;
      requireAction(same(seen.price, action.observed), "PRICE_CONFLICT");
      return { ...update, body: { ...base, price: olxPrice(action.price) } };
    case "QUANTITY":
      requireAction(
        units(action.quantity) &&
          seen.quantity !== null &&
          row.ad_delivery?.delivery_package_ids?.length > 0 &&
          seen.version === action.ifVersion,
      );
      if (action.quantity === seen.quantity) return null;
      if (action.quantity > seen.quantity)
        requireAction(
          (await allowIncrease?.({
            offerId: link.id,
            from: seen.quantity,
            to: action.quantity,
            version: seen.version,
          })) === true,
        );
      return {
        ...update,
        body: { ...base, price: row.price, quantity: action.quantity },
      };
    default:
      throw new MarketplaceError("UNSUPPORTED");
  }
}
