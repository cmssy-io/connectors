// @ts-check
import { digest } from "../../channel-connector/src/config.mjs";
import { discoveryOffer } from "./discovery-offer.mjs";
import { identifier, OlxError } from "./olx.mjs";

const PAGE = `query ApprovedCatalogPage($accountId: ID!, $source: SaleSourceInput!,
    $assignmentRevision: Int!, $page: Int!, $setId: ID, $approvalFingerprint: String) {
  listing {
    approvedCatalogPage(accountId: $accountId, source: $source,
      assignmentRevision: $assignmentRevision, page: $page, setId: $setId,
      approvalFingerprint: $approvalFingerprint) {
      accountId setId assignmentRevision page pageCount total
      links { namespace externalOfferId listingId mark }
    }
  }
}`;

export async function approvedPage(cmssy, input) {
  const data = await cmssy.execute(PAGE, input);
  return data?.listing?.approvedCatalogPage;
}

const MAX_PAGES = 500;
const MAX_LINKS = 500;
const MAX_TOTAL = 250000;
const HEX24 = /^[a-f0-9]{24}$/;
const HEX64 = /^[a-f0-9]{64}$/;

// Errors never carry page, row or SKU data.
function check(condition) {
  if (!condition) throw new OlxError("Approved catalog changed or unavailable");
}

const count = (value, min = 0, max = Number.MAX_SAFE_INTEGER) =>
  Number.isSafeInteger(value) && value >= min && value <= max;

const plain = (value) =>
  value !== null && typeof value === "object" && !Array.isArray(value);

function offerId(value) {
  try {
    return typeof value === "string" && identifier(value) === value;
  } catch {
    return false;
  }
}

function validScope({ config, sellerId, assignmentRevision }) {
  check(
    plain(config) &&
      [config.workspaceId, config.integrationId, config.accountId].every(
        (id) => typeof id === "string" && HEX24.test(id),
      ) &&
      offerId(sellerId) &&
      count(assignmentRevision, 1),
  );
}

function validSku(sku) {
  return (
    typeof sku === "string" &&
    sku.length > 0 &&
    sku.length <= 256 &&
    sku === sku.trim() &&
    sku === sku.normalize("NFC") &&
    !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(sku)
  );
}

// The operator pins a SKU per offer. A gap stays null and is never guessed.
function pinned(skuMap, externalOfferId) {
  const sku = skuMap.lookup(externalOfferId);
  check(sku === null || validSku(sku));
  return sku;
}

function validLink(link) {
  check(
    plain(link) &&
      link.namespace === "adverts" &&
      offerId(link.externalOfferId) &&
      typeof link.listingId === "string" &&
      HEX24.test(link.listingId) &&
      typeof link.mark === "string" &&
      HEX64.test(link.mark),
  );
}

/**
 * Read one immutable approved set page by page. No write, approval or
 * truncation: any inconsistency rejects the whole read.
 */
export async function readApprovedCatalog({
  config,
  sellerId,
  assignmentRevision,
  readPage,
  skuMap,
  expectedSetId = null,
}) {
  validScope({ config, sellerId, assignmentRevision });
  check(typeof readPage === "function" && typeof skuMap?.lookup === "function");
  const { accountId } = config;
  const links = [];
  const seen = new Set();
  let setId = expectedSetId;
  let pageCount = null;
  let total = null;

  for (let page = 0; pageCount === null || page < pageCount; page++) {
    const raw = await readPage({ accountId, assignmentRevision, page, setId });
    check(
      plain(raw) &&
        typeof raw.setId === "string" &&
        HEX24.test(raw.setId) &&
        (setId === null || raw.setId === setId) &&
        raw.accountId === accountId &&
        raw.assignmentRevision === assignmentRevision &&
        raw.page === page &&
        count(raw.pageCount, 1, MAX_PAGES) &&
        (pageCount === null || raw.pageCount === pageCount) &&
        count(raw.total, 0, MAX_TOTAL) &&
        (total === null || raw.total === total) &&
        Array.isArray(raw.links) &&
        raw.links.length <= MAX_LINKS,
    );
    setId = raw.setId;
    pageCount = raw.pageCount;
    total = raw.total;
    for (const link of raw.links) {
      validLink(link);
      // A listing may carry several offers. An offer belongs to one listing.
      check(!seen.has(link.externalOfferId));
      seen.add(link.externalOfferId);
      links.push({
        namespace: link.namespace,
        externalOfferId: link.externalOfferId,
        listingId: link.listingId,
        sku: pinned(skuMap, link.externalOfferId),
        mark: link.mark,
      });
    }
    check(links.length <= total);
  }
  check(links.length === total);
  return { setId, links };
}

/**
 * Rebuild the previewExistingBatch input from a live OLX row and one returned
 * link. The mark must match what Cmssy approved. SKU never comes from the row.
 */
export function verifiedTarget({
  config,
  sellerId,
  assignmentRevision,
  link,
  row,
  observedAt,
}) {
  validScope({ config, sellerId, assignmentRevision });
  validLink(link);
  check(validSku(link.sku));
  const offer = discoveryOffer(row, observedAt);
  check(
    offer.externalOfferId === link.externalOfferId &&
      offer.state === "ACTIVE" &&
      digest([
        offer.fingerprint,
        offer.state,
        link.sku,
        offer.categoryId,
        offer.quantity,
        offer.price?.amountMinor ?? null,
        offer.price?.currency ?? null,
      ]) === link.mark,
  );
  return {
    workspaceId: config.workspaceId,
    integrationId: config.integrationId,
    accountId: config.accountId,
    sellerId,
    assignmentRevision,
    listingId: link.listingId,
    externalOfferId: link.externalOfferId,
    sku: link.sku,
    fingerprint: offer.fingerprint,
  };
}
