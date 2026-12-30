import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { describe, test } from "node:test";
import { sealSnapshot, violations } from "../src/contract.mjs";

const sha = (text) => createHash("sha256").update(text).digest("hex");
const SCOPE = { workspaceId: "ws_1", integrationId: "int_1", environment: "SANDBOX", accountId: "acct_1", stream: "orders" };
const intent = (operationId, payload = operationId, kind = "offer.publish") => ({ operationId, fingerprint: sha(payload), kind });
const FRESH = { restoreId: null, revision: 0, mode: "ACTIVE", blockReason: null, evidence: null, pending: 0, cursor: null, cycle: null };
const DIGEST_A = sha("stock-a");
const DIGEST_B = sha("stock-b");

const rejects = (promise, code, why) =>
  assert.rejects(promise, (error) => {
    assert.equal(error.code, code, why);
    return true;
  }, why);

async function sound(store, why) {
  const { partitions } = await store.snapshot();
  for (const partition of partitions) assert.deepEqual(violations(partition), [], why);
  return partitions;
}

// Adapter contract: create() returns a new, empty, isolated store on every call.
export function progressStoreConformance({ name, create }) {
  describe(`progress store conformance: ${name}`, () => {
    test("an untouched partition reads as revision 0 and stores nothing", async () => {
      const store = await create();
      assert.deepEqual(await store.scope(SCOPE).read(), FRESH, "A partition nobody wrote must read as the fresh state, or a caller cannot form its first revision precondition.");
      assert.equal(await store.scope(SCOPE).receipt("op-1"), null, "An unknown operation must read as null, not as a receipt.");
      assert.deepEqual((await store.snapshot()).partitions, [], "Reading must not create a partition; a read-created head would show up in every backup.");
    });

    test("an intent is durable before any effect and one operationId means one request", async () => {
      const store = await create();
      const part = store.scope(SCOPE);
      const first = await part.begin(intent("op-1"));
      const receipt = { operationId: "op-1", fingerprint: sha("op-1"), kind: "offer.publish", status: "PENDING", result: null, intentRevision: 1, outcomeRevision: null };
      assert.deepEqual(first, { created: true, revision: 1, receipt }, "begin must persist a PENDING receipt and report the revision it created.");
      assert.deepEqual(await part.receipt("op-1"), receipt, "The stored receipt must equal the returned one; the returned value alone proves nothing after a crash.");
      assert.deepEqual(await part.begin(intent("op-1")), { created: false, revision: 1, receipt }, "A retry with identical input must return the stored receipt without a new revision, or a lost response would double-dispatch.");
      await rejects(part.begin(intent("op-1", "other payload")), "FINGERPRINT_CONFLICT", "Reusing an operationId with a different request fingerprint must be refused.");
      await rejects(part.begin(intent("op-1", "op-1", "offer.end")), "FINGERPRINT_CONFLICT", "Reusing an operationId for a different kind of operation must be refused.");
      assert.deepEqual(await part.read(), { ...FRESH, revision: 1, pending: 1 }, "Refused or repeated intents must not change the partition.");
      assert.deepEqual(await part.pending(), [receipt], "pending() must list exactly the unresolved receipts.");
      await sound(store, "State invariants must hold after intents.");
    });

    test("a commit applies outcome, mapping and progress together under a revision precondition", async () => {
      const store = await create();
      const part = store.scope(SCOPE);
      await part.begin(intent("op-1"));
      const change = { outcomes: [{ operationId: "op-1", status: "SUCCEEDED", result: { remoteId: "offer-9" } }], mappings: [{ localId: "sku-1", remoteId: "offer-9" }], cursor: "evt-10" };
      await rejects(part.commit({ expectedRevision: 0, ...change }), "REVISION_CONFLICT", "A commit carrying a stale revision must be refused; a stale writer could otherwise overwrite newer progress.");
      assert.deepEqual([await part.read(), (await part.receipt("op-1")).status, await part.mapping("sku-1")], [{ ...FRESH, revision: 1, pending: 1 }, "PENDING", null], "A refused commit must leave receipt, mapping and cursor untouched.");
      assert.deepEqual(await part.commit({ expectedRevision: 1, ...change }), { ...FRESH, revision: 2, cursor: "evt-10" }, "A commit at the current revision must resolve the outcome and advance the cursor in one step.");
      assert.deepEqual(await part.receipt("op-1"), { operationId: "op-1", fingerprint: sha("op-1"), kind: "offer.publish", status: "SUCCEEDED", result: { remoteId: "offer-9", code: null }, intentRevision: 1, outcomeRevision: 2 }, "The resolved receipt must carry the outcome and the revision that committed it.");
      assert.equal(await part.mapping("sku-1"), "offer-9", "The mapping must be stored by the same commit as the outcome.");
      await rejects(part.commit({ expectedRevision: 2, outcomes: [{ operationId: "op-1", status: "FAILED" }] }), "NOT_PENDING", "A resolved operation must not be resolved again with a different outcome.");
      assert.deepEqual(await part.begin(intent("op-1")), { created: false, revision: 2, receipt: await part.receipt("op-1") }, "A retry after resolution must return the persisted result instead of a new intent.");
      await sound(store, "State invariants must hold after a commit.");
    });

    test("progress cannot advance over unresolved work", async () => {
      const store = await create();
      const part = store.scope(SCOPE);
      await part.begin(intent("op-1"));
      await part.begin(intent("op-2"));
      await rejects(part.commit({ expectedRevision: 2, cursor: "evt-1" }), "UNRESOLVED", "The cursor must not move while an intent is pending: its effect may or may not have happened.");
      await rejects(part.commit({ expectedRevision: 2, cycle: { digest: DIGEST_A, offset: 10, total: 30 } }), "UNRESOLVED", "The stock cycle must not move while an intent is pending.");
      await rejects(part.commit({ expectedRevision: 2, cursor: "evt-1", outcomes: [{ operationId: "op-1", status: "SUCCEEDED" }] }), "UNRESOLVED", "Resolving one of two pending intents must not unlock the cursor.");
      assert.deepEqual([(await part.receipt("op-1")).status, (await part.read()).cursor], ["PENDING", null], "The refused commit must roll back the outcome it carried.");
      const outcomes = [{ operationId: "op-1", status: "SUCCEEDED" }, { operationId: "op-2", status: "FAILED", result: { code: "REMOTE_REJECTED" } }];
      assert.deepEqual(await part.commit({ expectedRevision: 2, cursor: "evt-1", outcomes }), { ...FRESH, revision: 3, cursor: "evt-1" }, "Resolving every pending intent in the same commit must allow the cursor to advance.");
      assert.deepEqual((await part.receipt("op-2")).result, { remoteId: null, code: "REMOTE_REJECTED" }, "A failure must keep its stable code.");
      await part.begin(intent("op-3"));
      await rejects(part.commit({ expectedRevision: 4, outcomes: [{ operationId: "op-2", status: "SUCCEEDED" }] }), "NOT_PENDING", "A settled receipt must not be rewritten while a different intent is pending; the pending count alone cannot tell them apart.");
      assert.deepEqual([(await part.receipt("op-2")).status, (await part.read()).pending], ["FAILED", 1], "The refused rewrite must leave the settled outcome and the pending count as they were.");
      await sound(store, "State invariants must hold after refused outcomes.");
    });

    test("a failing commit stores nothing, in either order of its parts", async () => {
      const store = await create();
      const part = store.scope(SCOPE);
      await part.commit({ expectedRevision: 0, mappings: [{ localId: "sku-1", remoteId: "offer-1" }] });
      await part.begin(intent("op-1"));
      const before = await sound(store, "State invariants must hold before the failing commits.");
      await rejects(part.commit({ expectedRevision: 2, mappings: [{ localId: "sku-1", remoteId: null }], outcomes: [{ operationId: "missing", status: "FAILED" }] }), "NOT_PENDING", "a failed receipt must roll back a deletion");
      await rejects(part.commit({ expectedRevision: 2, outcomes: [{ operationId: "op-1", status: "SUCCEEDED" }], mappings: [{ localId: "sku-2", remoteId: "offer-1" }] }), "MAPPING_CONFLICT", "One remote object must not be mapped to two local objects.");
      await rejects(part.commit({ expectedRevision: 2, mappings: [{ localId: "sku-3", remoteId: "offer-3" }], outcomes: [{ operationId: "op-missing", status: "SUCCEEDED" }] }), "NOT_PENDING", "An outcome for an operation that was never begun must be refused.");
      await rejects(part.commit({ expectedRevision: 2, mappings: [{ localId: "sku-4", remoteId: "offer-4" }, { localId: "sku-5", remoteId: "offer-1" }] }), "MAPPING_CONFLICT", "A colliding mapping must fail the commit even when an earlier mapping in it was valid.");
      await rejects(part.commit({ expectedRevision: 2, outcomes: [{ operationId: "op-1", status: "SUCCEEDED" }, { operationId: "op-missing", status: "FAILED" }] }), "NOT_PENDING", "More outcomes than pending intents must be refused.");
      assert.deepEqual(await sound(store, "State invariants must hold after the failing commits."), before, "A failing commit must leave the whole partition exactly as it was: outcome, mapping and revision roll back together.");
    });

    test("mappings are set, replaced and removed inside commits", async () => {
      const store = await create();
      const part = store.scope(SCOPE);
      await part.commit({ expectedRevision: 0, mappings: [{ localId: "sku-1", remoteId: "offer-1" }, { localId: "sku-2", remoteId: "offer-2" }] });
      await part.commit({ expectedRevision: 1, mappings: [{ localId: "sku-1", remoteId: "offer-7" }, { localId: "sku-2", remoteId: null }] });
      assert.deepEqual([await part.mapping("sku-1"), await part.mapping("sku-2"), await part.mapping("sku-9")], ["offer-7", null, null], "A commit must replace one mapping, remove another and leave unknown ids unmapped.");
      await part.commit({ expectedRevision: 2, mappings: [{ localId: "sku-2", remoteId: "offer-1" }] });
      assert.equal(await part.mapping("sku-2"), "offer-1", "A remote id released by a replaced mapping must be free to map again.");
    });

    test("a stock cycle only moves forward under one digest", async () => {
      const store = await create();
      const part = store.scope({ ...SCOPE, stream: "stock" });
      const at = (offset, digest = DIGEST_A, total = 30) => ({ digest, offset, total });
      await part.commit({ expectedRevision: 0, cycle: at(10) });
      await rejects(part.commit({ expectedRevision: 1, cycle: at(0) }), "CYCLE_REGRESSION", "A cycle must not rewind under the same digest; rewinding would resend stock already sent.");
      await rejects(part.commit({ expectedRevision: 1, cycle: at(20, DIGEST_A, 40) }), "CYCLE_REGRESSION", "A cycle must not change its total under the same digest.");
      assert.deepEqual((await part.commit({ expectedRevision: 1, cycle: at(20) })).cycle, at(20), "A cycle must advance under the same digest.");
      assert.deepEqual((await part.commit({ expectedRevision: 2, cycle: at(0, DIGEST_B, 12) })).cycle, at(0, DIGEST_B, 12), "A new digest must start a new cycle from any offset.");
      assert.deepEqual(await part.commit({ expectedRevision: 3, cycle: null }), { ...FRESH, revision: 4 }, "A finished cycle must clear to null.");
    });

    test("each scope component selects a separate partition", async () => {
      const store = await create();
      const others = [
        { ...SCOPE, workspaceId: "ws_2" },
        { ...SCOPE, integrationId: "int_2" },
        { ...SCOPE, environment: "PRODUCTION" },
        { ...SCOPE, accountId: "acct_2" },
        { ...SCOPE, stream: "stock" },
      ];
      const part = store.scope(SCOPE);
      await part.begin(intent("op-1"));
      await part.commit({ expectedRevision: 1, outcomes: [{ operationId: "op-1", status: "SUCCEEDED" }], mappings: [{ localId: "sku-1", remoteId: "offer-1" }], cursor: "evt-1" });
      for (const scope of others) {
        const other = store.scope(scope);
        assert.deepEqual(await other.pending(), []);
        assert.deepEqual([await other.read(), await other.receipt("op-1"), await other.mapping("sku-1")], [FRESH, null, null], `State written for one partition leaked into ${JSON.stringify(scope)}; a seller or environment change must select a different partition.`);
        assert.deepEqual(await other.begin(intent("op-1", "another request")), { created: true, revision: 1, receipt: { ...intent("op-1", "another request"), status: "PENDING", result: null, intentRevision: 1, outcomeRevision: null } }, "The same operationId in another partition must be an independent intent.");
      }
      assert.deepEqual([await part.read(), (await part.receipt("op-1")).fingerprint], [{ ...FRESH, revision: 2, cursor: "evt-1" }, sha("op-1")], "Writes to other partitions must not change the first one; returning to a partition preserves its receipts.");
      assert.deepEqual(await part.pending(), [], "resolved receipts and other partitions must be excluded");
      assert.equal((await sound(store, "State invariants must hold across partitions.")).length, 6, "Each distinct scope tuple must be stored as its own partition.");
    });

    test("concurrent writers serialize on the partition revision", async () => {
      const store = await create();
      const commits = store.scope({ ...SCOPE, stream: "race-commit" });
      const settled = await Promise.allSettled([0, 1, 2, 3, 4, 5].map((n) => commits.commit({ expectedRevision: 0, cursor: `evt-${n}` })));
      const winners = settled.filter((result) => result.status === "fulfilled");
      assert.equal(winners.length, 1, "Exactly one of six commits sharing a revision precondition may win.");
      assert.deepEqual(settled.filter((result) => result.status === "rejected").map((result) => result.reason.code), Array(5).fill("REVISION_CONFLICT"), "Every losing commit must fail as a revision conflict, not as a storage error.");
      assert.deepEqual(await commits.read(), winners[0].value, "The stored state must be the winner's.");

      const intents = store.scope({ ...SCOPE, stream: "race-begin" });
      const begun = await Promise.all(Array.from({ length: 8 }, () => intents.begin(intent("op-1"))));
      assert.equal(begun.filter((result) => result.created).length, 1, "Eight concurrent begins of one operation must create exactly one intent.");
      assert.deepEqual(await intents.read(), { ...FRESH, revision: 1, pending: 1 }, "Concurrent duplicates must count as one pending operation.");

      for (let round = 0; round < 8; round++) {
        const part = store.scope({ ...SCOPE, stream: `race-mixed-${round}` });
        const [advance, started] = await Promise.allSettled([part.commit({ expectedRevision: 0, cursor: "evt-1" }), part.begin(intent("op-1"))]);
        const expected = advance.status === "fulfilled" ? { ...FRESH, revision: 2, pending: 1, cursor: "evt-1" } : { ...FRESH, revision: 1, pending: 1 };
        if (advance.status === "rejected") assert.equal(advance.reason.code, "REVISION_CONFLICT", "A cursor commit that loses to a concurrent intent must fail on its revision.");
        assert.deepEqual([await part.read(), started.value?.revision], [expected, expected.revision], "A cursor advance and a new intent must commit in one order or the other, never both from the same revision; that write skew would advance over unresolved work.");
      }
      await sound(store, "State invariants must hold after concurrent writes.");
    });

    test("persisted data is limited to narrow typed whitelists", async () => {
      const store = await create();
      const part = store.scope(SCOPE);
      const { accountId, ...unscoped } = SCOPE;
      const cases = {
        "scope without accountId": () => store.scope(unscoped),
        "scope with an unknown environment": () => store.scope({ ...SCOPE, environment: "STAGING" }),
        "scope with an owner id": () => store.scope({ ...SCOPE, ownerId: "user_1" }),
        "scope id with a space": () => store.scope({ ...SCOPE, workspaceId: "ws 1" }),
        "scope that is not a plain object": () => store.scope(new Map(Object.entries(SCOPE))),
        "raw payload as fingerprint": () => part.begin({ ...intent("op-1"), fingerprint: '{"buyer":"Jan Kowalski"}' }),
        "token next to the intent": () => part.begin({ ...intent("op-1"), token: "abc" }),
        "free text kind": () => part.begin({ ...intent("op-1"), kind: "Publish offer" }),
        "payload in a result": () => part.commit({ expectedRevision: 0, outcomes: [{ operationId: "op-1", status: "SUCCEEDED", result: { payload: "raw" } }] }),
        "remote error text as code": () => part.commit({ expectedRevision: 0, outcomes: [{ operationId: "op-1", status: "FAILED", result: { code: "Buyer Jan refused" } }] }),
        "unknown outcome status": () => part.commit({ expectedRevision: 0, outcomes: [{ operationId: "op-1", status: "MAYBE" }] }),
        "cursor with whitespace": () => part.commit({ expectedRevision: 0, cursor: "evt 1" }),
        "integration key in cursor": () => part.commit({ expectedRevision: 0, cursor: "ci_" + "x".repeat(90) }),
        "personal key as id": () => part.begin(intent("cs_" + "x".repeat(40))),
        "sparse mappings": () => part.commit({ expectedRevision: 0, mappings: Array(1) }),
        "null cursor": () => part.commit({ expectedRevision: 0, cursor: null }),
        "negative revision": () => part.commit({ expectedRevision: -1, cursor: "evt-1" }),
        "commit that changes nothing": () => part.commit({ expectedRevision: 0 }),
        "repeated outcome": () => part.commit({ expectedRevision: 0, outcomes: [{ operationId: "op-1", status: "FAILED" }, { operationId: "op-1", status: "SUCCEEDED" }] }),
        "cycle past its total": () => part.commit({ expectedRevision: 0, cycle: { digest: DIGEST_A, offset: 31, total: 30 } }),
        "cycle with a summary": () => part.commit({ expectedRevision: 0, cycle: { digest: DIGEST_A, offset: 1, total: 30, summary: [] } }),
        "credentials next to the commit": () => part.commit({ expectedRevision: 0, cursor: "evt-1", credentials: "abc" }),
        "object as remote id": () => part.commit({ expectedRevision: 0, mappings: [{ localId: "sku-1", remoteId: { id: "offer-1" } }] }),
        "unknown block reason": () => part.block({ expectedRevision: 0, reason: "BECAUSE" }),
        "evidence that is not a digest": () => part.unblock({ expectedRevision: 0, evidence: "looked fine" }),
        "malformed operation lookup": () => part.receipt({ $ne: null }),
        "malformed mapping lookup": () => part.mapping({ $ne: null }),
      };
      for (const [label, attempt] of Object.entries(cases))
        await rejects((async () => attempt())(), "INVALID", `Input must be refused as INVALID: ${label}. The whitelist is what keeps credentials and raw customer payloads out of the store.`);
      assert.deepEqual((await store.snapshot()).partitions, [], "Refused input must not create or change any partition.");
    });

    test("block and unblock are explicit, revisioned transitions", async () => {
      const store = await create();
      const part = store.scope(SCOPE);
      await part.begin(intent("op-1"));
      await rejects(part.unblock({ expectedRevision: 1, evidence: sha("e") }), "MODE_CONFLICT", "An active partition has nothing to unblock.");
      await rejects(part.block({ expectedRevision: 0, reason: "TRANSFER" }), "REVISION_CONFLICT", "Blocking must respect the revision precondition.");
      assert.deepEqual(await part.block({ expectedRevision: 1, reason: "TRANSFER" }), { ...FRESH, revision: 2, mode: "BLOCKED", blockReason: "TRANSFER", pending: 1 }, "A hosting transfer must be able to stop the writer of a partition.");
      await rejects(part.block({ expectedRevision: 2, reason: "OPERATOR" }), "MODE_CONFLICT", "A blocked partition must not be blocked again under another reason.");
      await rejects(part.begin(intent("op-2")), "BLOCKED", "A blocked partition must refuse new intents.");
      await rejects(part.begin(intent("op-1")), "BLOCKED", "A blocked partition must refuse even a retry of a known intent: handing back a PENDING receipt invites dispatch.");
      await rejects(part.unblock({ expectedRevision: 2, evidence: sha("e") }), "UNRESOLVED", "A partition must not reopen while an in-flight request is unreconciled.");
      await part.commit({ expectedRevision: 2, outcomes: [{ operationId: "op-1", status: "SUCCEEDED" }] });
      await rejects(part.commit({ expectedRevision: 3, cursor: "evt-1" }), "BLOCKED", "A blocked partition must refuse cursor movement even with nothing pending.");
      assert.deepEqual(await part.unblock({ expectedRevision: 3, evidence: sha("e") }), { ...FRESH, revision: 4, evidence: sha("e") }, "Unblocking must record the evidence digest and reopen the partition.");
      assert.deepEqual((await part.begin(intent("op-2"))).created, true, "A reopened partition must accept intents again.");
      await sound(store, "State invariants must hold after mode transitions.");
    });

    test("a snapshot is versioned, deterministic and holds only whitelisted fields", async () => {
      const store = await seeded(create);
      const snapshot = await store.snapshot();
      assert.deepEqual({ ...snapshot, digest: null }, { format: "cmssy-progress-snapshot", version: 1, digest: null, partitions: SEEDED }, "The snapshot must equal this exact literal: any extra field is a possible leak of storage internals or secrets, any missing one is lost progress.");
      assert.match(snapshot.digest, /^[a-f0-9]{64}$/, "The snapshot must carry a sha256 digest of its content.");
      assert.deepEqual(await store.snapshot(), snapshot, "Two snapshots of unchanged data must be identical, digest included.");
      await store.scope(SCOPE).commit({ expectedRevision: 3, mappings: [{ localId: "sku-2", remoteId: "offer-2" }] });
      assert.notEqual((await store.snapshot()).digest, snapshot.digest, "The digest must change when the data changes.");
    });

    test("restore fills an empty store and leaves every partition blocked", async () => {
      const source = await seeded(create);
      const snapshot = await source.snapshot();
      const target = await create();
      assert.deepEqual(await target.restore(structuredClone(snapshot)), { partitions: 2, mode: "BLOCKED" }, "Restore must report what it loaded and that it is blocked.");
      const { restoreId } = await target.scope(SCOPE).read();
      assert.match(restoreId, /^[a-f0-9]{32}$/);
      const blocked = SEEDED.map((partition) => ({ ...partition, restoreId, mode: "BLOCKED", blockReason: "RESTORED" }));
      assert.deepEqual(await sound(target, "State invariants must hold after restore."), blocked, "The restored store must hold the snapshot's data with every partition blocked: a backup cannot prove what happened after it was taken.");
      assert.deepEqual((await source.snapshot()).partitions, SEEDED, "Restoring elsewhere must not touch the source store.");

      const part = target.scope(SCOPE);
      const idle = target.scope({ ...SCOPE, environment: "PRODUCTION" });
      assert.equal(await part.mapping("sku-1"), "offer-9", "Restored mappings must be readable through the store.");
      await rejects(part.begin(intent("op-3")), "BLOCKED", "A restored partition must refuse new intents until verified.");
      await rejects(part.begin(intent("op-2")), "BLOCKED", "A restored partition must refuse a retry of a pending intent until verified.");
      await rejects(idle.commit({ restoreId, expectedRevision: 1, cursor: "evt-2" }), "BLOCKED", "A restored partition must refuse cursor movement until verified.");
      await rejects(part.unblock({ restoreId, expectedRevision: 3, evidence: sha("audit") }), "UNRESOLVED", "A restored partition with an in-flight request must be reconciled before it reopens.");
      const fresh = target.scope({ ...SCOPE, accountId: "acct_new" });
      assert.deepEqual(await fresh.read(), { ...FRESH, restoreId, mode: "BLOCKED", blockReason: "RESTORED" }, "A partition missing from the backup may have been created after it, so it must read as blocked too.");
      await rejects(fresh.begin(intent("op-1")), "BLOCKED", "A partition first written in a restored store must start blocked.");

      await part.commit({ restoreId, expectedRevision: 3, outcomes: [{ operationId: "op-2", status: "FAILED", result: { code: "NOT_FOUND_REMOTE" } }] });
      assert.deepEqual(await part.unblock({ restoreId, expectedRevision: 4, evidence: sha("audit") }), { ...FRESH, restoreId, revision: 5, evidence: sha("audit"), cursor: "evt-10", cycle: { digest: DIGEST_A, offset: 10, total: 30 } }, "After reconciliation against external evidence the partition must reopen with its progress intact.");
      assert.equal((await part.begin({ ...intent("op-3"), restoreId })).created, true, "A verified partition must accept intents again.");
      assert.equal((await idle.read()).mode, "BLOCKED", "Verifying one partition must not unblock another.");
    });

    test("restore fences stale approvals even when the backup has no partitions", async () => {
      const blank = await (await create()).snapshot();
      const a = await create();
      await a.restore(blank);
      const old = await a.scope(SCOPE).read();
      const approval = { expectedRevision: 0, restoreId: old.restoreId, evidence: sha("audit") };
      await a.scope(SCOPE).unblock(approval);
      const b = await create();
      await b.restore(blank);
      const part = b.scope(SCOPE);
      const { restoreId } = await part.read();
      assert.notEqual(restoreId, old.restoreId);
      await rejects(part.unblock(approval), "RESTORE_CONFLICT", "stale evidence from another restore");
      await rejects(part.unblock({ ...approval, restoreId, expectedRevision: 1 }), "REVISION_CONFLICT", "no stale unlock");
      const args = { ...approval, restoreId };
      const opening = part.unblock(args);
      args.evidence = null;
      assert.equal((await opening).evidence, approval.evidence);
      await rejects(part.begin({ ...intent("op"), restoreId: old.restoreId }), "RESTORE_CONFLICT", "stale writer");
      await rejects(part.commit({ expectedRevision: 1, cursor: "x" }), "RESTORE_CONFLICT", "missing generation");
    });

    test("restore refuses impossible receipt histories even with a recomputed digest", async () => {
      const snapshot = await (await seeded(create)).snapshot();
      const target = await create();
      for (const patch of [{ outcomeRevision: 1 }, { outcomeRevision: 3 }, { intentRevision: 3 }]) {
        const rows = structuredClone(snapshot.partitions);
        Object.assign(rows[1].receipts[0], patch);
        await rejects(target.restore(sealSnapshot(rows)), "SNAPSHOT_INVALID", "invalid revision history");
      }
    });

    test("restore refuses a non-empty store and any snapshot it cannot vouch for", async () => {
      const snapshot = await (await seeded(create)).snapshot();
      const used = await create();
      await used.scope(SCOPE).begin(intent("op-live"));
      const before = (await used.snapshot()).partitions;
      await rejects(used.restore(snapshot), "NOT_EMPTY", "Restore must refuse a store that already holds progress.");
      assert.deepEqual((await used.snapshot()).partitions, before, "A refused restore must not change the existing store.");

      const edit = (change) => {
        const copy = structuredClone(snapshot);
        change(copy);
        return copy;
      };
      const forged = (change) => sealSnapshot(edit(change).partitions);
      const bad = {
        "edited cursor under the old digest": edit((copy) => (copy.partitions[1].cursor = "evt-99")),
        "token on a partition": edit((copy) => (copy.partitions[1].accessToken = "abc")),
        "raw payload on a receipt": edit((copy) => (copy.partitions[1].receipts[0].payload = { buyer: "Jan" })),
        "unknown top-level field": edit((copy) => (copy.exportedBy = "someone")),
        "future version": edit((copy) => (copy.version = 2)),
        "foreign format": edit((copy) => (copy.format = "other")),
        "resealed pending count": forged((copy) => (copy.partitions[1].pending = 0)),
        "resealed pending receipt with a result": forged((copy) => (copy.partitions[1].receipts[1].result = { remoteId: "offer-1", code: null })),
        "resealed duplicate remote id": forged((copy) => copy.partitions[1].mappings.push({ localId: "sku-2", remoteId: "offer-9" })),
        "resealed duplicate partition": forged((copy) => copy.partitions.push(copy.partitions[1])),
      };
      const target = await create();
      for (const [label, candidate] of Object.entries(bad))
        await rejects(target.restore(candidate), "SNAPSHOT_INVALID", `Restore must refuse a snapshot it cannot vouch for: ${label}.`);
      assert.deepEqual((await target.snapshot()).partitions, [], "Refused snapshots must leave the target empty.");
      assert.equal((await target.restore(snapshot)).partitions, 2, "The untouched snapshot must still restore into the same target, proving the refusals stored nothing.");
      await rejects(target.restore(snapshot), "NOT_EMPTY", "A second restore into the same store must be refused.");
    });
  });
}

async function seeded(create) {
  const store = await create();
  const part = store.scope(SCOPE);
  await part.begin(intent("op-1"));
  await part.commit({
    expectedRevision: 1,
    outcomes: [{ operationId: "op-1", status: "SUCCEEDED", result: { remoteId: "offer-9" } }],
    mappings: [{ localId: "sku-1", remoteId: "offer-9" }],
    cursor: "evt-10",
    cycle: { digest: DIGEST_A, offset: 10, total: 30 },
  });
  await part.begin(intent("op-2"));
  await store.scope({ ...SCOPE, environment: "PRODUCTION" }).commit({ expectedRevision: 0, cursor: "evt-1" });
  return store;
}

const SEEDED = [
  {
    scope: { ...SCOPE, environment: "PRODUCTION" },
    revision: 1,
    mode: "ACTIVE",
    blockReason: null,
    restoreId: null,
    evidence: null,
    pending: 0,
    cursor: "evt-1",
    cycle: null,
    receipts: [],
    mappings: [],
  },
  {
    scope: SCOPE,
    revision: 3,
    mode: "ACTIVE",
    blockReason: null,
    restoreId: null,
    evidence: null,
    pending: 1,
    cursor: "evt-10",
    cycle: { digest: DIGEST_A, offset: 10, total: 30 },
    receipts: [
      { operationId: "op-1", fingerprint: sha("op-1"), kind: "offer.publish", status: "SUCCEEDED", result: { remoteId: "offer-9", code: null }, intentRevision: 1, outcomeRevision: 2 },
      { operationId: "op-2", fingerprint: sha("op-2"), kind: "offer.publish", status: "PENDING", result: null, intentRevision: 3, outcomeRevision: null },
    ],
    mappings: [{ localId: "sku-1", remoteId: "offer-9" }],
  },
];
