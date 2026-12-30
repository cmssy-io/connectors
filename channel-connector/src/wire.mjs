// SDK 20.11 accepts custom operations. Its built-in report does not yet
// forward creation evidence. Keep that path unchanged for ordinary reports.
const CREATED_OFFER_REPORT = `
  mutation ReportCreatedOffer($accountId: ID!, $commandId: ID!, $assignmentRevision: Int!,
    $listingRevision: Int!, $contractVersion: Int!, $leaseToken: String!, $outcome: String!,
    $namespace: String!, $externalOfferId: String!, $offerCreatedAt: String!,
    $observedPrice: ListingImportPriceInput) {
    listing {
      reportCommand(accountId: $accountId, commandId: $commandId, assignmentRevision: $assignmentRevision,
        listingRevision: $listingRevision, contractVersion: $contractVersion, leaseToken: $leaseToken,
        outcome: $outcome, namespace: $namespace, externalOfferId: $externalOfferId,
        offerCreatedAt: $offerCreatedAt, observedPrice: $observedPrice) {
        commandId accountId listingId status
      }
    }
  }`;

export function saleDocument(sale, { marketplace, account, namespace }) {
  const total = sale.unitPrice * sale.quantity;
  const tax = Math.round((total * sale.taxRate) / (100 + sale.taxRate));
  return {
    source: { marketplace, account },
    saleId: sale.id,
    soldAt: sale.soldAt,
    soldAtPrecision: "MILLISECOND",
    currency: sale.currency,
    pricesIncludeTax: true,
    taxRounding: "PER_LINE",
    lines: [
      {
        id: sale.id + "-1",
        name: sale.title,
        ...(sale.sku && { sku: sale.sku }),
        quantity: sale.quantity,
        unitPrice: sale.unitPrice,
        discount: 0,
        total,
        tax,
        taxRate: sale.taxRate,
        offer: { namespace, externalOfferId: sale.offerId },
      },
    ],
    totals: { subtotal: total, discount: 0, shipping: 0, tax, total },
  };
}

export function matchesClaim(accountId, command, current) {
  return current?.accountId === accountId && current.status === "CLAIMED" &&
    current.attempt === command.attempt + 1 &&
    ["commandId", "listingId", "operation", "contractVersion", "assignmentRevision", "listingRevision"]
      .every((field) => current[field] === command[field]);
}

export async function reportCommand(cmssy, accountId, { command, leaseToken, report }) {
  const input = {
    accountId,
    commandId: command.commandId,
    assignmentRevision: command.assignmentRevision,
    listingRevision: command.listingRevision,
    contractVersion: command.contractVersion,
    leaseToken,
    ...report,
  };
  return input.offerCreatedAt && cmssy.execute
    ? (await cmssy.execute(CREATED_OFFER_REPORT, input)).listing.reportCommand
    : cmssy.listings.reportCommand(input);
}

export function refusal(error, payload) {
  if (error.code === "RATE_LIMITED")
    return {
      outcome: "REJECTED",
      errorCode: "RATE_LIMITED",
      retryAfterSeconds: Math.min(86_400, Math.max(1, error.retryAfterSeconds ?? 60)),
    };
  if (
    error.code === "INVALID_FIELD" &&
    payload.values?.some((value) => value.fieldId === error.field)
  )
    return { outcome: "REJECTED", errorCode: "INVALID_FIELD", field: error.field };
  return { outcome: "REJECTED", errorCode: "REJECTED" };
}

export function claimPayload(command, data) {
  const valid = data?.usable === true && data.operation === command.operation &&
    data.contractVersion === command.contractVersion;
  return valid ? { ...data.fields, ...data.offer, price: data.price, stock: data.stock } : null;
}
