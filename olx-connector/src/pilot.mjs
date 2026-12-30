// @ts-check
import { createConnector } from "../../channel-connector/src/index.mjs";
import { digest } from "../../channel-connector/src/config.mjs";
import { createMarketplace } from "./marketplace.mjs";
import { readOrder, saleForOrder, syncOrders } from "./orders.mjs";
import { consumeFeed } from "./feed.mjs";
import { OlxError } from "./olx.mjs";

export function createPilot({
  partner,
  config,
  cmssy,
  journal,
  profile,
  available,
  clock = () => new Date(),
  policy,
  approveIncrease,
}) {
  const identity = partner.identity();
  const scope = digest([
    config.apiUrl,
    config.workspaceId,
    config.integrationId,
    config.accountId,
    identity,
  ]);
  if (journal.get("owner") && journal.get("owner") !== scope)
    throw new OlxError("Foreign OLX journal");
  journal.put("owner", scope);
  let reconciledAt = null;
  const reviewed = () =>
    journal.entries().filter(([key]) => key.startsWith("order:"));
  const reconciled = () => {
    if (reconciledAt === null) return false;
    const age = clock().getTime() - reconciledAt;
    return (
      age >= 0 &&
      age < 60000 &&
      reviewed().every(([, v]) => v.stage === "IMPORTED")
    );
  };
  const market = createMarketplace({
    partner,
    journal,
    profile: { ...profile, scope },
    available,
    clock,
    reconciled,
    allowIncrease: (info) => reconciled() && approveIncrease?.(info),
  });
  const marketplace = {
    ...market,
    sale: (id) => readOrder(partner, id),
    documentForSale: (order) =>
      saleForOrder(order, partner, market.binding, policy),
    sales: async () => {
      if (!reconciled()) throw new OlxError("OLX orders need reconciliation");
      return reviewed().map(([key]) => ({ id: key.slice(6) }));
    },
  };
  const engine = createConnector({
    faults: undefined,
    marketplace,
    cmssy,
    journal,
    clock,
    config,
  });
  const connector = {
    ...engine,
    async observeStock(input) {
      const row = await market.offer(input.externalOfferId);
      if (row?.quantity == null) throw new OlxError("OLX stock not observable");
      return engine.observeStock(input);
    },
  };
  const importSnapshot = (order) =>
    createConnector({
      faults: undefined,
      cmssy,
      journal,
      config,
      clock,
      marketplace: { ...marketplace, sale: async () => order },
    }).importSale(order.id);
  async function orders(since, maxPages = 50) {
    reconciledAt = null;
    const started = clock().getTime();
    const run = await syncOrders({
      partner,
      journal,
      connector,
      since,
      policy,
      maxPages,
      importSnapshot,
    });
    if (!run.hasMore) reconciledAt = started;
    return {
      ...run,
      review: reviewed().filter(([, v]) => v.stage === "REVIEW").length,
    };
  }
  async function cycle(since) {
    await partner.verifySeller();
    const sales = await orders(since);
    if (!reconciled()) return { sales, paused: true };
    const changes = await consumeFeed({
      kind: "adverts",
      since,
      journal,
      get: (path) => partner.request("GET", path),
      handle: async (id) => {
        if (!market.binding(id)) return;
        const row = await market.offer(id);
        journal.put("seen:" + id, {
          state: row.state,
          price: row.price,
          quantity: row.quantity,
          version: row.version,
        });
      },
    });
    if (changes.hasMore) return { sales, changes, paused: true };
    const commands = await connector.sync();
    return { sales, changes, commands, paused: false };
  }
  async function retryOrder(retryId) {
    reconciledAt = null;
    return syncOrders({
      partner,
      journal,
      connector,
      policy,
      retryId,
      importSnapshot,
    });
  }
  let tail = Promise.resolve();
  const serialize =
    (fn) =>
    (...args) => {
      const run = tail.then(() => fn(...args));
      tail = run.catch(() => {});
      return run;
    };
  return {
    connector,
    marketplace,
    cycle: serialize(cycle),
    orders: serialize(orders),
    retryOrder: serialize(retryOrder),
  };
}
