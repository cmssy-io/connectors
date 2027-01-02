// @ts-check
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createFakeCmssy,
  openJournal,
  tickingClock,
} from "../../channel-connector/src/index.mjs";
import { digest } from "../../channel-connector/src/config.mjs";
import { createBody } from "./adverts.mjs";
import { discoveryOffer } from "./discovery-offer.mjs";
import { createPilotPartner } from "./olx.mjs";
import { createPilot } from "./pilot.mjs";

export const since = "2026-01-05T08:00:00Z";
export const orderId = "bad00401-4311-4f20-ae00-001112223334";
export const money = (amountMinor) => ({ amountMinor, currency: "PLN" });
export const listing = {
  sku: "CASE-1",
  categoryId: "123",
  title: "Etui silikonowe QA",
  description: "Etui testowe do telefonu.",
  values: [{ fieldId: "color", type: "ENUM", source: "SET", values: ["blue"] }],
  price: money(2999),
};
export const profile = {
  advertiserType: "business",
  contact: { name: "QA" },
  location: { city_id: 1 },
  deliveryPackages: ["qa-small"],
  categories: [
    {
      id: "123",
      name: "Etui",
      schemaVersion: "1",
      schema: {
        fields: [
          {
            type: "ENUM",
            id: "color",
            label: "Kolor",
            required: true,
            options: [{ id: "blue", label: "Niebieski" }],
          },
        ],
      },
    },
  ],
};

export function fixture({ listingsOnly = false, visibility = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "olx-pilot-"));
  const config = {
    workspaceId: "a".repeat(24),
    integrationId: "c".repeat(24),
    accountId: "b".repeat(24),
    apiUrl: "offline",
  };
  const clock = tickingClock();
  const cmssy = createFakeCmssy({ ...config, clock, faults: undefined });
  const operator = cmssy.operator;
  const rows = new Map(),
    sales = new Map(),
    writes = [];
  const feeds = new Map();
  function changes(kind) {
    if (!feeds.has(kind)) feeds.set(kind, { versions: new Map(), ids: [] });
    const { versions, ids } = feeds.get(kind);
    for (const [key, row] of kind === "orders" ? sales : rows) {
      const version = JSON.stringify(row);
      if (versions.get(key) !== version) {
        versions.set(key, version);
        ids.push(key);
      }
    }
    return ids;
  }
  const flags = {
    evidence: {
      reason: "rule",
      costMinor: 0,
      source: "warehouse",
      sourceRevision: 1,
      consecutiveZero: 2,
    },
    seller: 42,
    loseResponse: false,
    increase: false,
  };
  async function transport(url, init) {
    const target = new URL(url);
    if (target.origin !== "https://olx.invalid")
      throw new Error("Unmocked OLX destination");
    const path = target.pathname.replace(/^\/api\/partner\//, "");
    if (path === "users/me") return Response.json({ id: flags.seller });
    const [, id] = path.split("/");
    if (path.startsWith("status/")) {
      const keys = changes(id);
      const offset = Number(target.searchParams.get("cursor"));
      return Response.json({
        data: keys.slice(offset),
        nextCursor: String(keys.length),
        hasMore: false,
      });
    }
    if (path.startsWith("orders/")) return Response.json(sales.get(id));
    if (init.method === "GET") {
      if (path === "adverts" && target.searchParams.has("offset")) {
        const offset = Number(target.searchParams.get("offset"));
        const limit = Number(target.searchParams.get("limit"));
        return Response.json({
          data: [...rows.values()].slice(offset, offset + limit),
        });
      }
      if (path === "adverts")
        return Response.json({
          data: [...rows.values()].filter(
            (r) => r.external_id === target.searchParams.get("external_id"),
          ),
        });
      if (!rows.has(id)) return new Response(null, { status: 404 });
      return Response.json({ data: rows.get(id) });
    }
    const body = JSON.parse(init.body);
    writes.push({ path, method: init.method, body });
    const key = id ?? String(500 + rows.size);
    const row = rows.get(key) ?? { id: Number(key), status: "active" };
    if (body.command === "deactivate" || body.command === "activate") {
      row.status = body.command === "activate" ? "active" : "removed_by_user";
    } else Object.assign(row, body);
    if (visibility) row.revision = (row.revision ?? 0) + 1;
    rows.set(key, row);
    if (flags.loseResponse) {
      flags.loseResponse = false;
      throw new Error("Response lost after OLX write");
    }
    return body.command
      ? new Response(null, { status: 204 })
      : Response.json({ data: row });
  }
  const partner = createPilotPartner({
    token: "fixture",
    sellerId: "42",
    transport,
    conditionalTransport(url, init, expected) {
      const id = new URL(url).pathname.split("/").at(-2);
      if (!rows.has(id) || digest(rows.get(id)) !== expected)
        return new Response(null, { status: 409 });
      // No await from comparison to mutation.
      return transport(url, init);
    },
  });
  const policy = {
    prices: "unit-grosz",
    importStatuses: ["ACCEPTED"],
    vatBySku: new Map([["CASE-1", 23]]),
  };
  const journal = openJournal({ dir, scope: "fixture" });
  const worker = createPilot({
    listingsOnly,
    partner,
    journal,
    config,
    cmssy,
    clock,
    profile,
    policy,
    available: (sku) => operator.onHand(sku),
    ...(visibility && {
      visibilityEvidence: ({ sku }) => ({
        observedAt: clock().getTime(),
        availableUnits: operator.onHand(sku),
        ...flags.evidence,
      }),
    }),
    approveIncrease: () => flags.increase,
  });
  async function command(id, op) {
    const item = operator.queue(id, op, op + "-" + clock().getTime());
    const report = await worker.cycle(since);
    return report.commands?.commands.find(
      (c) => c.commandId === item.commandId,
    );
  }
  async function publish() {
    await worker.cycle(since);
    operator.requestSchema("123");
    await worker.cycle(since);
    const id = operator.createListing(listing);
    operator.setOnHand(listing.sku, 5);
    const result = await command(id, "PUBLISH");
    if (result?.outcome !== "SUCCEEDED")
      throw new Error(
        "Failed simulated publication: " + JSON.stringify(result),
      );
    return id;
  }
  function buy() {
    const at = clock().toISOString();
    const row = rows.get("500");
    row.quantity -= 2;
    sales.set(orderId, {
      id: orderId,
      status: "ACCEPTED",
      created_at: at,
      updated_at: at,
      items: [
        {
          ad_id: 500,
          title: row.title,
          quantity: 2,
          price: { value: Math.round(row.price.value * 100), currency: "PLN" },
        },
      ],
      cost: { total: Math.round(row.price.value * 100) * 2, currency: "PLN" },
      buyer_invoice: { name: "PRIVATE FIXTURE" },
    });
  }
  return {
    dir,
    worker,
    flags,
    operator,
    partner,
    cmssy,
    config,
    clock,
    journal,
    rows,
    sales,
    writes,
    command,
    publish,
    buy,
    close() {
      journal.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

export async function existing(
  t,
  externalId = "merchant-reference",
  listingsOnly = false,
  { visibility = false, delivery = true } = {},
) {
  const w = fixture({ listingsOnly, visibility });
  t.after(w.close);
  await w.worker.cycle(since);
  w.operator.requestSchema("123");
  await w.worker.cycle(since);
  // Only the operator's side has a binding when catalog handoff completes.
  const row = {
    ...createBody({ ...listing, media: [] }, profile, externalId, 5),
    id: 701,
    status: "active",
    ...(visibility && { revision: 1, valid_to: "2026-01-08T09:00:00Z" }),
  };
  if (externalId === null) delete row.external_id;
  if (!delivery) {
    delete row.ad_delivery;
    delete row.quantity;
  }
  w.rows.set("701", row);
  const listingId = w.operator.createListing(listing);
  const offer = discoveryOffer(row, since);
  w.operator.edit(listingId, {
    price: null,
    observedState: "ACTIVE",
    bindings: [
      {
        namespace: "adverts",
        externalOfferId: "701",
        validFrom: 0,
        validTo: null,
      },
    ],
  });
  const { workspaceId, integrationId, accountId } = w.config;
  const target = {
    workspaceId,
    integrationId,
    accountId,
    sellerId: "42",
    listingId,
    externalOfferId: "701",
    sku: listing.sku,
    fingerprint: offer.fingerprint,
    assignmentRevision: 1,
  };
  return { w, target };
}
