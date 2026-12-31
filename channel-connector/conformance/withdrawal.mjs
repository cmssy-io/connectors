import assert from "node:assert/strict";
import { test } from "node:test";
import { NEGATIVE, openReads, POSITIVE, withdrawalWorld } from "./withdrawal-fixtures.mjs";

// Pinned on purpose. A new field, reason or read is a contract change and has
// to be made here by hand.
const TARGET_FIELDS = [
  "accountId", "appliedVersion", "assignmentRevision", "bindingId", "commandId", "currentListingRevision",
  "epoch", "expectedQuantity", "externalOfferId", "integrationId", "listingId", "listingRevision",
  "namespace", "observedVersion", "planId", "request", "revision", "salesIntegrationId", "salesRevision",
  "sourceVersion", "stockRevision", "workspaceId",
];
const REASONS = [
  "ALLOCATION_MISMATCH", "ALLOCATION_NOT_HELD", "ALLOCATION_UNAVAILABLE", "CLOCK_UNTRUSTED", "COMMAND_MISMATCH",
  "COMMAND_NOT_SETTLED", "COMMAND_UNAVAILABLE", "CUT_MISMATCH", "CUT_OPEN", "CUT_UNAVAILABLE", "EVIDENCE_LATE",
  "KEY_ONLY_CLIENT", "LIVE_DISABLED", "NO_RECEIPT_SUPPORT", "OLDER_WRITES_MISMATCH", "OLDER_WRITES_OPEN",
  "OLDER_WRITES_UNAVAILABLE", "READS_MISSING", "RECEIPT_MISMATCH", "RECEIPT_UNAVAILABLE", "SALE_RECEIPTS_UNAVAILABLE",
  "SALE_RECEIPT_MISMATCH", "SALE_RECEIPT_MISSING", "SCOPE_INVALID", "TARGET_INVALID", "TIMEOUT",
];
const READS = ["allocation", "command", "olderWrites", "receipt", "sourceCut", "saleReceipts"];
const EVIDENCE_KEYS = ["cutoff", "evidenceId", "exposure", "olderWrites", "receiptId", "salesThrough", "targetHash"];
// The digest the Cmssy server computes for the baseline target: keys sorted, IDs in wire form.
const BASELINE_HASH = "564eb6f346373f502bd7f5e7ac41c0870d02c7de8ae6e45fe43ea6ef8082b452";

// What the server accepts from a verifier before it releases an allocation.
function serverAccepts(evidence, { targetHash, claimedAt, now, noChange }) {
  const keys = Object.keys(evidence ?? {}).filter((key) => key !== "noChange").sort();
  return evidence !== null && typeof evidence === "object" &&
    JSON.stringify(keys) === JSON.stringify(EVIDENCE_KEYS) &&
    evidence.targetHash === targetHash && evidence.olderWrites === "DRAINED" && evidence.exposure === "WITHDRAWN" &&
    (noChange ? evidence.noChange === true : !("noChange" in evidence)) &&
    evidence.cutoff instanceof Date && evidence.salesThrough instanceof Date &&
    evidence.cutoff >= claimedAt && evidence.salesThrough >= evidence.cutoff && evidence.salesThrough <= now;
}

export function defineWithdrawalConformance(contract) {
  const { verifyWithdrawal, confirmedEvidence, createWithdrawalVerifier, canonicalHash } = contract;

  async function run(arrange = () => {}) {
    const world = withdrawalWorld();
    arrange(world);
    const calls = [];
    const input = {
      target: world.target, scope: world.scope, reads: world.reads ?? openReads(world, calls),
      now: () => new Date(world.now), timeoutMs: world.timeoutMs,
    };
    const result = await verifyWithdrawal(input);
    const served = await createWithdrawalVerifier(input).verify(world.target, new AbortController().signal);
    return { world, calls, result, served, evidence: confirmedEvidence(result) };
  }

  test("withdrawal evidence: the contract surface is the pinned one", () => {
    assert.deepEqual([...contract.WITHDRAWAL_TARGET_FIELDS].sort(), TARGET_FIELDS, "The target binding changed. Every field is part of the hash the server stores.");
    assert.deepEqual([...contract.WITHDRAWAL_READS], READS, "The set of trusted reads changed.");
    assert.deepEqual(Object.values(contract.WITHDRAWAL_REASONS).flat().sort(), REASONS, "A reason was added or dropped without a contract decision.");
    assert.deepEqual([...contract.GUARANTEES], ["SOURCE_RECEIPT", "READBACK", "NONE"]);
    assert.equal(contract.WITHDRAWAL_EVIDENCE_CONTRACT, 1);
  });

  test("withdrawal evidence: every reason has a negative fixture", () => {
    assert.deepEqual([...new Set(NEGATIVE.map(([, , reason]) => reason))].sort(), REASONS, "A reason no fixture reaches is a promise nothing defends.");
  });

  test("withdrawal evidence: the target hash is the server's canonical hash", () => {
    const { target } = withdrawalWorld();
    assert.equal(canonicalHash(target), BASELINE_HASH, "The server compares targetHash with its own digest. Another digest never releases anything.");
    assert.equal(canonicalHash(Object.fromEntries(Object.entries(target).reverse())), BASELINE_HASH, "Key order must not change the digest.");
  });

  for (const [title, arrange] of POSITIVE)
    test("withdrawal evidence confirms: " + title, async () => {
      const { world, result, served, evidence, calls } = await run(arrange);
      assert.deepEqual({ ...result }, { contract: 1, status: "CONFIRMED", reason: null, evidenceId: evidence?.evidenceId }, "A complete, matching set of trusted records must confirm.");
      const expected = {
        targetHash: canonicalHash(world.target), claimedAt: new Date(world.records.command.claimedAt),
        now: new Date(world.now), noChange: world.target.sourceVersion === world.target.appliedVersion,
      };
      assert.equal(serverAccepts(evidence, expected), true, "The server would refuse this evidence and hold the allocation forever.");
      assert.deepEqual(served, evidence, "The server-facing verifier must return the same evidence.");
      assert.match(evidence.evidenceId, /^wev1:[a-f0-9]{64}$/);
      assert.equal(evidence.receiptId, world.records.receipt.receiptId);
      assert.deepEqual(calls, [...READS, ...READS], "Each trusted read is consulted once, in order.");
    });

  for (const [title, status, reason, arrange] of NEGATIVE)
    test(`withdrawal evidence ${status} ${reason}: ${title}`, async () => {
      const { result, served, evidence } = await run(arrange);
      assert.deepEqual({ ...result }, { contract: 1, status, reason, evidenceId: null }, "Only a full set of matching trusted records may confirm.");
      assert.equal(evidence, null, "A result that is not CONFIRMED must yield no evidence.");
      assert.equal(served, null, "The server-facing verifier answers null, which no caller reads as success.");
    });

  test("withdrawal evidence: a guarantee that cannot be proven reads nothing", async () => {
    for (const guarantee of [undefined, null, "NONE"]) {
      const { calls, result } = await run((world) => { world.scope.guarantee = guarantee; });
      assert.deepEqual(calls, [], "Without a provable guarantee no read may run, so no partial answer can be mistaken for proof.");
      assert.equal(result.status, "UNKNOWN");
    }
  });

  test("withdrawal evidence: each target field is bound by a trusted record", async () => {
    const original = (await run()).evidence;
    for (const field of TARGET_FIELDS) {
      const { world, result, evidence } = await run((w) => {
        const value = w.target[field];
        w.target[field] = typeof value === "number" ? value + 1 : /^[a-f0-9]{64}$/.test(value) ? "c".repeat(64) : value + "-replayed";
      });
      assert.match(String(result.reason), /_MISMATCH$/, `No trusted record contradicted another ${field}: evidence would replay across it.`);
      assert.equal(result.status, "REJECTED");
      assert.equal(evidence, null);
      assert.notEqual(original.targetHash, canonicalHash(world.target), `${field} is missing from the target hash.`);
    }
  });

  test("withdrawal evidence: environment, seller and marketplace change the evidence", async () => {
    const original = (await run()).evidence;
    assert.equal(original.evidenceId, "wev1:b45927287ed96c977fe74432f319a9d7f74f7dd39acc418c8405136d70f50f1a");
    for (const field of ["marketplace", "sellerId"]) {
      const { evidence } = await run((w) => {
        w.scope[field] = "other";
        for (const name of ["receipt", "sourceCut"]) w.records[name][field] = "other";
      });
      assert.equal(evidence.targetHash, original.targetHash);
      assert.notEqual(evidence.evidenceId, original.evidenceId, `Evidence for another ${field} must not carry the same ID.`);
    }
    const other = await run((w) => { w.records.sourceCut.cutId = "cut-2"; });
    assert.notEqual(other.evidence.evidenceId, original.evidenceId, "The evidence ID must name the exact source cut.");
    const sale = await run((w) => { w.records.saleReceipts[0].receiptId = "sale-receipt-9"; });
    assert.notEqual(sale.evidence.evidenceId, original.evidenceId, "The evidence ID must name every sale receipt.");
  });

  test("withdrawal evidence: a look-alike result carries no evidence", async () => {
    const { result, evidence } = await run();
    const forged = [{ ...result }, JSON.parse(JSON.stringify(result)), { contract: 1, status: "CONFIRMED", reason: null, evidenceId: evidence.evidenceId, evidence }, null, "CONFIRMED"];
    for (const value of forged)
      assert.equal(confirmedEvidence(value), null, "Evidence was derived from an object the verifier did not create.");
    assert.equal(Object.isFrozen(result), true);
    evidence.cutoff.setTime(0);
    assert.notEqual(confirmedEvidence(result).cutoff.getTime(), 0, "A caller must not be able to edit confirmed evidence.");
  });

  test("withdrawal evidence: IDs with a wire form hash like their strings", async () => {
    const plain = await run();
    const wrapped = await run((w) => {
      for (const field of ["workspaceId", "planId", "accountId", "listingId", "bindingId", "integrationId", "salesIntegrationId", "commandId"]) {
        const value = w.target[field];
        w.target[field] = { toJSON: () => value };
      }
    });
    assert.equal(wrapped.result.status, "CONFIRMED");
    assert.equal(wrapped.evidence.targetHash, plain.evidence.targetHash, "The server hashes object IDs through their JSON form.");
  });

  test("withdrawal evidence: a deadline or an abort ends in UNKNOWN and stops the reads", async () => {
    const world = withdrawalWorld();
    let seen;
    world.records.sourceCut = (_target, { signal }) => new Promise((_resolve, reject) => {
      seen = signal;
      signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
    });
    const caller = new AbortController();
    const calls = [];
    const pending = verifyWithdrawal({ target: world.target, scope: world.scope, reads: openReads(world, calls), now: () => new Date(world.now), signal: caller.signal });
    await new Promise((resolve) => setTimeout(resolve, 10));
    caller.abort();
    const result = await pending;
    assert.deepEqual([result.status, result.reason], ["UNKNOWN", "TIMEOUT"]);
    assert.equal(seen.aborted, true, "The read must be told to stop.");
    assert.equal(calls.includes("saleReceipts"), false, "No read may start after the abort.");

    const early = [];
    const stopped = await verifyWithdrawal({ target: world.target, scope: world.scope, reads: openReads(withdrawalWorld(), early), now: () => new Date(world.now), signal: AbortSignal.abort() });
    assert.deepEqual([stopped.reason, early], ["TIMEOUT", []], "An aborted verification must not start a read.");

    const late = withdrawalWorld();
    const clock = new AbortController();
    late.records.saleReceipts = async () => {
      clock.abort();
      return structuredClone(withdrawalWorld().records.saleReceipts);
    };
    const answered = await verifyWithdrawal({ target: late.target, scope: late.scope, reads: openReads(late), now: () => new Date(late.now), signal: clock.signal });
    assert.deepEqual([answered.status, answered.reason], ["UNKNOWN", "TIMEOUT"], "A complete answer that arrives with the deadline is still late.");
  });

  test("withdrawal evidence: a reader ignoring abort cannot block settlement", async () => {
    const world = withdrawalWorld();
    world.records.receipt = () => new Promise(() => {});
    let timer;
    try {
      const result = await Promise.race([
        verifyWithdrawal({ target: world.target, scope: world.scope, reads: openReads(world), now: () => new Date(world.now), timeoutMs: 20 }),
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("reader blocked settlement")), 1000); }),
      ]);
      assert.deepEqual([result.status, result.reason], ["UNKNOWN", "TIMEOUT"]);
    } finally {
      clearTimeout(timer);
    }
  });

  // A read that holds the thread keeps every timer from firing. Only a
  // monotonic clock, read by the verifier itself, sees the deadline pass.
  const block = (duration) => {
    const end = performance.now() + duration;
    while (performance.now() < end);
  };
  async function blocked(arrange) {
    const world = withdrawalWorld();
    const calls = [];
    const input = { target: world.target, scope: world.scope, now: () => new Date(world.now), timeoutMs: 20 };
    arrange(world, input);
    const result = await verifyWithdrawal({ ...input, reads: openReads(world, calls) });
    return { calls, result, outcome: [result.status, result.reason], evidence: confirmedEvidence(result) };
  }

  test("withdrawal evidence: a read that holds the thread past the deadline is late", async () => {
    for (const name of READS) {
      const { calls, outcome, evidence } = await blocked((world) => {
        const record = world.records[name];
        world.records[name] = () => { block(40); return structuredClone(record); };
      });
      assert.deepEqual(outcome, ["UNKNOWN", "TIMEOUT"], `${name} answered after the deadline and no timer could fire. Its answer must not count.`);
      assert.equal(evidence, null);
      assert.deepEqual(calls, READS.slice(0, READS.indexOf(name) + 1), `A read started after ${name} ran out the deadline.`);
    }

    const contradicted = await blocked((world) => {
      const record = { ...world.records.allocation, revision: 8 };
      world.records.allocation = () => { block(40); return record; };
    });
    assert.deepEqual(contradicted.outcome, ["UNKNOWN", "TIMEOUT"], "A late answer was read: REJECTED is final, and a late record must not decide it.");

    const deaf = await Promise.race([
      blocked((world) => { world.records.receipt = () => new Promise(() => {}); }),
      new Promise((resolve) => setTimeout(resolve, 1000, { outcome: "HUNG" }).unref()),
    ]);
    assert.deepEqual(deaf.outcome, ["UNKNOWN", "TIMEOUT"], "A read that ignores the abort signal held the verification open.");
  });

  test("withdrawal evidence: no read starts once the deadline has passed", async () => {
    const { calls, outcome } = await blocked((world, input) => {
      input.now = () => { block(40); return new Date(world.now); };
    });
    assert.deepEqual(outcome, ["UNKNOWN", "TIMEOUT"]);
    assert.deepEqual(calls, READS.slice(0, 5), "The sale receipts were read although the deadline passed before the read began.");
  });

  test("withdrawal evidence: nothing confirms after the deadline or an abort, however complete the records", async () => {
    // The last answer arrives in time. Reading it is what runs out the clock.
    const slow = (world, during) => {
      const rows = structuredClone(world.records.saleReceipts);
      const { soldAt } = rows[0];
      Object.defineProperty(rows[0], "soldAt", { enumerable: true, get() { during(); return soldAt; } });
      world.records.saleReceipts = () => rows;
    };
    const late = await blocked((world) => slow(world, () => block(40)));
    assert.deepEqual(late.outcome, ["UNKNOWN", "TIMEOUT"], "Evidence was confirmed after the deadline: the deadline is not checked when the verdict is issued.");
    assert.equal(late.evidence, null);

    const caller = new AbortController();
    const cancelled = await blocked((world, input) => {
      input.signal = caller.signal;
      input.timeoutMs = undefined;
      slow(world, () => caller.abort());
    });
    assert.deepEqual(cancelled.outcome, ["UNKNOWN", "TIMEOUT"], "The caller cancelled before the verdict and still got CONFIRMED.");
    assert.equal(cancelled.evidence, null);

    const control = await blocked((world, input) => { input.timeoutMs = undefined; slow(world, () => {}); });
    assert.equal(control.result.status, "CONFIRMED", "The slow-record fixture itself must confirm when nothing runs late.");
  });

  test("withdrawal evidence: the server-facing verifier caps its timeout and never throws", async () => {
    const world = withdrawalWorld();
    assert.equal(createWithdrawalVerifier({ scope: world.scope, reads: openReads(world), timeoutMs: 60_000 }).timeoutMs, 5000);
    assert.equal(createWithdrawalVerifier({ scope: world.scope, reads: openReads(world), timeoutMs: 100 }).timeoutMs, 100);
    const broken = createWithdrawalVerifier({ scope: world.scope, reads: openReads(world), now: () => { throw new Error("clock"); } });
    assert.equal(await broken.verify(world.target), null);
    assert.equal(await createWithdrawalVerifier().verify(world.target), null);
  });
}
