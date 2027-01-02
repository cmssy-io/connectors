// @ts-check
import { digest } from "../../channel-connector/src/config.mjs";
import { editable } from "./adverts.mjs";
import { hasPendingWrite } from "./handoff.mjs";
import { fixedPrice, identifier, isInactive, OlxError } from "./olx.mjs";

const MAX_ROWS = 250_000;
const PAGE_SIZE = 50;
const positive = (n) => Number.isSafeInteger(n) && n > 0;
const text = (value) =>
  typeof value === "string" && value.length > 0 && value.trim() === value;
const axes = ["x", "y", "z"];

function requireValid(value) {
  if (!value) throw new OlxError("Invalid or changed OLX delivery preview");
}

// Compare packed measurements in the provider's axes and units. Do not mix
// sizes or combine the largest dimensions of different carriers.
function constraints(settings, packageIds) {
  const ranges = settings?.price?.currency_constraint;
  requireValid(
    Array.isArray(settings?.categories) &&
      Array.isArray(settings.shipping) &&
      Array.isArray(ranges),
  );
  const prices = ranges.filter((p) => p?.currency === "PLN");
  const price = prices[0];
  requireValid(
    prices.length === 1 &&
      Number.isSafeInteger(price.min) &&
      price.min >= 0 &&
      positive(price.max) &&
      price.min <= price.max,
  );
  const categories = new Set(settings.categories.map(identifier));
  const options = new Map();
  const wanted = new Set(packageIds);
  for (const carrier of settings.shipping) {
    requireValid(Array.isArray(carrier?.parcel_options));
    for (const parcel of carrier.parcel_options) {
      if (!wanted.has(parcel?.id)) continue;
      requireValid(
        !options.has(parcel.id) &&
          text(carrier.id) &&
          text(parcel.label) &&
          positive(parcel.weight) &&
          axes.every((k) => positive(parcel.dimension?.[k])),
      );
      options.set(parcel.id, { ...parcel, carrierId: carrier.id });
    }
  }
  const packages = packageIds.map((id) => options.get(id));
  requireValid(
    options.size === wanted.size &&
      new Set(packages.map((p) => p.label)).size === 1,
  );
  // Ignore JSON key order, carrier ordering, logos and unrelated options.
  const pin = digest([
    [...categories].sort(),
    price.min,
    price.max,
    packages.map((p) => [
      p.id,
      p.carrierId,
      p.group,
      p.label,
      p.weight,
      ...axes.map((k) => p.dimension[k]),
    ]),
  ]);
  return { categories, price, packages, pin };
}

function classify(row, item, rules) {
  if (row.status !== "active")
    return isInactive(row.status) ? "INACTIVE" : "REVIEW";
  const { link, weight, dimension } = item;
  if (
    digest(row.external_id ?? null) !== link.reference ||
    digest(editable(row)) !== link.content
  )
    return "REVIEW";
  if (row.ad_delivery != null) {
    const ids = row.ad_delivery.delivery_package_ids;
    if (!Array.isArray(ids) || !ids.every(text)) return "REVIEW";
    if (ids.length) return "ALREADY_ENABLED";
  }
  if (row.delivery_change_allowed === false) return "CHANGE_BLOCKED";
  if (row.delivery_change_allowed !== true) return "REVIEW";
  if (!rules.categories.has(identifier(row.category_id))) return "CATEGORY";
  const price = fixedPrice(row.price);
  if (
    !price ||
    price.amountMinor < rules.price.min ||
    price.amountMinor > rules.price.max
  )
    return "PRICE";
  if (!positive(weight) || rules.packages.some((p) => p.weight < weight))
    return "WEIGHT";
  if (
    axes.some(
      (k) =>
        !positive(dimension?.[k]) ||
        rules.packages.some((p) => p.dimension[k] < dimension[k]),
    )
  )
    return "DIMENSIONS";
  return "MATCH";
}

// An approval is scoped to the seller, workspace and installed connection.
// Re-check it at completion because normal commands may run between pages.
export async function previewDelivery(
  { partner, journal, handoff, serialize },
  input,
) {
  const { assignmentRevision, parcels, priceUnit, packageIds } = input ?? {};
  requireValid(
    positive(assignmentRevision) &&
      priceUnit === "grosz" &&
      Array.isArray(parcels) &&
      parcels.length &&
      parcels.length <= MAX_ROWS &&
      Array.isArray(packageIds) &&
      packageIds.length &&
      packageIds.every(text) &&
      new Set(packageIds).size === packageIds.length,
  );
  const ids = [...packageIds];
  const selection = new Map();
  function current(id, approval) {
    const link = journal.get("advert:" + id);
    requireValid(
      text(approval) &&
        link?.approval === approval &&
        link.id === id &&
        link.assignmentRevision === assignmentRevision &&
        !hasPendingWrite(journal, id),
    );
    return link;
  }
  for (const parcel of parcels) {
    const id = identifier(parcel?.externalOfferId);
    requireValid(parcel.externalOfferId === id && !selection.has(id));
    const link = current(id, parcel.approval);
    const { x, y, z } = parcel.dimension ?? {};
    selection.set(id, {
      link: { ...link },
      weight: parcel.weight,
      dimension: { x, y, z },
    });
  }
  const total = selection.size;
  const assigned = () => handoff.assigned(assignmentRevision);
  const read = async (path) => {
    await assigned();
    const result = await partner.request("GET", path, undefined, assigned);
    await assigned();
    return result;
  };
  const settings = await read("delivery/settings");
  const rules = constraints(settings, ids);
  const codes = new Map();
  const seen = new Set();
  let finished = false;

  async function nextPage() {
    requireValid(!finished);
    const limit = Math.min(PAGE_SIZE, MAX_ROWS + 1 - seen.size);
    const { data } =
      (await read("adverts?offset=" + seen.size + "&limit=" + limit)) ?? {};
    requireValid(
      Array.isArray(data) &&
        data.length <= limit &&
        seen.size + data.length <= MAX_ROWS,
    );
    // Keep progress unchanged on a failed page, including a rate-limited final check.
    const page = new Set();
    const batch = new Map();
    for (const row of data) {
      const id = identifier(row?.id);
      requireValid(!seen.has(id) && !page.has(id) && text(row.status));
      page.add(id);
      const item = selection.get(id);
      if (item) batch.set(id, classify(row, item, rules));
    }
    if (page.size && codes.size + batch.size < total) {
      for (const id of page) seen.add(id);
      for (const [id, code] of batch) codes.set(id, code);
      return { done: false, checked: codes.size, total };
    }
    requireValid(
      constraints(await read("delivery/settings"), ids).pin === rules.pin,
    );
    const counts = {};
    const items = [];
    for (const [externalOfferId, item] of selection) {
      const link = current(externalOfferId, item.link.approval);
      requireValid(link.content === item.link.content);
      const code =
        batch.get(externalOfferId) ?? codes.get(externalOfferId) ?? "NOT_FOUND";
      counts[code] = (counts[code] ?? 0) + 1;
      items.push({ externalOfferId, code });
    }
    finished = true;
    return {
      done: true,
      checked: codes.size + batch.size,
      total,
      costMinor: null,
      counts,
      items,
    };
  }
  // A queued double click must not retry a throttled page automatically.
  const advance = serialize(nextPage);
  let pending;
  return {
    nextPage() {
      pending ??= advance().finally(() => {
        pending = undefined;
      });
      return pending;
    },
  };
}
