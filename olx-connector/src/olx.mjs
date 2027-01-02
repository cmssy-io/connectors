// @ts-check
const API = "https://www.olx.pl/api/partner/";
const PAGE_SIZE = 50;
const MAX_ADVERTS = 20_000;

const INACTIVE = new Set([
  "new",
  "limited",
  "removed_by_user",
  "outdated",
  "unconfirmed",
  "unpaid",
  "moderated",
  "blocked",
  "disabled",
  "removed_by_moderator",
]);
export const isInactive = (status) => INACTIVE.has(status);

export class OlxError extends Error {}
export class OlxAdvertMissing extends OlxError {}

export class OlxRateLimit extends OlxError {
  constructor(retryAfter) {
    super("OLX HTTP 429 rate limited");
    this.retryAfter =
      typeof retryAfter === "string" &&
      (/^\d{1,10}$/.test(retryAfter) ||
        /^[A-Za-z]{3}, \d\d [A-Za-z]{3} \d{4} \d\d:\d\d:\d\d GMT$/.test(
          retryAfter,
        ))
        ? retryAfter
        : null;
  }
}

export function identifier(value) {
  if (
    !["string", "number"].includes(typeof value) ||
    !/^[1-9]\d*$/.test(String(value)) ||
    !Number.isSafeInteger(Number(value))
  )
    throw new OlxError("Invalid OLX identifier");
  return String(value);
}

export function fixedPrice(price) {
  if (
    !price ||
    price.currency !== "PLN" ||
    price.trade !== false ||
    price.budget !== false ||
    price.negotiable !== false
  )
    return null;
  if (typeof price.value !== "number" && typeof price.value !== "string")
    return null;
  const match = /^(0|[1-9]\d{0,7})(?:\.(\d{1,2}))?$/.exec(String(price.value));
  if (!match) return null;
  const amountMinor =
    Number(match[1]) * 100 + Number((match[2] ?? "").padEnd(2, "0"));
  return amountMinor > 0 && amountMinor <= 2147483647
    ? { amountMinor, currency: "PLN" }
    : null;
}

function readAdvert(row) {
  const id = identifier(row?.id);
  if (typeof row.status !== "string" || !row.status.trim())
    throw new OlxError("Missing OLX status");
  if (row.status !== "active") return { id };
  if (typeof row.title !== "string" || !row.title.trim())
    throw new OlxError("Missing OLX title");
  // An OLX external_id is not a trusted Cmssy SKU. Stock is not inferred from publication.
  return {
    id,
    offer: {
      id,
      title: row.title,
      state: "ACTIVE",
      price: fixedPrice(row.price),
    },
  };
}

export function createOlxReader(options) {
  return partner(options);
}

// A caller must supply a test transport for the write path until the pilot.
export function createPilotPartner(options) {
  if (typeof options.transport !== "function" || options.transport === fetch)
    throw new OlxError("Use the offline OLX transport");
  return partner(options, true);
}

function partner(
  { token, sellerId, transport = fetch, conditionalTransport = undefined },
  pilot = false,
) {
  // Synthetic compare-and-apply, never a header or field on the OLX wire.
  const conditional =
    pilot &&
    typeof conditionalTransport === "function" &&
    conditionalTransport !== fetch;
  const account = identifier(sellerId);
  if (typeof token !== "string" || !/^[\x21-\x7e]+$/.test(token))
    throw new OlxError("Set OLX_ACCESS_TOKEN");

  async function get(
    path,
    method = "GET",
    body = undefined,
    expected = undefined,
  ) {
    if (
      !/^(users\/me|delivery\/settings|adverts(?:\/[1-9]\d*(?:\/commands)?)?|orders\/[a-f0-9-]+|status\/(?:orders|adverts))(?:\?[^#]*)?$/.test(
        path,
      )
    )
      throw new OlxError("Unexpected OLX resource");
    if (
      method !== "GET" &&
      (!pilot ||
        !["POST", "PUT"].includes(method) ||
        !path.startsWith("adverts"))
    )
      throw new OlxError("OLX write disabled");

    try {
      const origin = pilot ? "https://olx.invalid/api/partner/" : API;
      const send =
        expected === undefined
          ? transport
          : (url, init) => {
              if (!conditional)
                throw new OlxError("Conditional OLX write unavailable");
              return conditionalTransport(url, init, expected);
            };
      const response = await send(origin + path, {
        method,
        ...(body && { body: JSON.stringify(body) }),
        redirect: "error",
        signal: AbortSignal.timeout(12_000),
        headers: {
          ...(body && { "Content-Type": "application/json" }),
          Authorization: "Bearer " + token,
          Version: "2.0",
          Accept: "application/json",
        },
      });
      if (method === "POST" && path.endsWith("/commands")) {
        if (response.status === 204) return null;
        if (response.ok)
          throw new OlxError("Unexpected OLX command acknowledgement");
      }
      if (
        response.status !== 200 &&
        !(method === "POST" && response.status === 201)
      ) {
        if (
          method === "GET" &&
          response.status === 404 &&
          /^adverts\/[1-9]\d*$/.test(path)
        )
          throw new OlxAdvertMissing("OLX HTTP 404 read failed");
        if (response.status === 429)
          throw new OlxRateLimit(response.headers.get("retry-after"));
        const message = {
          401: "authorization required",
          403: "access denied",
        }[response.status];
        throw new OlxError(
          "OLX HTTP " + response.status + " " + (message ?? "read failed"),
        );
      }
      return await response.json();
    } catch (error) {
      if (error instanceof OlxError) throw error;
      throw new OlxError("OLX unavailable or invalid JSON");
    }
  }

  async function verifySeller() {
    const profile = await get("users/me");
    const id = identifier(profile?.data?.id ?? profile?.id);
    if (
      id !== account ||
      (profile?.id != null && identifier(profile.id) !== id)
    )
      throw new OlxError("OLX seller mismatch");
  }

  async function scan() {
    await verifySeller();
    const seen = new Set();
    const offers = [];
    for (let page = 0; page <= 400; page++) {
      const { data } =
        (await get("adverts?offset=" + seen.size + "&limit=" + PAGE_SIZE)) ??
        {};
      if (!Array.isArray(data) || data.length > PAGE_SIZE)
        throw new OlxError("Invalid OLX page");
      if (!data.length) {
        offers.sort((a, b) => Number(a.id) - Number(b.id));
        return { offers, skipped: seen.size - offers.length };
      }
      for (const row of data) {
        const { id, offer } = readAdvert(row);
        if (seen.has(id))
          throw new OlxError("Duplicate OLX advert during scan");
        seen.add(id);
        if (seen.size > MAX_ADVERTS)
          throw new OlxError("OLX catalog too large");
        if (offer) offers.push(offer);
      }
    }
    throw new OlxError("OLX page limit reached");
  }

  return {
    verifySeller,
    conditional,
    request: async (
      method,
      path,
      body = undefined,
      beforeSend = () => {},
      condition = undefined,
    ) => {
      await verifySeller();
      await beforeSend();
      // No yield between the synchronous stock check, journal and synthetic CAS.
      condition?.commit();
      return get(path, method, body, condition?.expected);
    },
    scan,
    identity: () => ({ marketplace: "olx", account, namespace: "adverts" }),
  };
}
