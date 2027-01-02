// @ts-check
import { digest } from "../../channel-connector/src/config.mjs";
import { creationTime } from "../../channel-connector/src/marketplace.mjs";
import { OlxError, identifier } from "./olx.mjs";
import { SaleChangedError } from "../../channel-connector/src/index.mjs";
import { consumeFeed, feedId } from "./feed.mjs";

const amount = (n) => Number.isSafeInteger(n) && n > 0 && n <= 2147483647;
export class NeedsReview extends OlxError {}
function check(ok) {
  if (!ok) throw new NeedsReview("Unverified OLX order");
}

export async function readOrder(partner, id) {
  check(typeof id === "string" && feedId.test(id));
  id = id.toLowerCase();
  const body = await partner.request("GET", "orders/" + id);
  const row = body?.data ?? body;
  check(
    typeof row?.id === "string" &&
      row.id.toLowerCase() === id &&
      typeof row.status === "string" &&
      /^[A-Z_]{1,60}$/.test(row.status) &&
      creationTime(row.created_at) &&
      creationTime(row.updated_at) &&
      Date.parse(row.updated_at) >= Date.parse(row.created_at),
  );
  // Discard invoice, address, tracking and contact data before returning to the worker.
  return {
    id,
    status: row.status,
    blocked: Boolean(row.block_reason),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    labelAvailable: row.shipment?.label_available === true,
    total: row.cost?.total,
    currency: row.cost?.currency,
    items: Array.isArray(row.items)
      ? row.items.map((i) => ({
          advertId: identifier(i.ad_id),
          title: i.title,
          quantity: i.quantity,
          price: i.price?.value,
          currency: i.price?.currency,
        }))
      : [],
  };
}

// Keep the monetary convention and allowed order states explicit until verified in Poland.
export function saleForOrder(order, partner, binding, policy) {
  check(
    policy?.prices === "unit-grosz" &&
      policy.importStatuses.includes(order.status) &&
      !order.blocked &&
      order.status !== "PAYOUT_BLOCKED" &&
      !/CANCEL|REJECT|REFUND|RETURN/.test(order.status),
  );
  check(
    order.currency === "PLN" && amount(order.total) && order.items.length > 0,
  );
  const unique = new Set();
  const lines = order.items
    .map((item) => {
      const link = binding(item.advertId);
      check(
        link?.sku &&
          link.id === item.advertId &&
          !unique.has(link.id) &&
          item.currency === "PLN" &&
          typeof item.title === "string" &&
          item.title.trim() &&
          amount(item.price) &&
          amount(item.quantity),
      );
      unique.add(link.id);
      const taxRate = policy.vatBySku.get(link.sku);
      const total = item.price * item.quantity;
      check(
        Number.isInteger(taxRate) &&
          taxRate >= 0 &&
          taxRate <= 100 &&
          amount(total),
      );
      return {
        id: link.id,
        name: item.title,
        sku: link.sku,
        quantity: item.quantity,
        unitPrice: item.price,
        total,
        discount: 0,
        taxRate,
        tax: Math.round((total * taxRate) / (100 + taxRate)),
        offer: { namespace: "adverts", externalOfferId: link.id },
      };
    })
    .sort((a, b) => a.id.localeCompare(b.id));
  const subtotal = lines.reduce((n, l) => n + l.total, 0);
  // A difference can be delivery, protection or a discount. Do not book it as freight.
  check(subtotal === order.total);
  const tax = lines.reduce((n, l) => n + l.tax, 0);
  const { marketplace, account } = partner.identity();
  return {
    source: { marketplace, account },
    saleId: order.id,
    soldAt: new Date(order.createdAt).toISOString(),
    soldAtPrecision: creationTime(order.createdAt).exact
      ? "MILLISECOND"
      : "SECOND",
    currency: "PLN",
    pricesIncludeTax: true,
    taxRounding: "PER_LINE",
    lines,
    totals: { subtotal, discount: 0, shipping: 0, tax, total: subtotal },
  };
}

export async function syncOrders({
  partner,
  journal,
  connector,
  since = undefined,
  policy,
  maxPages = 50,
  importSnapshot,
  retryId = undefined,
}) {
  await connector.verifyAccount();
  async function handle(rawId) {
    const id = rawId.toLowerCase();
    const order = await readOrder(partner, id);
    const key = "order:" + id;
    const previous = journal.get(key);
    if (
      previous &&
      Date.parse(order.updatedAt) < Date.parse(previous.updatedAt)
    )
      throw new OlxError("Stale OLX order");
    if (
      previous?.stage === "ACKNOWLEDGED" &&
      previous.status === order.status &&
      previous.updatedAt === order.updatedAt &&
      !order.blocked
    )
      return;
    const receipt = {
      status: order.status,
      updatedAt: order.updatedAt,
      labelAvailable: order.labelAvailable,
    };
    const review = (reason) =>
      journal.put(key, {
        ...receipt,
        stage: "REVIEW",
        reason,
        snapshot: digest(order),
      });
    if (
      order.blocked ||
      !policy.importStatuses.includes(order.status) ||
      /CANCEL|REJECT|REFUND|RETURN|BLOCKED/.test(order.status)
    ) {
      review("STATUS");
      return;
    }
    let sale;
    try {
      sale = await importSnapshot(order);
    } catch (error) {
      if (error instanceof SaleChangedError) return review("SALE_CHANGED");
      if (!(error instanceof NeedsReview)) throw error;
      review("CHECK_AMOUNT_OR_MAPPING");
      return;
    }
    const matched =
      sale.status === "IMPORTED" &&
      !sale.blocked &&
      sale.orderId &&
      sale.offers.length === order.items.length &&
      sale.offers.every((v) => v === "MATCHED");
    if (!matched) review("CHECK_ATTRIBUTION");
    else journal.put(key, { ...receipt, stage: "IMPORTED" });
  }
  if (retryId !== undefined) {
    if (journal.get("order:" + retryId)?.stage !== "REVIEW")
      throw new OlxError("No order to retry");
    await handle(retryId);
    return journal.get("order:" + retryId);
  }
  return consumeFeed({
    kind: "orders",
    since,
    journal,
    maxPages,
    get: (path) => partner.request("GET", path),
    handle,
  });
}
