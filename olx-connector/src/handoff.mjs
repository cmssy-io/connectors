// @ts-check
import { digest } from "../../channel-connector/src/config.mjs";
import { editable, readManaged } from "./adverts.mjs";
import { discoveryOffer } from "./discovery-offer.mjs";
import { identifier, OlxError } from "./olx.mjs";

// Index outstanding intents once per open journal, including after a restart.
const unresolved = new WeakMap();
export function pendingAdverts(journal) {
  let index = unresolved.get(journal);
  if (!index) {
    index = new Map();
    for (const [key, entry] of journal.entries()) {
      if (key.startsWith("write:") && entry.link?.approval && !entry.result)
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

  async function inspect({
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
        typeof listingId === "string" &&
        /^[a-f0-9]{24}$/.test(listingId) &&
        typeof sku === "string" &&
        sku.length > 0 &&
        sku.length <= 256 &&
        sku === sku.trim() &&
        sku === sku.normalize("NFC") &&
        !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(sku),
    );
    await assigned(assignmentRevision);
    const row = (await partner.request("GET", "adverts/" + id))?.data;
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
    await assigned(assignmentRevision);
    return { link, approval, seen };
  }

  async function previewExisting(input) {
    const { approval, seen } = await inspect(input);
    return { approval, ...seen };
  }

  async function attachExisting(input, approval) {
    const snapshot = await inspect(input);
    check(snapshot.approval === approval);
    const key = "advert:" + snapshot.link.id;
    const previous = journal.get(key);
    if (previous) {
      if (previous.approval === approval) return false;
      // Re-consent after reassignment cannot repurpose another product or
      // sidestep the unresolved result of a previous write.
      check(
        previous.approval &&
          previous.assignmentRevision < snapshot.link.assignmentRevision &&
          previous.listingId === snapshot.link.listingId &&
          previous.sku === snapshot.link.sku &&
          previous.reference === snapshot.link.reference &&
          !hasPendingWrite(journal, snapshot.link.id),
      );
    }
    journal.put(key, { ...snapshot.link, approval });
    return true;
  }
  return { previewExisting, attachExisting, assigned };
}
