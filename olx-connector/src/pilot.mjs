// @ts-check
import { createConnector } from "../../channel-connector/src/index.mjs";
import { digest } from "../../channel-connector/src/config.mjs";
import { previewDelivery } from "./delivery.mjs";
import { createHandoff } from "./handoff.mjs";
import { createMarketplace } from "./marketplace.mjs";
import { NeedsReview, readOrder, saleForOrder, syncOrders } from "./orders.mjs";
import { consumeFeed } from "./feed.mjs";
import { OlxError } from "./olx.mjs";

const cycles = new WeakMap();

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
  visibilityEvidence = undefined,
  listingsOnly = false,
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
  const requireSales = () => {
    if (listingsOnly) throw new OlxError("OLX sales not enabled");
  };
  let reconciledAt = null;
  const reviewed = () =>
    journal.entries().filter(([key]) => key.startsWith("order:"));
  const reconciled = () => {
    if (reconciledAt === null) return false;
    const age = clock().getTime() - reconciledAt;
    return (
      age >= 0 &&
      age < 60000 &&
      reviewed().every(
        ([, v]) => v.stage === "IMPORTED" || v.stage === "ACKNOWLEDGED",
      )
    );
  };
  const handoff = createHandoff({
    config,
    partner,
    cmssy,
    journal,
    scope,
    clock,
  });
  const market = createMarketplace({
    assigned: handoff.assigned,
    visibilityEvidence: listingsOnly ? undefined : visibilityEvidence,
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
    superseded: async (revision) => {
      const current = await cmssy.listings.effectiveCapabilities({
        accountId: config.accountId,
      });
      return (
        Number.isSafeInteger(current?.assignmentRevision) &&
        current.assignmentRevision > revision
      );
    },
    sale: (id) => {
      requireSales();
      return readOrder(partner, id);
    },
    documentForSale: async (order, consent = undefined) => {
      requireSales();
      // Sales are authorized separately via sales.check and sales.import.
      const retired = new Map();
      for (const item of order.items ?? []) {
        const link = market.binding(item.advertId);
        if (
          link?.approval &&
          !(await handoff.assigned(link.assignmentRevision, {
            allowRetired: true,
          }))
        )
          retired.set(item.advertId, link.approval);
      }
      // Authorize one exact order and its historical links, never a new listing write.
      const key = "reviewed-sale:" + order.id;
      const snapshot = retired.size ? digest([order, [...retired]]) : null;
      if (snapshot && journal.get(key) !== snapshot) {
        const accepted =
          consent?.updatedAt === order.updatedAt &&
          consent.snapshot === journal.get("order:" + order.id)?.snapshot &&
          consent.snapshot === digest(order) &&
          [...retired].every(
            ([id, approval]) => consent.approvals?.[id] === approval,
          );
        if (!accepted) throw new NeedsReview("Review historical OLX mapping");
      }
      const document = saleForOrder(order, partner, market.binding, policy);
      if (snapshot && journal.get(key) !== snapshot) journal.put(key, snapshot);
      return document;
    },
    sales: async () => {
      if (!reconciled()) throw new OlxError("OLX orders need reconciliation");
      return reviewed()
        .filter(([, v]) => v.stage === "IMPORTED")
        .map(([key]) => ({ id: key.slice(6) }));
    },
  };
  const engine = createConnector({
    supportsPublish: !listingsOnly,
    faults: undefined,
    marketplace,
    cmssy,
    journal,
    clock,
    config,
  });
  const observer = createConnector({
    faults: undefined,
    cmssy,
    journal,
    clock,
    config,
    marketplace: {
      ...marketplace,
      async sales() {
        if (listingsOnly) return null;
        // Cover sales up to the first stock read before certifying that observation.
        await orders(undefined);
        return marketplace.sales();
      },
    },
  });
  const importSnapshot = (order, consent = undefined) =>
    createConnector({
      faults: undefined,
      cmssy,
      journal,
      config,
      clock,
      marketplace: {
        ...marketplace,
        sale: async () => order,
        documentForSale: (snapshot) =>
          marketplace.documentForSale(snapshot, consent),
      },
    }).importSale(order.id);
  async function orders(since, maxPages = 50) {
    requireSales();
    reconciledAt = null;
    const started = clock().getTime();
    const run = await syncOrders({
      partner,
      journal,
      connector: engine,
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
    const sales = listingsOnly ? null : await orders(since);
    if (!listingsOnly && !reconciled()) return { sales, paused: true };
    const changes = await consumeFeed({
      kind: "adverts",
      since,
      journal,
      get: (path) => partner.request("GET", path),
      handle: async (id) => {
        const row = await market.offer(id, { feed: true });
        if (!row) return;
        journal.put("seen:" + id, {
          state: row.state,
          ...(row.reason && { reason: row.reason }),
          price: row.price,
          quantity: row.quantity,
          version: row.version,
        });
      },
    });
    if (changes.hasMore) return { sales, changes, paused: true };
    const commands = await engine.sync();
    return { sales, changes, commands, paused: false };
  }
  async function retryOrder(id, consent = undefined) {
    const retryId = id.toLowerCase();
    requireSales();
    reconciledAt = null;
    return syncOrders({
      partner,
      journal,
      connector: engine,
      policy,
      retryId,
      importSnapshot: (order) => importSnapshot(order, consent),
    });
  }
  async function acknowledgeCancellation(rawId, updatedAt) {
    const id = rawId.toLowerCase();
    requireSales();
    reconciledAt = null;
    const key = "order:" + id;
    const previous = journal.get(key);
    if (
      previous?.stage !== "REVIEW" ||
      previous.status !== "CANCELLED" ||
      previous.updatedAt !== updatedAt
    )
      throw new OlxError("No matching cancellation to review");
    await engine.verifyAccount();
    const current = await readOrder(partner, id);
    if (
      current.status !== previous.status ||
      current.updatedAt !== updatedAt ||
      current.blocked
    )
      throw new OlxError("Cancellation changed during review");
    journal.put(key, { ...previous, stage: "ACKNOWLEDGED" });
  }
  const serialize =
    (fn) =>
    (...args) => {
      const run = (cycles.get(journal) ?? Promise.resolve()).then(() =>
        fn(...args),
      );
      cycles.set(
        journal,
        run.then(
          () => {},
          () => {},
        ),
      );
      return run;
    };
  const previewExisting = serialize(handoff.previewExisting);
  const attachExisting = serialize(handoff.attachExisting);
  return {
    connector: {
      observeStock: serialize(async (input) => {
        const link = market.binding(input.externalOfferId);
        if (link?.approval && link.listingId !== input.listingId)
          throw new OlxError("OLX listing mismatch");
        return observer.observeStock({
          ...input,
          expectedAssignment: link?.assignmentRevision,
        });
      }),
      importSale: serialize((id) => engine.importSale(id.toLowerCase())),
      refreshDecision: serialize(engine.refreshDecision),
    },
    previewDelivery: serialize((input) =>
      previewDelivery({ partner, journal, handoff, serialize }, input),
    ),
    // Capture primitive inputs now. Only nextPage touches the partner or journal.
    previewApprovedCatalog: (input) =>
      handoff.previewApprovedCatalog(input, serialize),
    previewExistingBatch: async (targets) =>
      handoff.previewExistingBatch(targets, serialize),
    attachExistingBatch: async (input) =>
      handoff.attachExistingBatch(input, serialize),
    previewExisting: (target) => previewExisting({ ...target }),
    attachExisting: (target, approval) =>
      attachExisting({ ...target }, approval),
    acknowledgeCancellation: serialize(acknowledgeCancellation),
    marketplace,
    cycle: serialize(cycle),
    orders: serialize(orders),
    retryOrder: serialize(retryOrder),
  };
}
