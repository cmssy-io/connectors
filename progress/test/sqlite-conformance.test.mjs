import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after } from "node:test";
import { progressStoreConformance } from "../conformance/suite.mjs";
import { openSqliteProgressStore } from "../src/sqlite.mjs";

const root = mkdtempSync(join(tmpdir(), "progress-contract-"));
const stores = [];
after(async () => {
  for (const store of stores) await store.close();
  rmSync(root, { recursive: true, force: true });
});

progressStoreConformance({
  name: "sqlite",
  create: async () => {
    const store = await openSqliteProgressStore({ path: join(root, stores.length + ".db") });
    stores.push(store);
    return store;
  },
});
