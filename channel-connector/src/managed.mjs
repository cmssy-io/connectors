import { matchesClaim } from "./wire.mjs";
import { digest } from "./config.mjs";

export const CHECK = `query ConnectorAllowed($operation: String!, $fingerprint: String!) {
  integration { connectorAllowed(operation: $operation, fingerprint: $fingerprint) }
}`;
const text = (value) => typeof value === "string" && value.trim() !== "";
const hash = (value) => typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
const count = (value) => Number.isSafeInteger(value) && value >= 0;

function requireSafe(condition, code) {
  if (!condition) throw Object.assign(new Error(code), { code });
}

// A single seller's offers can share stock. A publish has no external ID
// until it succeeds. Serialize the entire seller catalogue across installs.
export function managedRunner({ config, marketplace, cmssy, managed, clock }) {
  const { workspaceId, integrationId, accountId, hostingMode, environment } = config;
  const { store, owner, ttlMs, checkStockAuthority, installation } = managed ?? {};
  const { fingerprint, listingsRevision, sellerId, capabilities } = installation ?? {};
  const identity = { ...marketplace.identity() };
  requireSafe(hostingMode === "MANAGED" && environment === "SANDBOX" &&
    [workspaceId, integrationId, accountId, sellerId, owner, identity.namespace].every(text) &&
    ["workspaceId", "integrationId", "accountId", "environment", "hostingMode"]
      .every((field) => installation?.[field] === config[field]) &&
    text(identity.marketplace) && installation.marketplace === identity.marketplace &&
    sellerId === identity.account && hash(fingerprint) && count(listingsRevision) &&
    Array.isArray(capabilities) && typeof cmssy.execute === "function" &&
    typeof checkStockAuthority === "function" && count(ttlMs) && ttlMs > 0 &&
    store?.requireLease === true &&
    ["scope", "claim", "renew", "release", "unresolved"].every((method) => typeof store[method] === "function"),
    "MANAGED_CONFIG_REQUIRED");
  const approved = new Map(capabilities.map(({ operation, contractVersion }) => [operation, contractVersion]));
  requireSafe(approved.size === capabilities.length, "MANAGED_CONFIG_REQUIRED");
  const operationIdOf = (command) => "command:" + command.commandId;
  const resource = { marketplace: identity.marketplace, environment, sellerId, kind: "listings", resourceId: "all" };
  const scope = { workspaceId, integrationId, environment, accountId, stream: "commands" };
  const keyPrefix = digest([scope, resource]);
  // Lease tokens and command payloads never enter progress or a legacy
  // journal. Losing this private cache leaves durable pending work blocked.
  const entries = new Map();
  const journal = {
    get: (key) => entries.get(key),
    put: (key, entry) => entries.set(key, entry),
    entries: () => [...entries],
  };

  const known = (id) => [...entries.values()].some((entry) =>
    entry.intent?.operationId === id || (entry.state === "UNKNOWN" && operationIdOf(entry.command) === id));

  function checkIdentity() {
    const current = marketplace.identity();
    requireSafe(current.account === sellerId && current.marketplace === resource.marketplace &&
      current.namespace === identity.namespace, "SELLER_CHANGED");
  }

  async function run(scan) {
    checkIdentity();
    const fence = await store.claim({ resource, owner, ttlMs });
    const owns = (current) => current?.owner === owner && count(current.generation) &&
      current.generation > 0 && current.generation === fence.generation &&
      current.epoch === fence.epoch && typeof current.epoch === "string" &&
      /^[a-f0-9]{32}$/.test(current.epoch) && count(current.expiresAt) &&
      Object.keys(resource).every((key) => current.resource?.[key] === resource[key]);
    requireSafe(owns(fence), "LEASE_LOST");
    let failed = false;
    try {
      const partition = store.scope(scope, fence);
      function remember(operationId) {
        requireSafe(text(operationId) && operationId.startsWith("command:"), "UNRESOLVED");
        if (known(operationId)) return;
        const commandId = operationId.slice("command:".length);
        requireSafe(text(commandId), "UNRESOLVED");
        entries.set(keyPrefix + "/command/" + commandId, { state: "UNKNOWN", command: { commandId } });
      }
      for (const { scope: previous, operationId } of await store.unresolved(fence)) {
        requireSafe(Object.keys(scope).every((key) => previous[key] === scope[key]), "UNRESOLVED");
        remember(operationId);
      }

      // A fresh worker has no cached claims. Check the partition even if no
      // earlier lease is recorded, as after restoring a progress snapshot.
      async function readPending() {
        const head = await readActive();
        const receipts = await partition.pending();
        requireSafe(Array.isArray(receipts) && receipts.length === head.pending, "UNRESOLVED");
        requireSafe(owns(await store.renew(fence, ttlMs)), "LEASE_LOST");
        checkIdentity();
        for (const receipt of receipts) remember(receipt.operationId);
      }

      async function readActive() {
        const head = await partition.read();
        requireSafe(head.mode === "ACTIVE", "DISPATCH_BLOCKED");
        return head;
      }

      async function blocked() {
        const head = await readActive();
        if (!head.pending) return false;
        const pending = await partition.pending();
        requireSafe(pending.length === 1 && known(pending[0].operationId), "UNRESOLVED");
        return true;
      }

      async function active(intent) {
        const head = await readActive();
        if (intent) {
          requireSafe(head.restoreId === intent.restoreId && head.revision === intent.expectedRevision &&
            head.pending === 1, "INTENT_CHANGED");
        } else requireSafe(head.pending === 0, "UNRESOLVED");
        return head;
      }

      async function checkAccess(operation) {
        const decision = await cmssy.execute(CHECK, { operation, fingerprint });
        requireSafe(decision?.integration?.connectorAllowed === true && !decision.errors, "ACCESS_DENIED");
      }

      async function authorize(entry, deadlineMs = Infinity) {
        const { command, payload, intent } = entry;
        const { operation, contractVersion, assignmentRevision } = command;
        const started = clock().getTime();
        const monotonic = performance.now();
        requireSafe(assignmentRevision === listingsRevision && count(command.attempt) &&
          text(command.commandId) && text(command.listingId) &&
          count(contractVersion) && approved.get(operation) === contractVersion, "STALE_PLAN");
        if (entry.state === "CLAIMING") {
          const existing = await partition.receipt(operationIdOf(command));
          requireSafe(existing === null, "DUPLICATE_INTENT");
        }
        if (deadlineMs !== Infinity) {
          const current = await cmssy.listings.command({ accountId, commandId: command.commandId });
          requireSafe(matchesClaim(accountId, command, current) &&
            current.leaseUntil === entry.leaseUntil, "COMMAND_LEASE_LOST");
        }
        if (operation === "UPDATE_STOCK" && payload) {
          const stock = payload.stock;
          requireSafe(hash(stock?.stockRevision) && count(stock.epoch) && count(stock.expectedQuantity) &&
            count(stock.quantity) && text(stock.sourceVersion), "INVALID_STOCK");
        }
        if (operation === "UPDATE_STOCK" || operation === "PUBLISH")
          requireSafe(await checkStockAuthority({
            ...scope, sellerId, command: { ...command }, stock: structuredClone(payload?.stock ?? null),
          }) === true, "STOCK_DENIED");
        await checkAccess(operation);
        const renewed = await store.renew(fence, ttlMs);
        requireSafe(owns(renewed), "LEASE_LOST");
        const head = await active(intent);
        checkIdentity();
        const now = clock().getTime();
        requireSafe(now < deadlineMs, "COMMAND_LEASE_LOST");
        const until = Math.min(deadlineMs, started + ttlMs, renewed.expiresAt);
        requireSafe(now >= started && now < until && performance.now() - monotonic < ttlMs, "LEASE_LOST");
        return { head, deadlineMs: until };
      }

      async function begin(entry, action, deadlineMs) {
        const { head } = await authorize(entry, deadlineMs);
        const operationId = operationIdOf(entry.command);
        const created = await partition.begin({
          operationId, restoreId: head.restoreId, kind: "command",
          fingerprint: digest([resource, identity.namespace, entry.command, action]),
        });
        requireSafe(created.created === true && created.receipt.status === "PENDING" &&
          created.receipt.operationId === operationId, "DUPLICATE_INTENT");
        return { restoreId: head.restoreId, expectedRevision: created.revision, operationId,
          fingerprint: created.receipt.fingerprint };
      }

      // REPORTED exists only after a matching, acknowledged terminal report.
      // Retry the local commit only. The command lease has already been consumed.
      async function finish({ intent, outcome, command }) {
        const { restoreId, expectedRevision, operationId } = intent;
        const status = outcome === "SUCCEEDED" ? "SUCCEEDED" : "FAILED";
        await checkAccess(command.operation);
        const head = await readActive();
        const receipt = await partition.receipt(operationId);
        requireSafe(head.restoreId === restoreId && receipt?.fingerprint === intent.fingerprint &&
          receipt.intentRevision === expectedRevision, "INTENT_CHANGED");
        if (receipt.status === status && receipt.outcomeRevision === expectedRevision + 1) return;
        requireSafe(receipt.status === "PENDING", "INTENT_CHANGED");
        await partition.commit({ restoreId, expectedRevision, outcomes: [{ operationId, status }] });
      }

      return await scan({ journal, keyPrefix, blocked, authorize, begin, finish, readPending });
    } catch (error) {
      failed = true;
      throw error;
    } finally {
      for (const [key, entry] of entries) if (entry.state === "DONE") entries.delete(key);
      try {
        await store.release(fence);
      } catch (error) {
        if (!failed) throw error;
      }
    }
  }
  run.fingerprint = fingerprint;
  run.commands = () => [...entries]
    .filter(([key]) => key.startsWith(keyPrefix + "/command/")).map(([, entry]) => entry);
  return run;
}
