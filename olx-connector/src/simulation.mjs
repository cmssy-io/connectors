// @ts-check
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createConnector,
  createFakeCmssy,
  openJournal,
  scopeOf,
} from "../../channel-connector/src/index.mjs";
import { snapshotAdapter } from "./connector.mjs";
import { createOlxReader } from "./olx.mjs";

export function sampleAdverts() {
  return Array.from({ length: 103 }, (_, i) => ({
    id: 1000 + i,
    status: i === 102 ? "expired" : "active",
    title: "Etui QA " + i,
    external_id: i + 1,
    price: {
      value: 29.99,
      currency: "PLN",
      trade: false,
      budget: false,
      negotiable: i === 0,
    },
  }));
}

export async function simulate(first, second) {
  const config = {
    workspaceId: "a".repeat(24),
    accountId: "b".repeat(24),
    integrationId: "c".repeat(24),
  };
  const cmssy = createFakeCmssy({ ...config, faults: undefined });
  const { operator } = cmssy;
  const session = {
    id: operator.startImport(),
    accountId: config.accountId,
    candidateId: config.integrationId,
  };
  const dir = mkdtempSync(join(tmpdir(), "cmssy-olx-"));
  const scope = scopeOf("offline", config.workspaceId, config.accountId);
  let journal;
  try {
    journal = openJournal({ dir, scope });
    for (const pass of [1, 2]) {
      const rows = pass === 1 ? first : second;
      const reader = createOlxReader({
        sellerId: "42",
        token: "offline",
        transport: async (url) => {
          const { pathname, searchParams } = new URL(url);
          if (pathname === "/api/partner/users/me")
            return Response.json({ id: 42 });
          if (pathname !== "/api/partner/adverts")
            throw new Error("Unrecognized fixture request");
          const offset = Number(searchParams.get("offset"));
          return Response.json({
            data: rows.slice(
              offset,
              offset + Number(searchParams.get("limit")),
            ),
          });
        },
      });
      const { offers } = await reader.scan();
      const marketplace = snapshotAdapter(reader.identity(), offers);
      const connector = createConnector({
        config,
        cmssy,
        marketplace,
        journal,
        faults: undefined,
      });
      await connector.verifyAccount();
      await connector.importOffers({ session, pass, pageSize: 50 });
      if (pass === 1) operator.freezeImport(session.id);
    }
    return operator.importSession(session.id);
  } finally {
    journal?.close();
    rmSync(dir, { recursive: true, force: true });
  }
}
