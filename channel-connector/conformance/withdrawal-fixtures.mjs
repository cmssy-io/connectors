// Synthetic records only. Nothing here was read from a marketplace.
const HEX = (char) => char.repeat(64);

export function withdrawalWorld() {
  const target = {
    workspaceId: "ws-1", planId: "plan-1", revision: 7, epoch: 3, accountId: "account-1",
    listingId: "listing-1", bindingId: "binding-1", integrationId: "integration-1",
    assignmentRevision: 2, salesIntegrationId: "integration-2", salesRevision: 4,
    commandId: "command-9", listingRevision: 5, sourceVersion: "v41", stockRevision: HEX("a"),
    expectedQuantity: 2, namespace: "demo-offers", externalOfferId: "offer-1",
    appliedVersion: "v42", observedVersion: "v42", currentListingRevision: 5, request: HEX("b"),
  };
  const scope = { environment: "SANDBOX", marketplace: "demo-market", sellerId: "seller-1", guarantee: "SOURCE_RECEIPT" };
  const source = {
    marketplace: "demo-market", environment: "SANDBOX", sellerId: "seller-1",
    namespace: "demo-offers", externalOfferId: "offer-1",
  };
  const held = { accountId: "account-1", listingId: "listing-1", bindingId: "binding-1" };
  return {
    target,
    scope,
    now: "2026-12-28T10:10:00.000Z",
    timeoutMs: undefined,
    reads: undefined,
    records: {
      allocation: {
        workspaceId: "ws-1", planId: "plan-1", revision: 7, epoch: 3, ...held, assignmentRevision: 2,
        salesIntegrationId: "integration-2", salesRevision: 4, currentListingRevision: 5,
        request: HEX("b"), stage: "WAIT_PROOF",
      },
      command: {
        commandId: "command-9", operation: "UPDATE_STOCK", status: "SUCCEEDED", workspaceId: "ws-1", ...held,
        integrationId: "integration-1", assignmentRevision: 2, listingRevision: 5, request: HEX("b"),
        epoch: 3, stockRevision: HEX("a"), sourceVersion: "v41", quantity: 0, expectedQuantity: 2,
        stockConflict: false, claimedAt: "2026-12-28T10:00:00.000Z",
      },
      olderWrites: {
        ...held, before: "command-9", complete: true,
        writes: [{ commandId: "command-7", status: "SUCCEEDED" }, { commandId: "command-8", status: "REJECTED" }],
      },
      receipt: {
        ...source, receiptId: "receipt-1", guarantee: "SOURCE_RECEIPT", commandId: "command-9", quantity: 0,
        observedQuantity: 0, previousVersion: "v41", appliedVersion: "v42", observedVersion: "v42",
        noChange: false, appliedAt: "2026-12-28T10:00:05.000Z", readAt: "2026-12-28T10:00:06.000Z",
      },
      sourceCut: {
        ...source, cutId: "cut-1", closed: true, version: "v42", quantity: 0,
        cutoff: "2026-12-28T10:00:10.000Z", salesThrough: "2026-12-28T10:05:00.000Z",
        saleIds: ["sale-1", "sale-2"],
      },
      saleReceipts: [
        { saleId: "sale-1", receiptId: "sale-receipt-1", ...held, soldAt: "2026-12-28T09:50:00.000Z" },
        { saleId: "sale-2", receiptId: "sale-receipt-2", ...held, soldAt: "2026-12-28T09:59:59.000Z" },
      ],
    },
  };
}

// A record may be a function: a read that throws, hangs or answers late.
export function openReads(world, calls = []) {
  return Object.fromEntries(Object.keys(world.records).map((name) => [name, async (target, options) => {
    calls.push(name);
    const record = world.records[name];
    return typeof record === "function" ? record(target, options) : structuredClone(record);
  }]));
}

const set = (name, patch) => (world) => Object.assign(world.records[name], patch);
const noOp = (world) => {
  Object.assign(world.target, { sourceVersion: "v42", expectedQuantity: 0 });
  Object.assign(world.records.command, { sourceVersion: "v42", expectedQuantity: 0 });
  Object.assign(world.records.receipt, { previousVersion: "v42", noChange: true });
};
const hang = (_target, { signal }) => new Promise((_resolve, reject) =>
  signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true }));
const held = (world) => {
  const { accountId, listingId, bindingId } = world.records.allocation;
  return { accountId, listingId, bindingId };
};
// A cut of `size` sales, each with its own receipt.
export const manySales = (size) => (world) => {
  const sales = Array.from({ length: size }, (_unused, index) => ({
    saleId: "sale-" + index, receiptId: "sale-receipt-" + index, ...held(world), soldAt: "2026-12-28T09:50:00.000Z",
  }));
  world.records.sourceCut.saleIds = sales.map((sale) => sale.saleId);
  world.records.saleReceipts = sales;
};

export const POSITIVE = [
  ["source receipt, drained writes and two received sales", () => {}],
  ["readback class declared and proven", (w) => { w.scope.guarantee = "READBACK"; w.records.receipt.guarantee = "READBACK"; }],
  ["attested zero-to-zero no-op", noOp],
  ["closed cut with no sales and no older writes", (w) => {
    w.records.sourceCut.saleIds = [];
    w.records.saleReceipts = [];
    w.records.olderWrites.writes = [];
  }],
  ["cut with 20,000 received sales", manySales(20_000)],
  ["cutoff, sales and readback exactly at their limits", (w) => {
    w.now = "2026-12-28T10:15:10.000Z";
    w.records.sourceCut.salesThrough = "2026-12-28T10:15:10.000Z";
    w.records.receipt.readAt = "2026-12-28T10:15:10.000Z";
  }],
];

export const NEGATIVE = [
  ["old version cannot show a new quantity", "REJECTED", "RECEIPT_MISMATCH", (w) => {
    w.target.observedVersion = w.target.sourceVersion;
    w.records.receipt.observedVersion = w.target.sourceVersion;
    w.records.sourceCut.version = w.target.sourceVersion;
  }],
  ...["a".repeat(129), "cafe\u0301"].map((saleId) => [
    "non-canonical sale ID of length " + saleId.length, "UNKNOWN", "CUT_UNAVAILABLE", (w) => {
      w.records.sourceCut.saleIds[0] = saleId;
      w.records.saleReceipts[0].saleId = saleId;
    },
  ]),
  ["key-only client declares no guarantee", "UNKNOWN", "KEY_ONLY_CLIENT", (w) => { delete w.scope.guarantee; }],
  ["provider has no supported receipts", "UNKNOWN", "NO_RECEIPT_SUPPORT", (w) => { w.scope.guarantee = "NONE"; }],
  ["production installation", "UNKNOWN", "LIVE_DISABLED", (w) => {
    w.scope.environment = "PRODUCTION";
    for (const name of ["receipt", "sourceCut"]) w.records[name].environment = "PRODUCTION";
  }],
  ["host supplies no read functions", "UNKNOWN", "READS_MISSING", (w) => { w.reads = { receipt: async () => w.records.receipt }; }],
  ["receipt read never answers", "UNKNOWN", "TIMEOUT", (w) => { w.timeoutMs = 20; w.records.receipt = hang; }],
  ["allocation read throws", "UNKNOWN", "ALLOCATION_UNAVAILABLE", (w) => { w.records.allocation = () => { throw new Error("down"); }; }],
  ["allocation is still withdrawing", "UNKNOWN", "ALLOCATION_NOT_HELD", set("allocation", { stage: "WITHDRAWING" })],
  ["command read has no result", "UNKNOWN", "COMMAND_UNAVAILABLE", (w) => { w.records.command = () => null; }],
  ["lease lost, command left unknown", "UNKNOWN", "COMMAND_NOT_SETTLED", set("command", { status: "UNKNOWN" })],
  ["command still claimed", "UNKNOWN", "COMMAND_NOT_SETTLED", set("command", { status: "CLAIMED" })],
  ["older writes read has no result", "UNKNOWN", "OLDER_WRITES_UNAVAILABLE", (w) => { w.records.olderWrites = () => undefined; }],
  ["older write still claimed", "UNKNOWN", "OLDER_WRITES_OPEN", (w) => { w.records.olderWrites.writes[0].status = "CLAIMED"; }],
  ["older write with an unknown outcome", "UNKNOWN", "OLDER_WRITES_OPEN", (w) => { w.records.olderWrites.writes[1].status = "UNKNOWN"; }],
  ["older writes list is partial", "UNKNOWN", "OLDER_WRITES_OPEN", set("olderWrites", { complete: false })],
  ["zero observed, no receipt", "UNKNOWN", "RECEIPT_UNAVAILABLE", (w) => { w.records.receipt = () => null; }],
  ["receipt carries its own verdict", "UNKNOWN", "RECEIPT_UNAVAILABLE", set("receipt", { status: "CONFIRMED" })],
  ["source cut has no result", "UNKNOWN", "CUT_UNAVAILABLE", (w) => { w.records.sourceCut = () => undefined; }],
  ["source cut is not closed", "UNKNOWN", "CUT_OPEN", set("sourceCut", { closed: false })],
  ["receipt landed after the cut", "UNKNOWN", "CUT_OPEN", set("receipt", { appliedAt: "2026-12-28T10:00:11.000Z", readAt: "2026-12-28T10:00:12.000Z" })],
  ["cut dated after the verifier clock", "UNKNOWN", "CLOCK_UNTRUSTED", set("sourceCut", { salesThrough: "2026-12-28T10:10:00.001Z" })],
  ["cut older than fifteen minutes", "UNKNOWN", "EVIDENCE_LATE", (w) => { w.now = "2026-12-28T10:20:00.001Z"; }],
  ["sale receipts read throws", "UNKNOWN", "SALE_RECEIPTS_UNAVAILABLE", (w) => { w.records.saleReceipts = () => { throw new Error("down"); }; }],
  ["one sale in the cut has no receipt", "UNKNOWN", "SALE_RECEIPT_MISSING", (w) => { w.records.saleReceipts.pop(); }],
  ["sale count matches, IDs do not", "REJECTED", "SALE_RECEIPT_MISMATCH", (w) => { w.records.saleReceipts[1].saleId = "sale-3"; }],
  ["sale receipt of another listing", "REJECTED", "SALE_RECEIPT_MISMATCH", (w) => { w.records.saleReceipts[0].listingId = "listing-2"; }],
  ["sale sold after the cutoff", "REJECTED", "SALE_RECEIPT_MISMATCH", (w) => { w.records.saleReceipts[1].soldAt = "2026-12-28T10:00:10.001Z"; }],
  ["target carries a proof", "REJECTED", "TARGET_INVALID", (w) => { w.target.evidence = { exposure: "WITHDRAWN" }; }],
  ["unknown guarantee class", "REJECTED", "SCOPE_INVALID", (w) => { w.scope.guarantee = "BASIC"; }],
  ["plan revision moved", "REJECTED", "ALLOCATION_MISMATCH", set("allocation", { revision: 8 })],
  ["command of an earlier epoch", "REJECTED", "COMMAND_MISMATCH", set("command", { epoch: 2 })],
  ["command wrote a non-zero quantity", "REJECTED", "COMMAND_MISMATCH", set("command", { quantity: 1 })],
  ["command hit a stock conflict", "REJECTED", "COMMAND_MISMATCH", set("command", { stockConflict: true })],
  ["older writes of another binding", "REJECTED", "OLDER_WRITES_MISMATCH", set("olderWrites", { bindingId: "binding-2" })],
  ["adapter attests its own write", "REJECTED", "RECEIPT_MISMATCH", set("receipt", { guarantee: "ADAPTER" })],
  ["declared source receipt, proven readback", "REJECTED", "RECEIPT_MISMATCH", set("receipt", { guarantee: "READBACK" })],
  ["receipt of another command", "REJECTED", "RECEIPT_MISMATCH", set("receipt", { commandId: "command-8" })],
  ["receipt of another seller", "REJECTED", "RECEIPT_MISMATCH", set("receipt", { sellerId: "seller-2" })],
  ["receipt of another environment", "REJECTED", "RECEIPT_MISMATCH", set("receipt", { environment: "PRODUCTION" })],
  ["receipt of another offer", "REJECTED", "RECEIPT_MISMATCH", set("receipt", { externalOfferId: "offer-2" })],
  ["receipt applied another version", "REJECTED", "RECEIPT_MISMATCH", set("receipt", { appliedVersion: "v43" })],
  ["receipt shows stock again", "REJECTED", "RECEIPT_MISMATCH", set("receipt", { observedQuantity: 1 })],
  ["receipt older than the claim", "REJECTED", "RECEIPT_MISMATCH", set("receipt", { appliedAt: "2026-12-28T09:59:59.999Z" })],
  ["unchanged version without a no-op attestation", "REJECTED", "RECEIPT_MISMATCH", (w) => { noOp(w); w.records.receipt.noChange = false; }],
  ["unchanged version after a non-zero quantity", "REJECTED", "RECEIPT_MISMATCH", (w) => {
    noOp(w);
    w.target.expectedQuantity = 2;
    w.records.command.expectedQuantity = 2;
    w.target.observedVersion = "v43";
    w.records.receipt.observedVersion = "v43";
    w.records.sourceCut.version = "v43";
  }],
  ["cut of another seller", "REJECTED", "CUT_MISMATCH", set("sourceCut", { sellerId: "seller-2" })],
  ["cut shows remaining exposure", "REJECTED", "CUT_MISMATCH", set("sourceCut", { quantity: 1 })],
  ["source moved after the readback", "REJECTED", "CUT_MISMATCH", set("sourceCut", { version: "v43" })],

  // A hole in a list is a record nobody vouched for.
  ["older writes list has a hole", "UNKNOWN", "OLDER_WRITES_UNAVAILABLE", (w) => { delete w.records.olderWrites.writes[1]; }],
  ["cut sale list has a hole", "UNKNOWN", "CUT_UNAVAILABLE", (w) => {
    delete w.records.sourceCut.saleIds[1];
    w.records.saleReceipts.pop();
  }],
  ["sale receipts list has a hole", "UNKNOWN", "SALE_RECEIPTS_UNAVAILABLE", (w) => { w.records.saleReceipts.length = 3; }],
  ["cut lists more sales than the limit", "UNKNOWN", "CUT_UNAVAILABLE", manySales(20_001)],

  ["two sales share one receipt", "REJECTED", "SALE_RECEIPT_MISMATCH", (w) => { w.records.saleReceipts[1].receiptId = "sale-receipt-1"; }],
  ["two sales share one receipt, padded to differ", "UNKNOWN", "SALE_RECEIPTS_UNAVAILABLE", (w) => { w.records.saleReceipts[1].receiptId = "sale-receipt-1 "; }],
  ["one sale received twice", "REJECTED", "SALE_RECEIPT_MISMATCH", (w) => {
    w.records.saleReceipts.push({ ...w.records.saleReceipts[0], receiptId: "sale-receipt-3" });
  }],
  ["blank receipt ID", "UNKNOWN", "RECEIPT_UNAVAILABLE", set("receipt", { receiptId: " " })],
  ["receipt ID with a line break", "UNKNOWN", "RECEIPT_UNAVAILABLE", set("receipt", { receiptId: "receipt-1\n" })],
  ["older write ID is a tab", "UNKNOWN", "OLDER_WRITES_UNAVAILABLE", (w) => { w.records.olderWrites.writes[0].commandId = "\t"; }],
  ["cut sale ID padded with a space", "UNKNOWN", "CUT_UNAVAILABLE", (w) => { w.records.sourceCut.saleIds[0] = " sale-1"; }],
  ["target ID padded with a space", "REJECTED", "TARGET_INVALID", (w) => { w.target.externalOfferId = "offer-1 "; }],
  ["seller ID padded with a space", "REJECTED", "SCOPE_INVALID", (w) => { w.scope.sellerId = "seller-1 "; }],

  // Date.parse turns 31 November into 1 December and 24:00 into the next day.
  ["sale sold on a day that does not exist", "UNKNOWN", "SALE_RECEIPTS_UNAVAILABLE", (w) => { w.records.saleReceipts[0].soldAt = "2026-11-31T09:50:00.000Z"; }],
  ["command claimed on a day that does not exist", "UNKNOWN", "COMMAND_UNAVAILABLE", set("command", { claimedAt: "2026-11-31T10:00:00.000Z" })],
  ["command claimed at hour 24", "UNKNOWN", "COMMAND_UNAVAILABLE", set("command", { claimedAt: "2026-12-27T24:00:00.000Z" })],
  ["instant without milliseconds", "UNKNOWN", "CUT_UNAVAILABLE", set("sourceCut", { cutoff: "2026-12-28T10:00:10Z" })],

  ["receipt read back after the verifier clock", "UNKNOWN", "CLOCK_UNTRUSTED", set("receipt", { readAt: "2026-12-28T10:10:00.001Z" })],
  ["old cutoff behind fresh sales", "UNKNOWN", "EVIDENCE_LATE", (w) => {
    w.now = "2026-12-28T10:15:10.001Z";
    w.records.sourceCut.salesThrough = "2026-12-28T10:15:10.000Z";
  }],

  ["command of another operation", "REJECTED", "COMMAND_MISMATCH", set("command", { operation: "UPDATE_PRICE" })],
  ["older write listed twice", "REJECTED", "OLDER_WRITES_MISMATCH", (w) => { w.records.olderWrites.writes.push({ commandId: "command-7", status: "SUCCEEDED" }); }],
  ["older writes include the command itself", "REJECTED", "OLDER_WRITES_MISMATCH", (w) => { w.records.olderWrites.writes.push({ commandId: "command-9", status: "SUCCEEDED" }); }],
  ["older writes counted up to another command", "REJECTED", "OLDER_WRITES_MISMATCH", set("olderWrites", { before: "command-8" })],
  ["receipt wrote a non-zero quantity", "REJECTED", "RECEIPT_MISMATCH", set("receipt", { quantity: 1 })],
  ["receipt read back before it was applied", "REJECTED", "RECEIPT_MISMATCH", set("receipt", { readAt: "2026-12-28T10:00:04.999Z" })],
  ["cut lists one sale twice", "REJECTED", "CUT_MISMATCH", (w) => { w.records.sourceCut.saleIds[1] = "sale-1"; }],
  ["sales known only up to before the cutoff", "REJECTED", "CUT_MISMATCH", set("sourceCut", { salesThrough: "2026-12-28T10:00:09.999Z" })],
];
