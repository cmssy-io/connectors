import { describeError, digest, isOutcomeUnknown } from "./config.mjs";
import { managedRunner } from "./managed.mjs";
import { creationTime, MarketplaceError } from "./marketplace.mjs";
import { claimPayload, matchesClaim, refusal, reportCommand, saleDocument } from "./wire.mjs";
export { saleDocument } from "./wire.mjs";

const CONTRACT = 1;
const PRICE_CONTRACT = 2;
const STOCK_CONTRACT = 3;
const LEASE_MARGIN_MS = 30_000;
const PAGE = 50;
const MAX_PAGES = 10;
const CATEGORY_PAGE = 100;
const MAX_OFFERS = 20_000;
const KIND = "SIMPLE";
export const VERSIONS = {
  PUBLISH: [CONTRACT, PRICE_CONTRACT],
  UPDATE_CONTENT: [CONTRACT],
  UPDATE_PRICE: [PRICE_CONTRACT],
  UPDATE_STOCK: [STOCK_CONTRACT],
  END: [CONTRACT],
};
export const DECLARATION = {
  contractVersion: CONTRACT,
  priceContractVersion: PRICE_CONTRACT,
  stockContractVersion: STOCK_CONTRACT,
  operations: [...Object.keys(VERSIONS), "IMPORT"].map((operation) => ({
    operation,
    kinds: [KIND],
  })),
};

const declared = (capabilities, declaration) =>
  capabilities.priceContractVersion === PRICE_CONTRACT &&
  capabilities.stockContractVersion === STOCK_CONTRACT &&
  digest(capabilities.operations.map((o) => [o.operation, ...o.kinds]).sort()) ===
    digest(declaration.operations.map((o) => [o.operation, ...o.kinds]).sort());

const isMoney = (price) =>
  Number.isSafeInteger(price?.amountMinor) &&
  price.amountMinor > 0 &&
  typeof price.currency === "string" &&
  /^[A-Z]{3}$/.test(price.currency);

const chunk = (rows, size) =>
  Array.from({ length: Math.max(1, Math.ceil(rows.length / size)) }, (_, i) =>
    rows.slice(i * size, (i + 1) * size),
  );

function contentOf(payload) {
  const { title, description = null, media = [], attributes = [] } = payload.content;
  return {
    sku: attributes.find((attribute) => attribute.key === "sku")?.value ?? null,
    title,
    description,
    media,
    attributes,
    categoryId: payload.categoryId,
    values: payload.values ?? [],
  };
}

export function plan(command, payload, namespace, supportsVisibility = false) {
  const { operation, contractVersion } = command;
  const reject = (errorCode) => ({ reject: { outcome: "REJECTED", errorCode } });
  if (supportsVisibility === true && (operation === "PAUSE" || operation === "RESUME")) {
    if (contractVersion !== CONTRACT) return reject("UNSUPPORTED");
    if (payload.namespace !== namespace || typeof payload.externalOfferId !== "string" || !payload.externalOfferId)
      return reject("REJECTED");
    return { action: { type: "VISIBILITY", offerId: payload.externalOfferId, operation } };
  }
  if (!VERSIONS[operation]?.includes(contractVersion)) return reject("UNSUPPORTED");
  const priced = contractVersion === PRICE_CONTRACT;
  const hasContent =
    typeof payload.content?.title === "string" &&
    typeof payload.categoryId === "string";
  const price = priced
    ? { amountMinor: payload.price?.amountMinor, currency: payload.price?.currency }
    : null;
  if (priced && !isMoney(price)) return reject("REJECTED");
  const observed = operation === "UPDATE_PRICE" ? payload.price.observed : null;
  if (observed !== null && !isMoney(observed)) return reject("REJECTED");
  if (operation === "PUBLISH")
    return payload.externalOfferId || !hasContent
      ? reject("REJECTED")
      : { action: { type: "CREATE", offer: { ...contentOf(payload), price } } };
  const offerId = payload.externalOfferId;
  if (payload.namespace !== namespace || typeof offerId !== "string")
    return reject("REJECTED");
  if (operation === "END") return { action: { type: "STATE", offerId, state: "ENDED" } };
  if (operation === "UPDATE_PRICE")
    return {
      action: {
        type: "PRICE",
        offerId,
        price,
        observed: observed && { amountMinor: observed.amountMinor, currency: observed.currency },
      },
    };
  if (operation === "UPDATE_CONTENT")
    return hasContent
      ? { action: { type: "CONTENT", offerId, content: contentOf(payload) } }
      : reject("REJECTED");
  const { quantity, sourceVersion } = payload.stock ?? {};
  return Number.isSafeInteger(quantity) && quantity >= 0 && typeof sourceVersion === "string"
    ? { action: { type: "QUANTITY", offerId, quantity, ifVersion: sourceVersion } }
    : reject("REJECTED");
}

// Keep scan, readback and reporting in one turn, even across instances
// sharing this journal. File journals already exclude a second process.
const syncs = new WeakMap();

function serialJournal(journal, work) {
  const run = (syncs.get(journal) ?? Promise.resolve()).then(work);
  syncs.set(journal, run.then(() => {}, () => {}));
  return run;
}

export class SaleChangedError extends Error {}

export function createConnector(options) {
  if ("managed" in options || ![undefined, "SELF_HOSTED"].includes(options.config.hostingMode))
    throw new Error("Managed installations require createManagedConnector");
  return engine(options);
}

export function createManagedConnector(options) {
  if ("journal" in options) throw new Error("Legacy journals are not managed progress");
  const { cmssy, marketplace, faults } = options;
  const config = { ...options.config };
  const clock = options.clock ?? (() => new Date());
  const run = managedRunner({ ...options, config, clock });
  // A managed commitment is released by the operator's durable restore, never here.
  return Object.freeze({
    sync: (settings) => run((guard) =>
      engine({ cmssy, marketplace, faults, config, clock, journal: guard.journal }, guard).sync(settings)),
    // A preclaim refusal is an operator hint in the scan, with no pending effect.
    unresolved: () => needing(run.commands().filter(({ state }) => state !== "REFUSED")),
    waiting: () => waitingFor(run.commands()),
    inFlight: () => run.commands().filter(({ state }) => !SETTLED.includes(state)).length,
    pending: () => run(async ({ readPending }) => {
      await readPending();
      return open(run.commands());
    }),
    refreshDecision: async () => "UNKNOWN",
    fingerprint: run.fingerprint,
  });
}

const SETTLED = ["DONE", "UNKNOWN", "REFUSED"];
function waitingFor(entries) {
  const active = entries.filter(({ state }) => !SETTLED.includes(state));
  if (!active.length) return null;
  if (active.every(({ state }) => state === "CLAIMED")) return "DISPATCH";
  if (active.every(({ state, retryAt }) => state === "APPLYING" && Number.isSafeInteger(retryAt))) return "RECEIPT";
  return null;
}
const needing = (entries) => entries.filter((entry) => entry.state === "UNKNOWN" || entry.needsOperator)
  .map((entry) => entry.command.commandId);
// Everything not finished: waiting for the operator or still in flight.
const open = (entries) => entries.filter((entry) => !["DONE", "REFUSED"].includes(entry.state))
  .map((entry) => entry.command.commandId);

function engine({
  cmssy,
  marketplace,
  journal,
  config,
  clock = () => new Date(),
  faults,
  supportsPublish = true,
}, guard) {
  const visibility = !guard && marketplace.supportsVisibility === true;
  const declaration = {
    ...DECLARATION,
    operations: DECLARATION.operations.filter(({ operation }) => supportsPublish || operation !== "PUBLISH"),
  };
  if (visibility)
    for (const operation of ["PAUSE", "RESUME"]) declaration.operations.push({ operation, kinds: [KIND] });
  const { accountId, workspaceId } = config;
  const { listings } = cmssy;
  const identity = marketplace.identity();
  const prefix = guard ? [guard.keyPrefix] : [workspaceId, accountId];
  const keyOf = (kind, ...parts) => [...prefix, kind, ...parts].join("/");
  const commandKey = (commandId) => keyOf("command", commandId);

  async function record(key, entry) {
    journal.put(key, entry);
    await faults?.("connector." + entry.state.toLowerCase(), entry);
    return entry;
  }

  async function* walk(operation, first) {
    const seen = new Set();
    const key = keyOf("cursor", operation);
    let after = journal.get(key)?.after ?? null;
    for (let n = 0; n < MAX_PAGES; n++) {
      const page = await listings[operation]({ accountId, first, ...(after && { after }) });
      yield page;
      if (page.nextCursor == null) {
        if (journal.get(key)?.after) journal.put(key, { after: null });
        return;
      }
      if (seen.has(page.nextCursor)) throw new Error("Cmssy repeated a page cursor");
      seen.add((after = page.nextCursor));
    }
    if (!guard) journal.put(key, { after });
  }

  function matchesDecision({ command, state, leaseUntil }, remote) {
    const fields = ["commandId", "listingId", "operation", "contractVersion", "assignmentRevision", "listingRevision"];
    if (remote?.accountId !== accountId || !Number.isSafeInteger(command.attempt) || command.attempt < 0 ||
        fields.some((field) => command[field] == null || remote[field] !== command[field])) return false;
    // A claim can fail validation or never arrive. Neither consumes an attempt.
    if (remote.attempt === command.attempt)
      return state === "CLAIMING" && remote.leaseUntil === null && ["PENDING", "REJECTED"].includes(remote.status);
    return remote.attempt === command.attempt + 1 && remote.status !== "PENDING" &&
      typeof remote.leaseUntil === "string" && Number.isFinite(Date.parse(remote.leaseUntil)) &&
      (leaseUntil == null || leaseUntil === remote.leaseUntil);
  }

  const notClaimed = (key, command) =>
    record(key, { state: "REFUSED", command, attemptedAt: clock().getTime(), reason: "NOT_CLAIMED" });

  async function reconcileClaim(key, entry) {
    const { command } = entry;
    if (guard) await guard.authorize(entry);
    // Do not discard CLAIMING on an inconclusive read. Only this state can
    // reconcile a command that never acquired its first lease.
    const seen = await listings.command({ accountId, commandId: command.commandId });
    if (!matchesDecision(entry, seen)) throw new Error("Unconfirmed claim identity");
    if (seen.status === "PENDING") return notClaimed(key, command);
    if (seen.status === "REJECTED")
      return record(key, { state: "DONE", command, outcome: "REJECTED", reason: seen.error?.code });
    return record(key, { state: "UNKNOWN", command, reason: "LEASE_LOST", applied: false });
  }

  async function claim(key, item, live) {
    const command = {
      commandId: item.commandId,
      listingId: item.listingId,
      operation: item.operation,
      contractVersion: item.contractVersion,
      assignmentRevision: item.assignmentRevision,
      listingRevision: item.listingRevision,
      attempt: item.attempt,
    };
    const entry = await record(key, { state: "CLAIMING", command });
    let permit;
    if (guard) {
      try {
        permit = await guard.authorize(entry);
      } catch (error) {
        const refused = await record(key, {
          state: "REFUSED", command, reason: error.code, attemptedAt: clock().getTime(), needsOperator: true,
        });
        if (["ACCESS_DENIED", "STALE_PLAN", "STOCK_DENIED"].includes(error.code)) return refused;
        throw error;
      }
    }
    if ((live && !(await live())) || (permit && !(clock().getTime() < permit.deadlineMs)))
      return notClaimed(key, command);
    let claimed;
    try {
      claimed = await listings.claimCommand({
        accountId,
        commandId: command.commandId,
        assignmentRevision: command.assignmentRevision,
        contractVersion: command.contractVersion,
        listingRevision: command.listingRevision,
      });
    } catch (error) {
      if (isOutcomeUnknown(error)) return reconcileClaim(key, entry);
      return record(key, { state: "REFUSED", command, attemptedAt: clock().getTime(), reason: error.code });
    }
    if (!matchesClaim(accountId, command, claimed?.command) || !claimed.leaseToken?.trim())
      return record(key, { state: "UNKNOWN", command, reason: "INVALID_CLAIM", applied: false });
    return record(key, {
      state: "CLAIMED",
      command,
      leaseToken: claimed.leaseToken,
      leaseUntil: claimed.command.leaseUntil,
      payload: claimPayload(command, claimed.payload),
    });
  }

  const reporting = (key, entry, report, reason) =>
    record(key, { ...entry, state: "REPORTING", report, reason });

  // Reserve time to persist the receipt and report back on the same lease.
  const budgetFor = (entry) => ({ deadlineMs: Date.parse(entry.leaseUntil) - LEASE_MARGIN_MS });

  function refreshDecision(commandId, current = () => true) {
    return serialJournal(journal, async () => {
      if (!current()) return "UNKNOWN";
      const key = commandKey(commandId);
      const previous = journal.get(key);
      if (!["CLAIMING", "CLAIMED", "APPLYING", "APPLIED", "REPORTING", "UNKNOWN"].includes(previous?.state))
        throw new Error("No unresolved command");
      const remote = await listings.command({ accountId, commandId });
      const { command } = previous;
      if (command.commandId !== commandId || !matchesDecision(previous, remote))
        throw new Error("Operator decision belongs to a different command");
      if (!current()) return "UNKNOWN";
      if (remote.status === "PENDING") {
        await notClaimed(key, command);
        return "NOT_CLAIMED";
      }
      if (!["SUCCEEDED", "REJECTED"].includes(remote.status)) return "UNKNOWN";
      await record(key, { state: "DONE", command, outcome: remote.status });
      return remote.status;
    });
  }

  // Only a confirmed asynchronous receipt can postpone a decision. A
  // transport failure alone is never permission to repeat the write.
  const canWait = (entry, at) =>
    Number.isSafeInteger(at) && at > clock().getTime() && at < budgetFor(entry).deadlineMs;

  async function reconcileWrite(key, entry) {
    const budget = budgetFor(entry);
    if (!(clock().getTime() < budget.deadlineMs))
      return reporting(key, entry, { outcome: "UNKNOWN" }, "WRITE_OUTCOME_UNKNOWN");
    const { action } = plan(entry.command, entry.payload, identity.namespace, visibility);
    const readBudget = guard ? await guard.authorize(entry, budget.deadlineMs) : budget;
    const result = await marketplace.result(key, { deadlineMs: readBudget.deadlineMs, action });
    if (result) return record(key, { ...entry, state: "APPLIED", result });
    const retryAt = await marketplace.pendingUntil?.(key);
    // A due receipt (including Retry-After: 0) may have exhausted this
    // pass's read budget. Resume on the next sync, never spin in this one.
    if (Number.isSafeInteger(retryAt) && retryAt >= 0 &&
        Math.max(retryAt, clock().getTime()) < budget.deadlineMs)
      return record(key, { ...entry, retryAt });
    return reporting(key, entry, { outcome: "UNKNOWN" }, "WRITE_OUTCOME_UNKNOWN");
  }

  async function apply(key, entry, live) {
    const { command, payload } = entry;
    if (!(Date.parse(entry.leaseUntil) - clock().getTime() >= LEASE_MARGIN_MS))
      return record(key, { state: "UNKNOWN", command, reason: "LEASE_EXPIRED", applied: false });
    // The session may have paused or lapsed since the claim. Leave the claim for a later turn.
    if (live && !(await live())) return entry;
    if (!payload)
      return reporting(key, entry, { outcome: "REJECTED", errorCode: "UNSUPPORTED" });
    const planned = plan(command, payload, identity.namespace, visibility);
    if (planned.reject) return reporting(key, entry, planned.reject);
    const budget = budgetFor(entry);
    const intent = guard ? await guard.begin(entry, planned.action, budget.deadlineMs) : undefined;
    const applying = await record(key, {
      ...entry, state: "APPLYING", startedAt: clock().getTime(), ...(guard && { intent }),
    });
    // A restart or fsync can outlive the assignment, permission or lease.
    if (!guard) {
      let current;
      try {
        current = await listings.command({ accountId, commandId: command.commandId });
      } catch (error) {
        if (isOutcomeUnknown(error)) {
          await record(key, entry);
          throw error;
        }
      }
      if (!matchesClaim(accountId, command, current) || current.leaseUntil !== entry.leaseUntil ||
          !(Date.parse(entry.leaseUntil) - clock().getTime() >= LEASE_MARGIN_MS))
        return record(key, { state: "UNKNOWN", command, reason: "LEASE_LOST", applied: false });
    }
    if (guard) budget.deadlineMs = (await guard.authorize(applying, budget.deadlineMs)).deadlineMs;
    // The last look, after the fsync and every read, directly before the write. A PAUSE or a
    // lapsed lease during those awaits must not reach the marketplace. Nothing was sent, so a
    // self-hosted claim goes back to CLAIMED. A durable managed intent stays for readback.
    let go;
    try {
      go = !live || (await live());
    } catch (error) {
      if (!guard) await record(key, entry);
      throw error;
    }
    if (!go || !(clock().getTime() < budget.deadlineMs)) return guard ? applying : record(key, entry);
    let result;
    try {
      result = await marketplace.apply(key, planned.action, {
        ...budget, listingId: command.listingId, assignmentRevision: command.assignmentRevision,
        // A self-hosted adapter can recheck its claim after slow provider reads.
        ...(!guard && { claimActive: async () => {
          const latest = await listings.command({ accountId, commandId: command.commandId });
          return matchesClaim(accountId, command, latest) && latest.leaseUntil === entry.leaseUntil &&
            clock().getTime() < budget.deadlineMs;
        } }),
      });
    } catch (error) {
      if (error instanceof MarketplaceError)
        return reporting(key, applying, refusal(error, payload),
          error.code === "PRICE_CONFLICT" ? error.code : undefined);
      return reconcileWrite(key, applying);
    }
    return record(key, { ...applying, state: "APPLIED", result });
  }

  async function readback(key, entry) {
    const { command, result } = entry;
    if (guard) {
      await guard.authorize(entry, budgetFor(entry).deadlineMs);
      if (result?.namespace !== identity.namespace || !result.externalOfferId ||
          (command.operation !== "PUBLISH" && result.externalOfferId !== entry.payload.externalOfferId))
        return reporting(key, entry, { outcome: "UNKNOWN" }, "RECEIPT_MISMATCH");
    }
    const expectedState = command.operation === "PAUSE" ? "PAUSED"
      : command.operation === "RESUME" ? "ACTIVE"
      : command.operation === "END" && result.confirmEnded ? "ENDED" : null;
    const seen = expectedState
      ? await marketplace.offer(result.externalOfferId, { visibilityKey: key })
      : await marketplace.offer(result.externalOfferId);
    const observedAt = clock().toISOString();
    const created = creationTime(seen?.createdAt);
    const verified = command.operation === "PUBLISH" && created &&
      created.start <= Date.parse(observedAt) && created.end > entry.startedAt;
    const priced = command.contractVersion === PRICE_CONTRACT;
    if (expectedState && (seen?.id !== entry.payload.externalOfferId || seen?.state !== expectedState))
      return reporting(key, entry, { outcome: "UNKNOWN" }, "READBACK_MISMATCH");
    if (!seen || (guard && seen.id !== result.externalOfferId) || (priced && !isMoney(seen.price)) ||
        (command.contractVersion === STOCK_CONTRACT && !Number.isSafeInteger(seen.quantity)))
      return reporting(key, entry, { outcome: "UNKNOWN" }, "READBACK_MISSING");
    return reporting(key, entry, {
      outcome: "SUCCEEDED",
      namespace: result.namespace,
      externalOfferId: result.externalOfferId,
      ...(verified && { offerCreatedAt: seen.createdAt }),
      ...(priced && {
        observedPrice: {
          amountMinor: seen.price.amountMinor,
          currency: seen.price.currency,
          observedAt,
        },
      }),
      ...(command.contractVersion === STOCK_CONTRACT && {
        observedStock: {
          quantity: seen.quantity,
          sourceVersion: seen.version,
          observedAt,
        },
      }),
    });
  }

  async function send(key, entry, live) {
    const { command, report, reason } = entry;
    // A PAUSE stops intake but drains a write that already happened. A lost
    // session throws instead and must leave the exact report for readback.
    let polling = false;
    try {
      const permit = guard && await guard.authorize(entry, budgetFor(entry).deadlineMs);
      if (live) {
        polling = true;
        await live();
        polling = false;
      }
      if (permit && !(clock().getTime() < permit.deadlineMs)) return entry;
      const receipt = await reportCommand(cmssy, accountId, entry);
      if (receipt?.commandId !== command.commandId || receipt.accountId !== accountId ||
          receipt.listingId !== command.listingId)
        throw new Error("Missing or inconsistent command receipt");
      // A replay can return the operator's decision after an UNKNOWN report.
      if (!guard && report.outcome === "UNKNOWN" && ["SUCCEEDED", "REJECTED"].includes(receipt.status))
        return record(key, { state: "DONE", command, outcome: receipt.status });
      if (receipt.status !== report.outcome)
        throw new Error("Inconsistent command receipt status");
    } catch (error) {
      if (polling || isOutcomeUnknown(error)) throw error;
      return record(key, {
        state: "UNKNOWN",
        command,
        reason: "REPORT_REFUSED",
        code: error.code,
        applied: entry.result ? true : report.outcome === "UNKNOWN" ? null : false,
      });
    }
    if (guard && entry.intent && report.outcome !== "UNKNOWN")
      return record(key, { state: "REPORTED", command, intent: entry.intent, outcome: report.outcome, reason });
    return report.outcome === "UNKNOWN"
      ? record(key, { state: "UNKNOWN", command, reason, applied: null })
      : record(key, { state: "DONE", command, outcome: report.outcome, ...(reason && { reason }) });
  }

  async function advance(key, item, live) {
    let entry = journal.get(key);
    // An operator may have settled this command and reassigned the account
    // while the self-hosted worker was offline. Old claims are no longer readable.
    if (!guard && entry && !SETTLED.includes(entry.state) && marketplace.superseded &&
        await marketplace.superseded(entry.command.assignmentRevision))
      return record(key, { state: "UNKNOWN", command: entry.command, reason: "ASSIGNMENT_CHANGED", applied: null });
    if (!entry || entry.state === "REFUSED") entry = await claim(key, item, live);
    else if (entry.state === "CLAIMING") entry = await reconcileClaim(key, entry);
    if (entry.state === "CLAIMED") entry = await apply(key, entry, live);
    else if (entry.state === "APPLYING") entry = await reconcileWrite(key, entry);
    if (entry.state === "APPLIED") entry = await readback(key, entry);
    if (entry.state === "REPORTING") entry = await send(key, entry, live);
    if (guard && entry.state === "REPORTED") {
      try {
        await guard.finish(entry);
        entry = await record(key, { ...entry, state: "DONE", needsOperator: false });
      } catch (error) {
        if (!["ACCESS_DENIED", "FORBIDDEN", "UNAUTHENTICATED", "INTENT_CHANGED"].includes(error.code)) throw error;
        entry = await record(key, { ...entry, needsOperator: true });
      }
    }
    return entry;
  }

  async function settle(item, live) {
    const key = commandKey(item.commandId);
    let entry;
    try {
      entry = await advance(key, item, live);
    } catch (error) {
      const current = journal.get(key);
      if (!guard || error.code !== "COMMAND_LEASE_LOST" || !current?.command) throw error;
      entry = await record(key, {
        state: "UNKNOWN", command: current.command, reason: error.code, applied: current.intent ? null : false,
      });
    }
    const { commandId, operation } = entry.command;
    return {
      commandId,
      operation,
      state: entry.state,
      ...(entry.outcome && { outcome: entry.outcome }),
      ...(entry.reason && { reason: entry.reason }),
    };
  }

  async function announce(summary, live) {
    const current = await listings.effectiveCapabilities({ accountId });
    if (current.contractVersion !== CONTRACT)
      throw new Error("Cmssy speaks listing contract " + current.contractVersion);
    if (declared(current, declaration)) return current;
    if (live && !(await live())) return null;
    summary.announced = true;
    return listings.announceCapabilities({
      accountId,
      assignmentRevision: current.assignmentRevision,
      expectedRevision: current.declarationRevision,
      ...declaration,
    });
  }

  async function reportCategories(assignmentRevision, generation, summary, live) {
    const items = await marketplace.categories();
    const fingerprint = digest(items);
    const key = keyOf("categories");
    const known = journal.get(key);
    const same =
      known?.fingerprint === fingerprint && known.assignmentRevision === assignmentRevision;
    if (same && known.state === "DONE" && known.generation === generation &&
        clock().getTime() - known.sentAt < 12 * 60 * 60 * 1000) return;
    const replay = same && known.state === "SENDING";
    const snapshotId = replay ? known.snapshotId :
      digest([fingerprint, assignmentRevision, generation]).slice(0, 32);
    const entry = await record(key, {
      state: "SENDING",
      snapshotId,
      assignmentRevision,
      fingerprint,
      sentAt: replay ? known.sentAt : clock().getTime(),
      baseGeneration: replay ? known.baseGeneration : generation,
    });
    const pages = chunk(items, CATEGORY_PAGE);
    let receipt;
    for (const [page, rows] of pages.entries()) {
      if (live && !(await live())) return false;
      try {
        receipt = await listings.reportCategories({
          accountId,
          assignmentRevision,
          contractVersion: CONTRACT,
          page: {
            snapshotId,
            baseGeneration: entry.baseGeneration,
            mode: "FULL",
            page,
            last: page === pages.length - 1,
            items: rows,
            removedIds: [],
          },
        });
      } catch (error) {
        if (!isOutcomeUnknown(error))
          await record(key, { ...entry, state: "REFUSED", reason: error.code });
        throw error;
      }
    }
    await record(key, { ...entry, state: "DONE", generation: receipt.generation });
    summary.categories = true;
  }

  async function reportSchemas(capabilities, summary, live) {
    const { assignmentRevision } = capabilities;
    let first = true;
    for await (const page of walk("schemaRequests", PAGE)) {
      if (first && (await reportCategories(assignmentRevision, page.generation, summary, live)) === false) return false;
      first = false;
      for (const request of page.items) {
        const found = await marketplace.schema(request.categoryId);
        if (found?.version !== request.version) continue;
        if (live && !(await live())) return false;
        const result = await listings.reportSchema({
            accountId,
            assignmentRevision,
            categoryId: request.categoryId,
            contractVersion: CONTRACT,
            requestRevision: request.requestRevision,
            schema: found.schema,
            version: found.version,
          });
        if (result.conflict) throw new Error("Conflicting schema for " + request.categoryId);
        summary.schemas++;
      }
    }
  }

  const commandEntries = () =>
    journal.entries().filter(([key]) => key.startsWith(keyOf("command", "")));

  const needsOperator = () => needing(commandEntries().map(([, entry]) => entry));

  function sync(options) {
    return serialJournal(journal, () => scanCommands(options));
  }

  // live() says whether the session may still dispatch and throws once it is lost.
  // stopOnUnknown ends the scan at the first command whose outcome is unknown.
  async function scanCommands({ maxCommands = 20, live, stopOnUnknown = false } = {}) {
    const summary = {
      announced: false,
      categories: false,
      schemas: 0,
      commands: [],
      needsOperator: [],
    };
    let halted = false;
    const take = async (item) => {
      if (live && !(await live())) return (halted = true), false;
      const settled = await settle(item, live);
      summary.commands.push(settled);
      if (stopOnUnknown && settled.state === "UNKNOWN") halted = true;
      return !halted;
    };
    for (const [, entry] of commandEntries())
      if (!SETTLED.includes(entry.state) &&
          !(entry.state === "APPLYING" && canWait(entry, entry.retryAt)) && !(await take(entry.command))) break;
    if (halted) {
      summary.needsOperator = needsOperator();
      return summary;
    }
    if (!guard) {
      const current = await announce(summary, live);
      if (!current || (await reportSchemas(current, summary, live)) === false) {
        summary.needsOperator = needsOperator();
        return summary;
      }
    } else if (await guard.blocked()) {
      summary.needsOperator = needsOperator();
      return summary;
    }
    const budget = () => maxCommands - summary.commands.length;
    const retries = [];
    const fresh = [];
    scan: for await (const page of walk("openCommands", PAGE))
      for (const item of page.items) {
        if (budget() <= 0) break scan;
        const previous = journal.get(commandKey(item.commandId));
        const waits = item.retryAfter && Date.parse(item.retryAfter) > clock().getTime();
        if (item.status !== "PENDING" || waits) continue;
        if (guard && item.accountId !== accountId) throw new Error("Command account mismatch");
        if (!previous) fresh.push(item);
        else if (previous.state === "REFUSED") retries.push(item);
        // Closing the iterator early keeps its cursor before unprocessed work.
        if (fresh.length >= budget()) break scan;
      }
    // Alternate queues, including across single-command scans.
    const lastAttempt = (item) => journal.get(commandKey(item.commandId)).attemptedAt ?? 0;
    retries.sort((a, b) => lastAttempt(a) - lastAttempt(b));
    const turn = keyOf("turn");
    let retry = journal.get(turn)?.retry ?? false;
    const competing = fresh.length && retries.length;
    while (budget() > 0 && (fresh.length || retries.length)) {
      const item = (retry ? retries : fresh).shift() ?? (retry ? fresh : retries).shift();
      if (!(await take(item))) break;
      if (guard && (await guard.blocked())) break;
      retry = !retry;
    }
    if (competing) journal.put(turn, { retry });
    summary.needsOperator = needsOperator();
    return summary;
  }

  async function observeStock({ listingId, externalOfferId, expectedAssignment = undefined }) {
    const before = await marketplace.offer(externalOfferId);
    if (!before) throw new Error("The marketplace has no such offer");
    if (!Number.isSafeInteger(before.quantity)) throw new Error("Stock not observable");
    // Cover the account through the first read, including retired offers.
    const observedAt = clock().toISOString();
    const sold = await marketplace.sales();
    const seen = await marketplace.offer(externalOfferId);
    if (!Number.isSafeInteger(seen?.quantity)) throw new Error("Stock not observable");
    const reconciled =
      seen.version === before.version &&
      Array.isArray(sold) && sold.every((sale) => journal.get(keyOf("sale", sale.id))?.state === "DONE");
    const { assignmentRevision } = await listings.effectiveCapabilities({ accountId });
    if (expectedAssignment !== undefined && assignmentRevision !== expectedAssignment)
      throw new Error("Stock assignment changed during observation");
    const observedStock = {
      quantity: seen.quantity,
      sourceVersion: seen.version,
      observedAt,
    };
    await listings.observeStock({
      accountId,
      assignmentRevision,
      listingId,
      namespace: identity.namespace,
      externalOfferId,
      observedStock,
      ...(reconciled && { salesReconciledThrough: observedAt }),
    });
    return { ...observedStock, reconciled };
  }

  async function importOffers({ session, pass, pageSize = 200 }) {
    if (!/^[a-f0-9]{24}$/.test(session?.id ?? "") || session.accountId !== accountId ||
        !config.integrationId || session.candidateId !== config.integrationId)
      throw new Error("Import session does not match the configured account and integration");
    const sessionId = session.id;
    if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > 200 || ![1, 2].includes(pass))
      throw new Error("Expected pass 1 or 2 and a page size between 1 and 200");
    const offers = [];
    for (let after = null; ; ) {
      const page = await marketplace.offers({ after, limit: 100 });
      offers.push(...page.items);
      if ((page.next !== null && page.next === after) || offers.length > MAX_OFFERS)
        throw new Error("The marketplace offer list does not end");
      if (page.next === null) break;
      after = page.next;
    }
    const observedAt = clock().toISOString();
    const stable = offers.map((offer) => ({
      namespace: identity.namespace,
      externalOfferId: offer.id,
      fingerprint: digest([offer.title, offer.sku, offer.state, offer.price]).slice(0, 32),
      ...(offer.sku && { sku: offer.sku }),
      state: offer.state,
      ...(isMoney(offer.price) && { price: { ...offer.price } }),
    }));
    const checkpoint = digest(stable);
    const pages = chunk(stable, pageSize);
    if (pages.length > 500) throw new Error("Imports support at most 500 pages");
    for (const [page, rows] of pages.entries()) {
      const final = page === pages.length - 1;
      const key = keyOf("import", sessionId, pass, page);
      const sent = digest({ checkpoint, rows, final });
      const known = journal.get(key);
      if (known && known.state !== "REFUSED" && known.sent !== sent)
        throw new Error("The marketplace changed during the import. Cancel the session and start again");
      if (known?.state === "DONE") continue;
      const timestamp = known?.state === "SENDING" ? known.observedAt : observedAt;
      await record(key, { state: "SENDING", sent, observedAt: timestamp });
      try {
        const receipt = await listings.submitImportPage({
          sessionId,
          pass,
          page,
          final,
          checkpoint,
          kinds: [KIND],
          offers: rows.map((row) => ({
            ...row,
            ...(row.price && { price: { ...row.price, observedAt: timestamp } }),
          })),
        });
        if (receipt?.sessionId !== sessionId || receipt.pass !== pass ||
            receipt.nextPage !== page + 1 || receipt.complete !== final)
          throw new Error("Missing or inconsistent import receipt");
      } catch (error) {
        if (!isOutcomeUnknown(error))
          await record(key, { state: "REFUSED", sent, reason: error.code });
        throw error;
      }
      await record(key, { state: "DONE", sent });
    }
    return { pass, pages: pages.length, offers: stable.length };
  }

  async function verifyAccount(document = saleDocument({
    id: "doctor-probe", soldAt: clock().toISOString(), currency: "PLN", quantity: 1,
    sku: "probe", unitPrice: 100, taxRate: 0, title: "Probe", offerId: "probe",
  }, identity)) {
    const checked = await cmssy.sales.check(document);
    if (checked.accountId !== accountId)
      throw new Error("Marketplace identity does not match CMSSY_ACCOUNT_ID");
  }

  async function importSale(saleId) {
    const sale = await marketplace.sale(saleId);
    if (!sale) throw new Error("The marketplace has no such sale");
    const document = marketplace.documentForSale
      ? await marketplace.documentForSale(sale)
      : saleDocument(sale, identity);
    if (document?.saleId !== saleId ||
        document.source?.marketplace !== identity.marketplace ||
        document.source.account !== identity.account ||
        !document.lines?.length ||
        document.lines.some((line) => line.offer?.namespace !== identity.namespace))
      throw new Error("Sale identity does not match the marketplace");
    const key = keyOf("sale", saleId);
    const sent = digest(document);
    const known = journal.get(key);
    if (known && known.state !== "REFUSED" && known.sent !== sent) {
      // Recheck the assignment without submitting a document known to conflict.
      await verifyAccount();
      throw new SaleChangedError("The sale changed on the marketplace after its import began");
    }
    await verifyAccount(document);
    if (known?.state === "DONE") return known.sale;
    let imported =
      ["SENDING", "WAITING"].includes(known?.state)
        ? await cmssy.sales.result({ source: document.source, saleId, offerSource: true })
        : null;
    if (!imported) {
      await record(key, { state: "SENDING", sent });
      try {
        imported = await cmssy.sales.import({ document, stock: { mode: "LOCAL" }, offerSource: true });
      } catch (error) {
        if (!isOutcomeUnknown(error))
          await record(key, { state: "REFUSED", sent, reason: error.code });
        throw error;
      }
    }
    const view = {
      saleId,
      status: imported.status,
      orderId: imported.orderId,
      ...(imported.blocked && { blocked: true }),
      offers: imported.lines.map((line) => line.offerSource?.status ?? "UNKNOWN"),
    };
    const attributed = !marketplace.documentForSale ||
      (view.offers.length === document.lines.length && view.offers.every((status) => status === "MATCHED"));
    const complete = imported.status === "IMPORTED" && imported.orderId && !imported.blocked && attributed;
    await record(key, { state: complete ? "DONE" : "WAITING", sent, sale: view });
    return view;
  }

  async function doctor() {
    const checks = [
      {
        name: "config",
        status: "PASS",
        detail: `workspace ${workspaceId}, account ${accountId}`,
      },
    ];
    const probe = async (name, run) => {
      try {
        checks.push({ name, status: "PASS", ...(await run()) });
      } catch (error) {
        checks.push({
          name,
          status: "FAIL",
          detail: describeError(error, [config.token]),
        });
      }
    };
    let capabilities;
    await probe("listings:read or listings:schema", async () => {
      capabilities = await listings.effectiveCapabilities({ accountId });
      const { assignmentRevision, declarationRevision, status } = capabilities;
      return {
        detail: `assignment ${assignmentRevision}, declaration ${declarationRevision}, ${status}`,
      };
    });
    await probe("contract versions", async () => {
      if (!capabilities) throw new Error("capabilities were not read");
      const { contractVersion, priceContractVersion, stockContractVersion } = capabilities;
      if (contractVersion !== CONTRACT)
        throw new Error("unsupported listing contract " + contractVersion);
      return declared(capabilities, declaration)
        ? {
            detail: `listing ${contractVersion}, price ${priceContractVersion}, stock ${stockContractVersion}`,
          }
        : { status: "WARN", detail: "declaration differs: the next sync announces it" };
    });
    await probe("listings:commands", async () => {
      const page = await listings.openCommands({ accountId, first: 1 });
      return { detail: page.items.length ? "open commands wait" : "no open commands" };
    });
    await probe("listings:schema", async () => {
      const page = await listings.schemaRequests({ accountId, first: 1 });
      return { detail: "category generation " + page.generation };
    });
    await probe("sales:import", async () => {
      const { marketplace: name, account } = identity;
      await verifyAccount();
      return { detail: `${name}/${account} is assigned` };
    });
    checks.push(
      {
        name: "listings:import",
        status: "UNVERIFIED",
        detail: "write-only: the first import page proves it",
      },
      {
        name: "catalog:content",
        status: "UNVERIFIED",
        detail: "the first PUBLISH or UPDATE_CONTENT claim proves it",
      },
    );
    const unknown = commandEntries().filter(([, entry]) => entry.state === "UNKNOWN");
    checks.push({
      name: "journal",
      status: unknown.length ? "WARN" : "PASS",
      detail: unknown.length + " commands need an operator",
    });
    return { ok: checks.every((check) => check.status !== "FAIL"), checks };
  }

  const inFlight = () => commandEntries().filter(([, entry]) => !SETTLED.includes(entry.state)).length;
  const pending = () => open(commandEntries().map(([, entry]) => entry));
  const waiting = () => waitingFor(commandEntries().map(([, entry]) => entry));
  return { doctor, verifyAccount, sync, observeStock, importOffers, importSale, refreshDecision, unresolved: needsOperator, inFlight, pending, waiting };
}
