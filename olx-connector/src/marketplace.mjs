// @ts-check
import { digest } from "../../channel-connector/src/config.mjs";
import { hasPendingWrite, pendingAdverts } from "./handoff.mjs";
import { OlxError, identifier } from "./olx.mjs";
import {
  createBody,
  editable,
  planUpdate,
  readManaged,
  requireAction,
  visibilityChange,
} from "./adverts.mjs";

const writes = new WeakMap();

export function createMarketplace({
  partner,
  journal,
  profile,
  available,
  allowIncrease,
  visibilityEvidence = undefined,
  assigned,
  reconciled,
  clock = () => new Date(),
}) {
  const identity = partner.identity();
  const supportsVisibility =
    partner.conditional === true && typeof visibilityEvidence === "function";
  const linkKey = (id) => "advert:" + identifier(id);
  function binding(id) {
    const saved = journal.get(linkKey(id));
    if (!saved?.pendingEnd) return saved;
    // Resolve from the durable decision, including after a lost report and restart.
    const { pendingEnd, ...ended } = saved;
    const decision = journal.get(pendingEnd.key);
    return decision?.state === "DONE" && decision.outcome === "REJECTED"
      ? { ...ended, pause: pendingEnd.pause }
      : ended;
  }
  const get = (path) => partner.request("GET", path);
  const detail = async (id) => (await get("adverts/" + identifier(id)))?.data;

  async function offer(id, { feed = false, visibilityKey = undefined } = {}) {
    const link = binding(id);
    if (
      link?.approval &&
      !(await assigned(link.assignmentRevision, { allowRetired: feed }))
    )
      return null;
    if (!link) return null;
    const row = await detail(id);
    if (visibilityKey) {
      const intent = journal.get("write:" + visibilityKey);
      if (!intent || (intent.snapshot && intent.snapshot !== digest(row)))
        return null;
    }
    return readManaged(row, link, { observation: feed || !!visibilityKey });
  }

  // Persist the intent before dispatch. A lost POST can only be resolved by a unique match.
  async function result(key, { action = undefined } = {}) {
    const entry = journal.get("write:" + key);
    if (!entry || (action && digest(action) !== entry.sent)) return null;
    if (entry.link.approval) {
      if (journal.get(key)?.outcome === "REJECTED") return null;
      await assigned(entry.link.assignmentRevision);
    }
    if (entry.result) return entry.result;
    if (entry.snapshot && !entry.acknowledged && !entry.localEnd) return null;
    let { link } = entry;
    if (!link.id) {
      const rows = (
        await get(
          "adverts?external_id=" +
            encodeURIComponent(link.externalId) +
            "&limit=2",
        )
      )?.data;
      if (
        !Array.isArray(rows) ||
        rows.length !== 1 ||
        String(rows[0].external_id) !== link.externalId
      )
        return null;
      link = { ...link, id: identifier(rows[0].id) };
    }
    const previous = binding(link.id);
    if (
      previous &&
      (previous.approval !== link.approval ||
        previous.externalId !== link.externalId ||
        previous.sku !== link.sku)
    )
      return null;
    const row = await detail(link.id);
    const seen = readManaged(row, link, { observation: true });
    if (
      (entry.snapshot && digest(row) !== entry.snapshot) ||
      seen.state !== entry.state ||
      digest(editable(row)) !== link.content ||
      (entry.amount != null && seen.price.amountMinor !== entry.amount) ||
      (entry.quantity != null && seen.quantity !== entry.quantity)
    )
      return null;
    const receipt = {
      namespace: identity.namespace,
      externalOfferId: link.id,
      ...(entry.state === "ENDED" && { confirmEnded: true }),
    };
    if (link.approval && binding(link.id)?.approval !== link.approval)
      return null;
    if (entry.state === "PAUSED")
      link = { ...link, pause: { ...link.pause, at: clock().getTime() } };
    journal.put(linkKey(link.id), link);
    journal.put("write:" + key, { ...entry, link, result: receipt });
    if (link.approval && !entry.snapshot && entry.state !== "ENDED")
      pendingAdverts(journal).delete(link.id);
    return receipt;
  }

  async function dispatch(key, action, options = {}) {
    const { deadlineMs = Infinity, listingId, assignmentRevision } = options;
    const sent = digest(action);
    const known = journal.get("write:" + key);
    if (known) {
      if (known.sent !== sent) throw new OlxError("Conflicting OLX command");
      const receipt = await result(key);
      if (!receipt) throw new OlxError("OLX write pending review");
      return receipt;
    }
    let link, plan, preservedQuantity, before, transition;
    if (action.type === "CREATE") {
      const externalId = digest([identity, profile.scope, key]).slice(0, 32);
      const body = createBody(
        action.offer,
        profile,
        externalId,
        await available(action.offer.sku),
      );
      link = {
        sku: action.offer.sku,
        externalId,
        content: digest(editable(body)),
      };
      plan = { method: "POST", path: "adverts", body };
    } else {
      link = binding(action.offerId);
      requireAction(link);
      if (link.approval) {
        requireAction(
          link.listingId === listingId &&
            link.assignmentRevision === assignmentRevision,
        );
        await assigned(link.assignmentRevision);
      }
      const row = await detail(link.id);
      if (link.approval) {
        // Restore only the confirmed editorial snapshot. Quantity and price
        // can change independently after a successful content update.
        const pending = pendingAdverts(journal).get(link.id);
        const decision = pending && journal.get(pending);
        if (
          decision?.outcome === "SUCCEEDED" &&
          decision.command?.operation === "UPDATE_CONTENT" &&
          !hasPendingWrite(journal, link.id)
        ) {
          const intent = journal.get("write:" + pending);
          const saved = intent.link;
          if (saved.approval === link.approval) {
            readManaged(row, saved);
            requireAction(digest(editable(row)) === saved.content);
            if (saved.content !== link.content)
              journal.put(linkKey(link.id), saved);
            journal.put("write:" + pending, {
              ...intent,
              result: {
                namespace: identity.namespace,
                externalOfferId: link.id,
              },
            });
            pendingAdverts(journal).delete(link.id);
            link = saved;
          }
        }
      }
      before = digest(row);
      if (
        action.type === "STATE" &&
        action.state === "ENDED" &&
        link.approval &&
        link.pause?.snapshot === before
      ) {
        // Already inactive. Retire our right to resume without touching OLX.
        requireAction(
          !hasPendingWrite(journal, link.id) &&
            (await options.claimActive?.()) === true,
        );
        const { pause, ...ended } = link;
        journal.put("write:" + key, {
          sent,
          link: { ...ended, pendingEnd: { key, pause } },
          state: "ENDED",
          localEnd: true,
          snapshot: before,
        });
        pendingAdverts(journal).set(link.id, key);
        const receipt = await result(key);
        if (!receipt) throw new OlxError("OLX paused advert changed");
        return receipt;
      }
      if (action.type === "VISIBILITY") {
        requireAction(supportsVisibility);
        transition = visibilityChange({
          action,
          row,
          link,
          key,
          journal,
          command: journal.get(key)?.command,
        });
        plan = transition.plan;
      } else
        plan = await planUpdate({ action, row, link, allowIncrease, profile });
      if (action.type === "CONTENT")
        link = { ...link, content: digest(editable(plan.body)) };
      if (!plan) {
        const receipt = {
          namespace: identity.namespace,
          externalOfferId: link.id,
        };
        journal.put("write:" + key, { sent, link, result: receipt });
        return receipt;
      }
      if (
        plan.method === "PUT" &&
        action.type !== "QUANTITY" &&
        row.ad_delivery?.delivery_package_ids?.length
      ) {
        preservedQuantity = readManaged(row, link).quantity;
        requireAction(preservedQuantity !== null);
      }
      if (action.type === "QUANTITY" && action.quantity > 0) {
        const remaining = await available(link.sku);
        requireAction(
          Number.isSafeInteger(remaining) && action.quantity <= remaining,
        );
      }
      // The order sweep or operator decision can take time. Re-read before the PUT.
      if (!link.approval && digest(await detail(link.id)) !== before)
        throw new OlxError("OLX changed during preparation");
    }
    if (
      action.type === "CREATE" ||
      (action.type === "QUANTITY" && action.quantity > 0)
    )
      requireAction(reconciled());
    const entry = {
      sent,
      link,
      state:
        transition?.state ?? (action.type === "STATE" ? "ENDED" : "ACTIVE"),
      ...(transition && { snapshot: transition.snapshot }),
      amount: action.offer?.price?.amountMinor ?? action.price?.amountMinor,
      quantity:
        "quantity" in plan.body ? plan.body.quantity : preservedQuantity,
    };
    if (deadlineMs - clock().getTime() < 25000)
      throw new OlxError("OLX lease too short");
    function persistIntent() {
      journal.put("write:" + key, entry);
      if (link.approval) pendingAdverts(journal).set(link.id, key);
    }
    const ack = await partner.request(
      plan.method,
      plan.path,
      plan.body,
      async () => {
        if (link.approval) {
          await assigned(link.assignmentRevision);
          requireAction((await options.claimActive?.()) === true);
          requireAction(digest(await detail(link.id)) === before);
          requireAction((await options.claimActive?.()) === true);
          requireAction(deadlineMs - clock().getTime() >= 12000);
        }
        // The offline stock source is synchronous. Check again after seller verification.
        if (
          action.type === "CREATE" ||
          (action.type === "QUANTITY" && action.quantity > 0)
        ) {
          const current = available(link.sku);
          const required = entry.quantity ?? 1;
          requireAction(
            Number.isSafeInteger(current) &&
              current >= required &&
              reconciled(),
          );
        }
        if (link.approval) {
          requireAction(
            binding(link.id)?.approval === link.approval &&
              !hasPendingWrite(journal, link.id),
          );
        }
        if (!transition) persistIntent();
      },
      transition
        ? {
            expected: before,
            commit() {
              const evidence = visibilityEvidence({
                ...journal.get(key).command,
                offerId: link.id,
                sku: link.sku,
              });
              requireAction(reconciled());
              entry.link = transition.authorize(
                evidence,
                available(link.sku),
                clock().getTime(),
              );
              persistIntent();
            },
          }
        : undefined,
    );
    if (transition)
      journal.put("write:" + key, { ...entry, acknowledged: true });
    if (action.type === "CREATE" && ack?.data?.id != null)
      journal.put("write:" + key, {
        ...entry,
        link: { ...link, id: identifier(ack.data.id) },
      });
    const receipt = await result(key);
    if (!receipt) throw new OlxError("OLX readback mismatch");
    return receipt;
  }

  function apply(key, action, options) {
    const run = (writes.get(journal) ?? Promise.resolve()).then(() =>
      dispatch(key, action, options),
    );
    writes.set(
      journal,
      run.then(
        () => {},
        () => {},
      ),
    );
    return run;
  }
  return {
    supportsVisibility,
    identity: partner.identity,
    offer,
    apply,
    result,
    binding,
    categories: async () =>
      profile.categories.map(({ id, name, schemaVersion }) => ({
        id,
        name,
        schemaVersion,
        parentId: null,
      })),
    schema: async (id) => {
      const c = profile.categories.find((item) => item.id === id);
      return c ? { schema: c.schema, version: c.schemaVersion } : null;
    },
  };
}
