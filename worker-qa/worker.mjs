import { randomUUID } from "node:crypto";
import { openMemoryMarketplace } from "../channel-connector/src/marketplace.mjs";
import { setTimeout as sleep } from "node:timers/promises";
import { createConnector, createFakeCmssy, scopeOf, tickingClock } from "../channel-connector/src/index.mjs";

// No URL, marketplace code, secrets or production switch in this entry point.
if (
  Number(process.versions.node.split(".")[0]) < 26 ||
  !process.execArgv.includes("--permission") ||
  process.execArgv.some((arg) => arg.replaceAll("_", "-").startsWith("--permission-audit")) ||
  !process.permission ||
  process.permission.has("net") ||
  process.permission.has("child") ||
  Object.keys(process.env).some((k) => /^(CMSSY_|ALLEGRO_|OLX_|MONGODB_|NODE_OPTIONS$)/i.test(k))
) {
  throw new Error("QA worker requires isolated offline permissions and a clean environment");
}

const processId = randomUUID();
const controller = new AbortController();
const { signal } = controller;
for (const name of ["SIGINT", "SIGTERM"]) process.on(name, () => controller.abort());
const emit = (type, fields = {}) =>
  console.log(JSON.stringify({ type, processId, at: new Date().toISOString(), ...fields }));

// IPC is available only in the local test harness. Hold after the fake effect
// until another process has attempted the same task, or until shutdown.
async function barrier() {
  if (!process.send) return;
  await new Promise((resolve) => {
    function finish() {
      process.off("message", finish);
      signal.removeEventListener("abort", finish);
      resolve();
    }
    process.once("message", finish);
    signal.addEventListener("abort", finish, { once: true });
    if (signal.aborted) finish();
  });
}

async function probe() {
  const workspaceId = "a".repeat(24);
  const accountId = "b".repeat(24);
  const scope = scopeOf("offline", workspaceId, accountId);
  const config = { integrationId: "c".repeat(24), workspaceId, accountId, scope, token: "offline" };
  const clock = tickingClock();
  const cmssy = createFakeCmssy({ workspaceId, accountId, clock });
  const entries = new Map();
  const journal = {
    get: (key) => entries.get(key),
    put: (key, entry) => entries.set(key, entry),
    entries: () => [...entries],
  };
  const ids = { taskId: "qa-boot-1", attemptId: randomUUID() };
  const commandState = () => entries.get([workspaceId, accountId, "command", commandId].join("/"))?.state;
  const marketplace = openMemoryMarketplace({
    scope,
    clock,
    onMutation: async () => {
      emit("effect", { ...ids, commandState: commandState() });
      await barrier();
    },
  });
  const connector = createConnector({ cmssy, marketplace, journal, config, clock });
  const initialEntries = entries.size;
  await connector.sync();
  cmssy.operator.requestSchema("mugs");
  await connector.sync();
  if (signal.aborted) return;
  const listing = cmssy.operator.createListing({
    sku: "QA-1",
    categoryId: "mugs",
    title: "QA probe",
    price: { amountMinor: 4900, currency: "PLN" },
    values: [{ fieldId: "material", source: "SET", unit: null, type: "ENUM", values: ["ceramic"] }],
  });
  const { commandId } = cmssy.operator.queue(listing, "PUBLISH", ids.taskId);
  emit("attempt", { ...ids, initialEntries });
  const { commands } = await connector.sync();
  if (
    commands.length !== 1 ||
    commands[0].outcome !== "SUCCEEDED" ||
    cmssy.operator.listing(listing).bindings.length !== 1
  )
    throw new Error("Probe failed");
  emit("ack", { ...ids, commandState: commandState() });
  while (!signal.aborted) {
    await sleep(60000, null, { signal }).catch((error) => {
      if (error.name !== "AbortError") throw error;
    });
    if (signal.aborted) break;
    await connector.sync();
    cmssy.calls.length = 0;
    emit("heartbeat", { rss: process.memoryUsage().rss });
  }
}

try {
  await probe();
} finally {
  emit("stop");
  if (process.connected) process.disconnect();
}
