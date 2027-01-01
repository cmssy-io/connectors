// Discovery transport over the SDK's custom-operation escape hatch. Only this
// file knows the three operations. No retries: the caller owns repetition.
const WORK = "accountId scanId pass nextSequence cursor status sessionRemaining retryAt consentExpiresAt";

const WORK_QUERY = `query DiscoveryWork($source: SaleSourceInput!) { listing { discoveryWork(source: $source) { ${WORK} } } }`;

const SUBMIT_PAGE = `
  mutation SubmitDiscoveryPage($scanId: ID!, $pass: Int!, $sequence: Int!, $cursor: String,
    $nextCursor: String, $declaredTotal: Int, $final: Boolean!, $offers: [ListingDiscoveryOfferInput!]!) {
    listing {
      submitDiscoveryPage(scanId: $scanId, pass: $pass, sequence: $sequence, cursor: $cursor,
        nextCursor: $nextCursor, declaredTotal: $declaredTotal, final: $final, offers: $offers) { ${WORK} }
    }
  }`;

const DEFER = `
  mutation DeferDiscovery($scanId: ID!, $retryAt: DateTime!) {
    listing { deferDiscovery(scanId: $scanId, retryAt: $retryAt) { ${WORK} } }
  }`;

const isObject = (value) => typeof value === "object" && value !== null && !Array.isArray(value);

/** Pull `listing[name]` out of a response, rejecting any other shape. */
function envelope(data, name) {
  const listing = data?.listing;
  if (!isObject(listing) || !(name in listing))
    throw new TypeError(`discovery: malformed ${name} response`);
  return listing[name];
}

function workOf(value, name) {
  if (!isObject(value) || typeof value.scanId !== "string" || typeof value.accountId !== "string")
    throw new TypeError(`discovery: malformed ${name} work`);
  return value;
}

export function discoveryPort(cmssy) {
  if (typeof cmssy?.execute !== "function")
    throw new TypeError("discovery: cmssy.execute is required");
  return {
    async work({ marketplace, account }) {
      const value = envelope(await cmssy.execute(WORK_QUERY, {source: { marketplace, account }}), "discoveryWork");
      return value === null ? null : workOf(value, "discoveryWork");
    },
    async submit(page) {
      if (!isObject(page)) throw new TypeError("discovery: page must be an object");
      const { scanId, pass, sequence, cursor, nextCursor, declaredTotal, final, offers } = page;
      const data = await cmssy.execute(SUBMIT_PAGE, {
        scanId, pass, sequence, cursor, nextCursor, declaredTotal, final, offers,
      });
      return workOf(envelope(data, "submitDiscoveryPage"), "submitDiscoveryPage");
    },
    async defer(scanId, retryAt) {
      const data = await cmssy.execute(DEFER, { scanId, retryAt });
      return workOf(envelope(data, "deferDiscovery"), "deferDiscovery");
    },
  };
}
