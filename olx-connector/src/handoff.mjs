// @ts-check
import { digest } from "../../channel-connector/src/config.mjs";
import {
  coalesce,
  assignedReader,
  MAX_ROWS,
  previewPages,
} from "./preview-pages.mjs";
import {
  approvedPage,
  readApprovedCatalog,
  verifiedTarget,
} from "./approved-catalog.mjs";
import { readSkuMap } from "./discovery-sku.mjs";
import { editable, readManaged } from "./adverts.mjs";
import { discoveryOffer } from "./discovery-offer.mjs";
import { identifier, OlxError, OlxAdvertMissing } from "./olx.mjs";

// Index outstanding intents once per open journal, including after a restart.
const unresolved = new WeakMap();
const runningBatches = new WeakMap();
export function pendingAdverts(journal) {
  let index = unresolved.get(journal);
  if (!index) {
    index = new Map();
    for (const [key, entry] of journal.entries()) {
      // Visibility writes remain parked through the second read and report.
      if (
        key.startsWith("write:") &&
        entry.link?.approval &&
        (!entry.result || entry.snapshot || entry.state === "ENDED")
      )
        index.set(entry.link.id, key.slice("write:".length));
    }
    unresolved.set(journal, index);
  }
  return index;
}

// The command journal already persists validated operator decisions. Do not
// duplicate that commit in a second record which could be lost on restart.
export function hasPendingWrite(journal, id) {
  const key = pendingAdverts(journal).get(id);
  if (!key) return false;
  const decision = journal.get(key);
  const { link } = journal.get("write:" + key);
  return !(
    decision?.state === "DONE" &&
    ["SUCCEEDED", "REJECTED"].includes(decision.outcome) &&
    decision.command?.listingId === link.listingId &&
    decision.command?.assignmentRevision === link.assignmentRevision
  );
}

// A confirmed PUT can outlive a stale readback. Dispatch reconciles that
// intent against OLX before its next write. Do not trust the old link meanwhile.
export function contentIsCurrent(journal, link) {
  const key = pendingAdverts(journal).get(link.id);
  if (!key) return true;
  const decision = journal.get(key);
  if (
    decision?.outcome !== "SUCCEEDED" ||
    decision.command?.operation !== "UPDATE_CONTENT"
  )
    return true;
  const saved = journal.get("write:" + key).link;
  return saved.approval !== link.approval || saved.content === link.content;
}

function check(condition) {
  if (!condition) throw new OlxError("OLX handoff changed or unavailable");
}

// The operator supplies a reviewed mapping from the activated catalog.
// The digest ties consent to a snapshot. It never authorizes an OLX write.
export function createHandoff({
  config,
  partner,
  cmssy,
  journal,
  scope,
  clock,
}) {
  const identity = partner.identity();
  const { workspaceId, integrationId, accountId } = config;

  async function assigned(revision, { allowRetired = false } = {}) {
    const current = await cmssy.listings.effectiveCapabilities({ accountId });
    // Retired adverts can still appear in the change feed after reassignment.
    if (
      allowRetired &&
      Number.isSafeInteger(current?.assignmentRevision) &&
      current.assignmentRevision > revision
    )
      return false;
    check(
      current?.status === "READY" && current.assignmentRevision === revision,
    );
    return true;
  }

  function validateTarget({
    workspaceId: workspace,
    integrationId: integration,
    accountId: account,
    sellerId,
    assignmentRevision,
    listingId,
    externalOfferId: id,
    sku,
    fingerprint,
  }) {
    check(
      [workspaceId, integrationId, accountId].every(
        (id) => typeof id === "string" && /^[a-f0-9]{24}$/.test(id),
      ) &&
        workspace === workspaceId &&
        integration === integrationId &&
        account === accountId &&
        identity.marketplace === "olx" &&
        identity.namespace === "adverts" &&
        sellerId === identity.account &&
        identifier(id) === id &&
        Number.isSafeInteger(assignmentRevision) &&
        assignmentRevision > 0 &&
        typeof fingerprint === "string" &&
        /^[a-f0-9]{64}$/.test(fingerprint) &&
        typeof listingId === "string" &&
        /^[a-f0-9]{24}$/.test(listingId) &&
        typeof sku === "string" &&
        sku.length > 0 &&
        sku.length <= 256 &&
        sku === sku.trim() &&
        sku === sku.normalize("NFC") &&
        !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(sku),
    );
    return { id, sku, listingId, assignmentRevision, fingerprint };
  }

  function snapshot(
    row,
    { id, sku, listingId, assignmentRevision, fingerprint },
  ) {
    const offer = discoveryOffer(row, clock().toISOString());
    check(
      offer.externalOfferId === id &&
        offer.state === "ACTIVE" &&
        offer.fingerprint === fingerprint &&
        offer.categoryId !== null &&
        (row.external_id == null || typeof row.external_id === "string"),
    );
    const link = {
      id,
      sku,
      listingId,
      assignmentRevision,
      reference: digest(row.external_id ?? null),
      content: digest(editable(row)),
    };
    const seen = readManaged(row, link);
    const approval = digest([
      "olx-handoff-v1",
      scope,
      link,
      fingerprint,
      seen.version,
    ]);
    return { link, approval, seen };
  }

  async function inspect(input) {
    const target = validateTarget(input ?? {});
    const read = assignedReader(partner, () =>
      assigned(target.assignmentRevision),
    );
    return snapshot((await read("adverts/" + target.id))?.data, target);
  }

  async function previewExisting(input) {
    const { approval, seen } = await inspect(input);
    return { approval, ...seen };
  }

  function attachmentStatus({ link, approval }) {
    const previous = journal.get("advert:" + link.id);
    if (!previous) return "READY";
    // Successful content updates keep the original approval. A seller can
    // restore an older version without matching our last confirmed write.
    if (previous.approval === approval)
      return previous.content === link.content &&
        contentIsCurrent(journal, previous)
        ? "ALREADY_ATTACHED"
        : "REVIEW";
    // Re-consent after reassignment cannot repurpose another product or
    // sidestep the unresolved result of a previous write.
    return previous.approval &&
      previous.assignmentRevision < link.assignmentRevision &&
      previous.listingId === link.listingId &&
      previous.sku === link.sku &&
      previous.reference === link.reference &&
      !hasPendingWrite(journal, link.id)
      ? "READY"
      : "REVIEW";
  }

  function batchResult(candidate) {
    if (candidate === undefined) return { code: "NOT_FOUND" };
    if (!candidate || hasPendingWrite(journal, candidate.link.id))
      return { code: "REVIEW" };
    const code = attachmentStatus(candidate);
    return code === "REVIEW"
      ? { code }
      : { code, approval: candidate.approval };
  }

  function validateSelection(targets) {
    check(
      Array.isArray(targets) && targets.length && targets.length <= MAX_ROWS,
    );
    const selection = new Map();
    const listings = new Set();
    const revision = targets[0]?.assignmentRevision;
    for (const input of targets) {
      const target = validateTarget(input ?? {});
      check(
        target.assignmentRevision === revision &&
          !selection.has(target.id) &&
          !listings.has(target.listingId),
      );
      selection.set(target.id, target);
      listings.add(target.listingId);
    }
    return { selection, revision };
  }

  function candidateFor(row, target) {
    try {
      const { link, approval } = snapshot(row, target);
      return { link, approval };
    } catch (error) {
      if (!(error instanceof OlxError)) throw error;
      return null;
    }
  }

  // Never infer a product from the seller reference. The host supplies the
  // reviewed targets, and attachExisting still re-reads each exact advert.
  function previewExistingBatch(targets, serialize) {
    const { selection, revision } = validateSelection(targets);
    return previewPages({
      selection,
      serialize,
      requireValid: check,
      read: assignedReader(partner, () => assigned(revision)),
      inspect: candidateFor,
      complete(result) {
        const counts = {};
        const items = [];
        for (const [externalOfferId, { listingId, sku }] of selection) {
          const item = batchResult(result(externalOfferId));
          counts[item.code] = (counts[item.code] ?? 0) + 1;
          items.push({ externalOfferId, listingId, sku, ...item });
        }
        return { counts, items };
      },
    });
  }

  async function previewApprovedCatalog(
    { env, approvalFingerprint },
    serialize,
  ) {
    check(identity.marketplace === "olx" && identity.namespace === "adverts");
    const sellerId = identity.account;
    const skuMap = readSkuMap(config, sellerId, env);
    const current = await cmssy.listings.effectiveCapabilities({ accountId });
    check(current?.status === "READY" && skuMap);
    const assignmentRevision = current.assignmentRevision;
    const scope = { config, sellerId, assignmentRevision };
    const load = (expectedSetId = null) =>
      readApprovedCatalog({
        ...scope,
        skuMap,
        expectedSetId,
        readPage: (input) =>
          approvedPage(cmssy, {
            ...input,
            source: { marketplace: "olx", account: sellerId },
            approvalFingerprint,
          }),
      });
    const { links, setId } = await load();
    check(links.length);
    const selection = new Map(
      links.map((link) => [link.externalOfferId, link]),
    );
    const seen = new Set();
    const ambiguous = new Set();
    for (const { listingId } of links) {
      if (seen.has(listingId)) ambiguous.add(listingId);
      seen.add(listingId);
    }
    const finish = serialize(async (result) => {
      await assigned(assignmentRevision);
      const counts = {};
      const items = [];
      const rows = [];
      for (const { externalOfferId, listingId, sku } of links) {
        const candidate = result(externalOfferId);
        const { code, approval } = batchResult(candidate);
        counts[code] = (counts[code] ?? 0) + 1;
        items.push({ externalOfferId, listingId, sku, code });
        if (code === "READY") rows.push({ target: candidate.target, approval });
      }
      return { setId, counts, items, rows };
    });
    return previewPages({
      selection,
      // previewPages coalesces calls on this handle. Queue only the OLX read
      // and the final journal decision, never the loop over Cmssy pages.
      serialize: (fn) => fn,
      requireValid: check,
      read: serialize(
        assignedReader(partner, () => assigned(assignmentRevision)),
      ),
      inspect(row, link) {
        if (ambiguous.has(link.listingId)) return null;
        try {
          const target = verifiedTarget({
            ...scope,
            link,
            row,
            observedAt: clock().toISOString(),
          });
          const candidate = candidateFor(row, validateTarget(target));
          return candidate && { ...candidate, target };
        } catch (error) {
          if (!(error instanceof OlxError)) throw error;
          return null;
        }
      },
      async complete(result) {
        // A seller scan can take hours. Verify every page again before
        // returning any candidates. This is still only an observation.
        const live = await load(setId);
        check(
          live.links.length === links.length &&
            live.links.every(
              (link, i) =>
                link.externalOfferId === links[i].externalOfferId &&
                link.listingId === links[i].listingId &&
                link.mark === links[i].mark,
            ),
        );
        return finish(result);
      },
    });
  }

  async function attachExisting(input, approval) {
    const snapshot = await inspect(input);
    check(snapshot.approval === approval);
    const key = "advert:" + snapshot.link.id;
    const status = attachmentStatus(snapshot);
    check(status !== "REVIEW");
    if (status === "ALREADY_ATTACHED") return false;
    journal.put(key, { ...snapshot.link, approval });
    return true;
  }

  // The host keeps the approved input. The journal stores a scope-bound plan
  // digest, not a second catalog. No remote write or automatic publication.
  function attachExistingBatch(input, serialize) {
    const { batchId, rows } = input ?? {};
    check(
      typeof batchId === "string" &&
        /^[0-9a-f]{32}$/.test(batchId) &&
        Array.isArray(rows) &&
        rows.length > 0 &&
        rows.length <= MAX_ROWS,
    );
    const { selection, revision } = validateSelection(
      rows.map((row) => row?.target),
    );
    const entries = Array.from(selection.values(), (target, i) => {
      const approval = rows[i].approval;
      check(typeof approval === "string" && /^[a-f0-9]{64}$/.test(approval));
      return { target, approval };
    });
    const key = "handoff:" + batchId;
    const plan = digest(["olx-attach-v1", scope, batchId, entries]);
    const read = assignedReader(partner, () => assigned(revision));
    const items = [];
    const counts = {};
    const total = entries.length;

    async function verify() {
      await assigned(revision);
      await partner.verifySeller();
      await assigned(revision);
    }
    const start = serialize(async () => {
      const previous = journal.get(key);
      check(previous === undefined || previous === plan);
      await verify();
      if (previous === undefined) journal.put(key, plan);
      // Two handles may resume the same plan. Do not enqueue an immediate
      // second attempt behind an in-flight request that may return 429.
      let active = runningBatches.get(journal);
      if (!active) {
        active = new Set();
        runningBatches.set(journal, active);
      }
      const advance = serialize(next);
      return {
        next: coalesce(async () => {
          if (active.has(batchId))
            throw new OlxError("OLX batch step in progress");
          active.add(batchId);
          try {
            return await advance();
          } finally {
            active.delete(batchId);
          }
        }),
      };
    });

    // A recorded result describes a local commit, never current availability.
    function recorded({ target, approval }) {
      const { id } = target;
      const result = journal.get(key + ":" + id);
      if (result === "REVIEW") return "REVIEW";
      const link = journal.get("advert:" + id);
      if (link?.handoffPlan !== plan && result !== "ALREADY_ATTACHED")
        return null;
      return link?.approval === approval &&
        link.id === id &&
        link.sku === target.sku &&
        link.listingId === target.listingId &&
        link.assignmentRevision === revision &&
        !hasPendingWrite(journal, id) &&
        contentIsCurrent(journal, link)
        ? "RECORDED"
        : "REVIEW";
    }

    async function apply({ target, approval }) {
      const { id } = target;
      let response;
      try {
        response = await read("adverts/" + id);
      } catch (error) {
        if (!(error instanceof OlxAdvertMissing)) throw error;
        await assigned(revision);
      }
      const candidate = candidateFor(response?.data, target);
      const status =
        candidate?.approval === approval
          ? batchResult(candidate).code
          : "REVIEW";
      if (status === "READY") {
        // Receipt and binding land in one fsynced record. No cursor can
        // get ahead of a failed commit or fall behind a successful one.
        journal.put("advert:" + id, {
          ...candidate.link,
          approval,
          handoffPlan: plan,
        });
        return "ATTACHED";
      }
      // Preserve an earlier batch's receipt when this link already exists.
      journal.put(key + ":" + id, status);
      return status;
    }

    function append(id, code) {
      items.push({ externalOfferId: id, code });
      counts[code] = (counts[code] ?? 0) + 1;
    }

    async function next() {
      check(items.length < total && journal.get(key) === plan);
      const entry = entries[items.length];
      if (recorded(entry)) {
        await verify();
        // Keep replay bounded and leave room for sales and withdrawals.
        const end = Math.min(items.length + 50, total);
        while (items.length < end) {
          const row = entries[items.length];
          const code = recorded(row);
          if (!code) break;
          append(row.target.id, code);
        }
      } else {
        append(entry.target.id, await apply(entry));
      }
      const checked = items.length;
      return checked === total
        ? { done: true, checked, total, counts, items }
        : { done: false, checked, total };
    }
    return start();
  }

  return {
    previewExisting,
    previewExistingBatch,
    previewApprovedCatalog,
    attachExisting,
    attachExistingBatch,
    assigned,
  };
}
