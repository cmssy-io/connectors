import { ProgressError, sealSnapshot } from "./src/contract.mjs";

// A progress partition has one cursor and one mapping namespace. Never flatten
// incompatible namespaces or guess whether two cursors describe the same feed.
export function legacySnapshot({ counts, scope, cursors, mappings, receipts, unresolved }) {
  if (counts.tornTail) throw new ProgressError("TORN_TAIL", "journal ends with an incomplete line");
  if (cursors.length > 1 || new Set(mappings.map((row) => row.kind)).size > 1)
    throw new ProgressError("AMBIGUOUS", "multiple cursors or mapping kinds in one partition");
  if (!receipts.length && !mappings.length && !cursors.length)
    throw new ProgressError("EMPTY_SELECTION", "no portable state was selected");

  // Revisions establish a local ordering only. An unresolved legacy hint is
  // never treated as proof of a completed effect.
  let revision = 0;
  const rows = receipts.map(({ operationId, fingerprint, kind, status, result }) => ({
    operationId, fingerprint, kind, status,
    result: status === "PENDING" ? null : result,
    intentRevision: ++revision,
    outcomeRevision: status === "PENDING" ? null : ++revision,
  }));
  return sealSnapshot([{
    scope, revision: revision + 1, mode: "BLOCKED", blockReason: "RESTORED", restoreId: null,
    evidence: null, pending: unresolved, cursor: cursors[0]?.value ?? null, cycle: null,
    receipts: rows, mappings: mappings.map(({ localId, remoteId }) => ({ localId, remoteId })),
  }]);
}
