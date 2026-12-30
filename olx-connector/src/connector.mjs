// @ts-check
import { readOrder } from "./orders.mjs";
import { consumeFeed } from "./feed.mjs";
import { createCommerceApi } from "@cmssy/core/commerce";
import {
  createConnector,
  DECLARATION,
  readConfig,
} from "../../channel-connector/src/index.mjs";
import { createOlxReader, OlxError } from "./olx.mjs";

// A fixed snapshot keeps a second enumeration independent of remote ordering.
export function snapshotAdapter(identity, rows) {
  const offers = structuredClone(rows);
  return {
    identity: () => ({ ...identity }),
    async offers({ after = null, limit = 100 } = {}) {
      const offset = after === null ? 0 : Number(after);
      if (
        !Number.isSafeInteger(offset) ||
        offset < 0 ||
        !Number.isInteger(limit) ||
        limit < 1 ||
        limit > 100
      )
        throw new OlxError("Invalid snapshot page");
      const items = structuredClone(offers.slice(offset, offset + limit));
      const next = offset + items.length;
      return { items, next: next < offers.length ? String(next) : null };
    },
  };
}

export async function inspect(env, preview, transport = fetch, orders = false) {
  const config = readConfig(env);
  const reader = createOlxReader({
    token: env.OLX_ACCESS_TOKEN,
    sellerId: env.OLX_SELLER_ID,
    transport,
  });
  await reader.verifySeller();
  const cmssy = createCommerceApi({
    apiUrl: config.apiUrl,
    token: config.token,
    retry: false,
    fetch: (url, init) => transport(url, { ...init, redirect: "error" }),
  });
  const connector = createConnector({
    cmssy,
    config,
    marketplace: reader,
    journal: undefined,
    faults: undefined,
  });
  await connector.verifyAccount();
  const caps = await cmssy.listings.effectiveCapabilities({
    accountId: config.accountId,
  });
  if (caps?.contractVersion !== DECLARATION.contractVersion)
    throw new OlxError("Incompatible Cmssy listing contract");
  if (orders) {
    const counts = new Map();
    const progress = await consumeFeed({
      kind: "orders",
      since: env.OLX_SINCE,
      maxPages: 1,
      journal: { get: () => null, put: () => {} },
      get: (path) => reader.request("GET", path),
      handle: async (id) => {
        const row = await readOrder(reader, id);
        counts.set(row.status, 1 + (counts.get(row.status) ?? 0));
      },
    });
    return { ...progress, statuses: Object.fromEntries(counts) };
  }
  if (!preview)
    return {
      sellerVerified: true,
      accountVerified: true,
      contractVersion: caps.contractVersion,
    };
  const first = await reader.scan();
  const second = await reader.scan();
  if (JSON.stringify(first) !== JSON.stringify(second))
    throw new OlxError("OLX catalog changed during preview");
  const { offers, skipped } = second;
  return {
    active: offers.length,
    skipped,
    withoutFixedPrice: offers.filter((o) => !o.price).length,
    sample: offers.slice(0, 10).map(({ id, price }) => ({ id, price })),
  };
}
