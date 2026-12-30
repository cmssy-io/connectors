// Fixtures are synthetic and written by the real legacy writers, so the reader
// is checked against the format they produce, not against a hand copy of it.
import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { test } from "node:test";
import { createStore } from "../allegro-connector/src/store.js";
import { scopeOf } from "../channel-connector/src/config.mjs";
import { openJournal } from "../channel-connector/src/journal.mjs";
import {
  JOURNAL_DERIVED, JOURNAL_KINDS, LegacyError, STORE_DERIVED, STORE_KINDS,
  readLegacyAllegroStore, readLegacyJournal,
} from "./legacy.mjs";

const API = "https://cmssy.example/graphql";
const SCOPE = { workspaceId: "ws1", integrationId: "int1", environment: "SANDBOX", accountId: "acc1", stream: "listing" };
const ORIGIN = { apiUrl: API, workspaceId: "ws1", accountId: "acc1", sellerId: "seller9" };
const SENT = "a".repeat(64);
const SECRET = "SECRET-lease-token-0001";
const command = (commandId, more = {}) => ({
  commandId, listingId: "l-" + commandId, operation: "UPDATE_PRICE", contractVersion: 2,
  assignmentRevision: 3, listingRevision: 4, attempt: 0, ...more,
});
const k = (...parts) => ["ws1", "acc1", ...parts].join("/");
const ak = (...parts) => ["allegro", "seller9", "ws1", "acc1", ...parts].join("/");

function temp(t) {
  const dir = fs.mkdtempSync(join(tmpdir(), "legacy-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function journalText(t, rows, scope = scopeOf(API, "ws1", "acc1")) {
  const dir = temp(t);
  const journal = openJournal({ dir, scope });
  for (const [key, entry] of rows) journal.put(key, entry);
  journal.close();
  return fs.readFileSync(join(dir, "journal.jsonl"), "utf8");
}

function storeFiles(t, rows, extra = []) {
  const dir = temp(t);
  const store = createStore(pathToFileURL(dir + "/"));
  for (const [key, value] of rows) store.set(key, value);
  for (const [name, text] of extra) fs.writeFileSync(join(dir, name), text);
  return fs.readdirSync(dir).map((name) => ({ name, text: fs.readFileSync(join(dir, name), "utf8") }));
}

const readJournal = (text, more = {}) =>
  readLegacyJournal({ text, scope: SCOPE, kinds: JOURNAL_KINDS, origin: typeof text==="string" && text.includes('"allegro/') ? ORIGIN : {...ORIGIN,sellerId:null}, ...more });
const rejects = (run, code, why) =>
  assert.throws(run, (error) => {
    assert.ok(error instanceof LegacyError, `${why}: expected a LegacyError, got ${error}`);
    assert.equal(error.code, code, `${why}: wrong refusal code (${error.message})`);
    return true;
  }, why);
const statuses = (result) => Object.fromEntries(result.receipts.map((r) => [r.operationId, r.status]));
const accounted = ({ counts: c }) =>
  c.superseded + c.imported + c.credentials + c.orphanTemp +
  [...Object.values(c.excluded), ...Object.values(c.notPortable)].reduce((a, b) => a + b, 0);

const JOURNAL_ROWS = [
  [k("command", "c-claiming"), { state: "CLAIMING", command: command("c-claiming") }],
  [k("command", "c-claimed"), { state: "CLAIMED", command: command("c-claimed"), leaseToken: SECRET, leaseUntil: "2026-01-01T00:00:00Z", payload: { title: "RAW-customer-title" } }],
  [k("command", "c-applying"), { state: "APPLYING", command: command("c-applying"), leaseToken: SECRET, startedAt: 1 }],
  [k("command", "c-applied"), { state: "APPLIED", command: command("c-applied"), result: { raw: "RAW-result" } }],
  [k("command", "c-reporting"), { state: "REPORTING", command: command("c-reporting"), report: { outcome: "SUCCEEDED" } }],
  [k("command", "c-unknown"), { state: "UNKNOWN", command: command("c-unknown"), reason: "LEASE_LOST", applied: false }],
  [k("command", "c-refused"), { state: "REFUSED", command: command("c-refused"), attemptedAt: 5, reason: "RATE_LIMITED" }],
  [k("command", "c-done"), { state: "CLAIMING", command: command("c-done") }],
  [k("command", "c-done"), { state: "DONE", command: command("c-done"), outcome: "SUCCEEDED" }],
  [k("command", "c-rejected"), { state: "DONE", command: command("c-rejected"), outcome: "REJECTED", reason: "INVALID_FIELD" }],
  [k("command", "c-odd"), { state: "DONE", command: command("c-odd"), outcome: "UNKNOWN" }],
  [k("sale", "s-done"), { state: "DONE", sent: SENT, sale: { saleId: "s-done", status: "IMPORTED", orderId: "o1", offers: ["MATCHED"] } }],
  [k("sale", "s-waiting"), { state: "WAITING", sent: SENT, sale: { saleId: "s-waiting", status: "PENDING", offers: [] } }],
  [k("sale", "s-sending"), { state: "SENDING", sent: SENT }],
  [k("import", "sess1", 0, 2), { state: "SENDING", sent: SENT, observedAt: "2026-01-01T00:00:00Z" }],
  [k("categories"), { state: "DONE", snapshotId: "snap1", assignmentRevision: 3, fingerprint: SENT, sentAt: 1, baseGeneration: 1, generation: 2 }],
  [k("cursor", "openCommands"), { after: "cur=1" }],
  [k("turn"), { retry: true }],
  ["allegro/ws1/acc1/seller", { sellerId: "seller9", sku: "SKU1", productId: "p1" }],
  [ak("created"), { offers: { 111: "marker-a" } }],
  [ak("sku", "222"), { sku: "SKU1" }],
  [ak("reservations"), { markers: ["marker-a", "marker-b"] }],
  [ak("apply", "k1"), { state: "DONE", type: "CREATE", action: SENT, offerId: "111", externalId: "marker-a", result: { at: "x", externalOfferId:"111" } }],
  [ak("apply", "k2"), { state: "SENDING", type: "CREATE", action: SENT, externalId: "marker-b" }],
  [ak("apply", "k3"), { state: "SENT", type: "QUANTITY", action: SENT, offerId: "222", operation: "/op/1", retryAt: 9 }],
];

test("a journal written by the legacy connector maps recorded states to pinned portable statuses", (t) => {
  const result = readJournal(journalText(t, JOURNAL_ROWS));
  // Pinned in full: a state added, dropped or remapped must be a decision.
  assert.deepEqual(statuses(result), {
    "allegro.apply:k1": "SUCCEEDED",
    "allegro.apply:k2": "PENDING",
    "allegro.apply:k3": "PENDING",
    "categories:snap1": "SUCCEEDED",
    "command:c-applied": "PENDING",
    "command:c-applying": "PENDING",
    "command:c-claimed": "PENDING",
    "command:c-claiming": "PENDING",
    "command:c-done": "SUCCEEDED",
    "command:c-odd": "PENDING",
    "command:c-rejected": "FAILED",
    "command:c-reporting": "PENDING",
    "command:c-unknown": "PENDING",
    // sha256 of the JSON string "sess1/0/2": joining the parts would let two ids collide.
    "import:sha256:5af73e2b9888313a07ce39f88c7903e68fc576ff87da90a7ad1412225dfbbafa": "PENDING",
    "sale:s-done": "SUCCEEDED",
    "sale:s-sending": "PENDING",
    "sale:s-waiting": "PENDING",
  }, "An unfinished legacy state must stay PENDING: marking it done would let a writer advance over an effect nobody confirmed");
  assert.equal(result.unresolved, 12, "unresolved must count every PENDING receipt, it is what blocks dispatch");
  assert.deepEqual(result.released, [{ operationId: "command:c-refused", kind: "command", code: "RATE_LIMITED" }],
    "A refused claim had no effect and holds no receipt, but must still be reported");
  assert.deepEqual(result.dispatch, { mode: "BLOCKED", reason: "RESTORED" },
    "An import is a restored backup: dispatch stays blocked until external evidence is checked");
  assert.deepEqual(result.mappings, [
    { kind: "allegro.created", localId: "marker-a", remoteId: "111" },
    { kind: "allegro.seller", localId: "SKU1", remoteId: "p1" },
    { kind: "allegro.sku", localId: "SKU1", remoteId: "222" },
  ]);
  assert.deepEqual(result.cursors, [{ name: "openCommands", value: "cur=1" }]);
  assert.deepEqual(result.receipts.find((r) => r.operationId === "sale:s-done"), {
    operationId: "sale:s-done", kind: "sale", status: "SUCCEEDED", legacyState: "DONE",
    fingerprint: SENT, fingerprintOrigin: "LEGACY", result: { remoteId: "o1", code: null },
  });
  const done = result.receipts.find((r) => r.operationId === "command:c-done");
  assert.equal(done.fingerprintOrigin, "DERIVED", "The legacy command journal stored no request fingerprint, so it must not be labelled as one");
  assert.deepEqual(result.counts, {
    rows: 25, superseded: 1, tornTail: 0, credentials: 0, orphanTemp: 0, imported: 22,
    excluded: {}, notPortable: { turn: 1, "allegro.reservations": 1 },
  });
  assert.equal(accounted(result), result.counts.rows, "Every legacy row must be accounted for, a row in no bucket was dropped silently");
  assert.deepEqual(result.scope, SCOPE);
});

test("the importable and derived kinds are pinned and each one is exercised", (t) => {
  assert.deepEqual(JOURNAL_KINDS, ["allegro.apply", "allegro.created", "allegro.seller", "allegro.sku", "categories", "command", "cursor", "import", "sale"]);
  assert.deepEqual(JOURNAL_DERIVED, ["allegro.reservations", "turn"]);
  assert.deepEqual(STORE_KINDS, ["cancel", "cursor", "inventory", "order", "refund", "return", "review"]);
  assert.deepEqual(STORE_DERIVED, ["evidence", "inventory.cycle", "inventory.last", "inventory.report", "sync"]);
  // One kind per call: a kind whose handler emits nothing would show as imported 0.
  const text = journalText(t, JOURNAL_ROWS);
  for (const kind of JOURNAL_KINDS) {
    const { counts } = readJournal(text, { kinds: [kind] });
    assert.ok(counts.imported > 0, `${kind} is importable but the fixture has no row of it, so nothing proves its mapping`);
    assert.equal(counts.excluded[kind], undefined, `${kind} was selected yet counted as excluded`);
  }
});

test("credentials and raw payloads never reach the output or an error", (t) => {
  const text = journalText(t, JOURNAL_ROWS);
  assert.ok(text.includes(SECRET) && text.includes("RAW-customer-title"), "fixture must really hold a lease token and a raw payload");
  const out = JSON.stringify(readJournal(text));
  for (const leak of [SECRET, "RAW-customer-title", "RAW-result", API])
    assert.ok(!out.includes(leak), `The portable document carries ${leak.slice(0, 6)}..., which the contract bans from operational exports`);
  const bad = journalText(t, [[k("command", "c1"), { state: "CLAIMED", command: command("c1", { listingId: SECRET + " bad" }) }]]);
  assert.throws(() => readJournal(bad), (error) => error.code === "INVALID" && !error.message.includes("SECRET"),
    "A refusal must name the field, not echo the rejected value");
});

test("output is deterministic, idempotent and frozen", (t) => {
  const text = journalText(t, JOURNAL_ROWS);
  const [head, ...rows] = text.trimEnd().split("\n");
  // Distinct keys only: reordering puts of one key would change which one wins.
  const shuffled = [head, ...rows.filter((row) => !row.includes("c-done")).reverse(), ...rows.filter((row) => row.includes("c-done"))].join("\n") + "\n";
  const a = readJournal(text);
  assert.equal(JSON.stringify(readJournal(text)), JSON.stringify(a), "Reading the same bytes twice must give the same document");
  assert.equal(readJournal(shuffled).digest, a.digest, "Row order across distinct keys is not state and must not change the digest");
  assert.match(a.digest, /^[a-f0-9]{64}$/);
  const small = readJournal(journalText(t, [[k("cursor", "openCommands"), { after: null }]]), { kinds: ["cursor"] });
  assert.equal(small.digest, "b527b0d6f1b21ba5808949ed187ba98ba5d4210e90f84c6db811a998714467fe", "The canonical form changed: stored imports would no longer compare equal");
  assert.ok(Object.isFrozen(a) && Object.isFrozen(a.receipts) && Object.isFrozen(a.receipts[0].result));
  const other = readJournal(journalText(t, [...JOURNAL_ROWS, [k("sale", "s-sending"), { state: "DONE", sent: SENT, sale: { saleId: "s-sending", offers:["MATCHED"], status:"IMPORTED", orderId: "o2" } }]]));
  assert.notEqual(other.digest, a.digest, "A later put changes state and must change the digest");
  assert.equal(statuses(other)["sale:s-sending"], "SUCCEEDED", "The last put of a key wins, as in the legacy loader");
});

test("an unselected kind is counted, not dropped", (t) => {
  const result = readJournal(journalText(t, JOURNAL_ROWS), { kinds: ["command"] });
  assert.deepEqual(result.counts.excluded, { sale: 3, import: 1, categories: 1, cursor: 1, "allegro.seller": 1, "allegro.created": 1, "allegro.sku": 1, "allegro.apply": 3 });
  assert.ok(result.receipts.length === 9 && result.receipts.every((r) => r.kind === "command"));
  assert.equal(accounted(result), result.counts.rows);
});

test("a torn final line is reported", (t) => {
  const text = journalText(t, [[k("cursor", "openCommands"), { after: "c1" }]]);
  const result = readJournal(text + '{"key":"ws1/acc1/command/x","entry":{"sta');
  assert.equal(result.counts.tornTail, 1, "The legacy loader truncates a torn tail silently, the import must say it saw one");
  assert.equal(readJournal(text).counts.tornTail, 0);
});

test("a journal is refused unless its origin and target are proven", (t) => {
  const row = [k("cursor", "openCommands"), { after: null }];
  const text = journalText(t, [row]);
  const cases = [
    ["ORIGIN_MISMATCH", "header written for another API", () => readJournal(text, { origin: { ...ORIGIN, apiUrl: "https://other.example/graphql" } })],
    ["ORIGIN_MISMATCH", "header written for another account", () => readJournal(journalText(t, [row], scopeOf(API, "ws1", "acc2")))],
    ["ORIGIN_MISMATCH", "target account differs from the journal account", () => readJournal(text, { scope: { ...SCOPE, accountId: "acc2" } })],
    ["ORIGIN_MISMATCH", "target workspace differs from the journal workspace", () => readJournal(text, { scope: { ...SCOPE, workspaceId: "ws2" } })],
    ["ORIGIN_MISMATCH", "row keyed to another account", () => readJournal(journalText(t, [["ws1/acc2/cursor/openCommands", { after: null }]]))],
    ["ORIGIN_MISMATCH", "seller row bound to another seller", () => readJournal(journalText(t, [["allegro/ws1/acc1/seller", { sellerId: "seller8" }]]))],
    ["ORIGIN_MISMATCH", "Allegro row of another seller", () => readJournal(journalText(t, [["allegro/seller8/ws1/acc1/sku/1", { sku: "S" }]]))],
    ["ORIGIN_UNVERIFIED", "Allegro rows without a declared seller", () => readJournal(journalText(t, [[ak("sku", "1"), { sku: "S" }]]), { origin: { apiUrl: API, workspaceId: "ws1", accountId: "acc1" } })],
    ["ORIGIN_UNVERIFIED", "no header", () => readJournal("")],
    ["INVALID", "header with extra fields", () => readJournal('{"scope":"x","key":"y"}\n')],
    ["INVALID", "missing stream", () => readJournal(text, { scope: { ...SCOPE, stream: undefined } })],
    ["INVALID", "extra scope field such as a hostname", () => readJournal(text, { scope: { ...SCOPE, host: "h" } })],
    ["INVALID", "environment outside SANDBOX and PRODUCTION", () => readJournal(text, { scope: { ...SCOPE, environment: "STAGING" } })],
    ["INVALID", "no kinds", () => readJournal(text, { kinds: [] })],
    ["INVALID", "derived kind assigned to a stream", () => readJournal(text, { kinds: ["turn"] })],
    ["INVALID", "extra origin field", () => readJournal(text, { origin: { ...ORIGIN, tokenId: "t" } })],
    ["INVALID", "text is not a string", () => readJournal(Buffer.from(text))],
  ];
  for (const [code, why, run] of cases) rejects(run, code, why);
  assert.equal(readJournal(text).cursors[0].value, null, "the base fixture of these cases must itself be accepted");
});

test("an ambiguous or unknown journal row refuses the whole import", (t) => {
  const one = (key, entry) => () => readJournal(journalText(t, [[key, entry]]));
  const cases = [
    ["UNKNOWN_KIND", "unknown kind", one(k("mystery", "1"), {})],
    ["UNKNOWN_KIND", "prototype name as kind", one(k("constructor", "1"), {})],
    ["INVALID", "unknown command state", one(k("command", "c1"), { state: "PAUSED", command: command("c1") })],
    ["INVALID", "command without identity", one(k("command", "c1"), { state: "DONE", outcome: "SUCCEEDED" })],
    ["MISMATCH", "key and commandId differ", one(k("command", "c1"), { state: "DONE", command: command("c2"), outcome: "SUCCEEDED" })],
    ["INVALID", "sale DONE without an order", one(k("sale", "s1"), { state: "DONE", sent: SENT, sale: { saleId: "s1" } })],
    ["INVALID", "sale view of another sale", one(k("sale", "s1"), { state: "DONE", sent: SENT, sale: { saleId: "s2", orderId: "o1" } })],
    ["INVALID", "sale without a fingerprint", one(k("sale", "s1"), { state: "SENDING" })],
    ["INVALID", "apply DONE without an offer", one(ak("apply", "k1"), { state: "DONE", action: SENT })],
    ["INVALID", "missing cursor", one(k("cursor", "openCommands"), {})],
    ["AMBIGUOUS", "missing status", one(k("sale", "s1"),{state:"DONE",sent:SENT,sale:{saleId:"s1",orderId:"o1"}})],
    ["INVALID", "cursor with spaces", one(k("cursor", "openCommands"), { after: "a b" })],
    ["INVALID", "entry is not an object", one(k("turn"), null)],
    ["AMBIGUOUS", "one marker for two offers", one(ak("created"), { offers: { 1: "m", 2: "m" } })],
    ["AMBIGUOUS", "suffix on a singleton key", one(k("turn", "x"), { retry: true })],
    ["CORRUPT", "broken line", () => readJournal(journalText(t, []) + "{nope\n")],
    ["INVALID", "row with a foreign field", () => readJournal(journalText(t, []) + '{"key":"ws1/acc1/turn","entry":{"retry":true},"x":1}\n')],
    ["INVALID", "second header", () => readJournal(journalText(t, []) + '{"scope":"x"}\n')],
  ];
  for (const [code, why, run] of cases) rejects(run, code, why);
});

const STORE_SCOPE = { ...SCOPE, stream: "orders" };
const STORE_ORIGIN = { workspaceId: "ws1", sellerId: "seller9" };
const p = (rest) => "hosted/ws1/seller9/" + rest;
const receiptOf = (saleId, more = {}) => ({ id: "r-" + saleId, saleId, status: "IMPORTED", blocked: false, orderId: "o-" + saleId, account: "seller9", channelId: null, lines: [{ lineId: "L1", quantity: 1, recordId: "rec1", sku: "RAW-sku" }], ...more });
const STORE_ROWS = [
  [p("order/s1"), receiptOf("s1")],
  [p("order/s2"), receiptOf("s2", { blocked: true })],
  [p("order/s3"), receiptOf("s3", { status: "PENDING", orderId: null })],
  [p("cancel/s1"), { orderId: "o-s1", created: 1, status: "RESTORED", lines: [{ id: "L1", command: "cmd-1", sent: true, status: "RESTORED", offerId: "777" }] }],
  [p("cancel/s4"), { orderId: "o-s4", created: 1, lines: [{ id: "L1", command: "cmd-2", sent: true }] }],
  [p("cancel/s5"), { orderId: "o-s5", created: 1, status: "REVIEW", lines: [] }],
  [p("cancel/s6"), { orderId: "o-s6", created: 1, lines: [{ id: "L1", command: "cmd-3" }] }],
  [p("review/s2"), { orderId: "o-s2", status: "MANUAL_REVIEW" }],
  [p("review/s7"), { status: "CANCELLED_BEFORE_MAPPING", sale: "r-s7" }],
  [p("refund/rf1"), { id: "rf1", orderId: "o-s1", saleId: "s1", status: "SUCCESS", amountPLNMinor: 1999, action: "COMPLETED" }],
  [p("refund/rf2"), { id: "rf2", orderId: "o-s1", saleId: "s1", status: "IN_PROGRESS", amountPLNMinor: 500, action: "WAIT" }],
  [p("return/rt1"), { id: "rt1", orderId: "o-s1", saleId: "s1", status: "CREATED", items: [{ offerId: "777", quantity: 1 }], action: "MANUAL_REVIEW" }],
  [p("cursor"), "ev-100"],
  [p("inventory/777"), { recordId: "rec1", sku: "SKU1", command: "cmd-9" }],
  [p("inventory/778"), { recordId: "rec1", sku: "SKU1", lifecycle: "activating", activation: "act-1", at: 1 }],
  [p("inventory/779"), { recordId: "rec1", sku: "SKU1", lifecycle: "closed" }],
  [p("inventory/780"), { recordId: "rec1", sku: "SKU1", observedActive: true }],
  [p("inventory/781"), {}],
  [p("inventory/cycle"), { digest: "d", offset: 10, summary: [] }],
  [p("inventory/last"), 1700000000000],
  [p("inventory/report"), {}],
  [p("sync"), { ordersAt: 1, lastPage: { read: 1, records: [] } }],
  [p("evidence/run1"), { marker: "qa-1", operations: [] }],
];
const AUTH = ["auth-client1.json", `{"access":"${SECRET}","refresh":"${SECRET}"`];
const ORPHAN = ["0b9f4a7e-1c2d-4e5f-8a9b-0c1d2e3f4a5b.json", '{"half":'];
const readStore = (files, more = {}) =>
  readLegacyAllegroStore({ files, scope: STORE_SCOPE, kinds: STORE_KINDS, origin: STORE_ORIGIN, ...more });

test("an Allegro store written by the legacy connector maps to pinned portable records", (t) => {
  const files = storeFiles(t, STORE_ROWS, [AUTH, ORPHAN]);
  const result = readStore(files);
  assert.deepEqual(
    Object.fromEntries(result.receipts.map((r) => [r.operationId, [r.status, r.result.code, r.result.remoteId]])),
    {
      "cancel:s1": ["SUCCEEDED", "RESTORED", "o-s1"],
      "cancel:s4": ["PENDING", "STOCK_COMMAND_SENT", "o-s4"],
      "cancel:s5": ["PENDING", "STOCK_REVIEW", "o-s5"],
      "cancel:s6": ["PENDING", "CANCEL_UNCONFIRMED", "o-s6"],
      "inventory:777": ["PENDING", "STOCK_COMMAND", "777"],
      "inventory:778": ["PENDING", "ACTIVATING", "778"],
      "inventory:779": ["PENDING", "CLOSED", "779"],
      "order:s1": ["SUCCEEDED", null, "o-s1"],
      "order:s2": ["PENDING", "BLOCKED", "o-s2"],
      "order:s3": ["PENDING", "PENDING", null],
      "refund:rf1": ["SUCCEEDED", "COMPLETED", "o-s1"],
      "refund:rf2": ["PENDING", "WAIT", "o-s1"],
      "return:rt1": ["PENDING", "MANUAL_REVIEW", "o-s1"],
      "review:s2": ["PENDING", "MANUAL_REVIEW", "o-s2"],
      "review:s7": ["PENDING", "CANCELLED_BEFORE_MAPPING", null],
    },
    "A stock command that was sent without a confirmed result, a blocked sale and every review must stay PENDING: a second stock delta is the failure this guards",
  );
  assert.equal(result.unresolved, 12);
  assert.deepEqual(result.cursors, [{ name: "events", value: "ev-100" }]);
  assert.deepEqual(result.origin, { workspaceId: "ws1", sellerId: "seller9", accountBinding: "DECLARED" },
    "The seller to SalesAccount binding cannot be read from the store, the output must say it was declared");
  assert.deepEqual(result.counts, {
    rows: 25, superseded: 0, tornTail: 0, credentials: 1, orphanTemp: 1, imported: 16, excluded: {},
    notPortable: { evidence: 1, inventory: 2, "inventory.cycle": 1, "inventory.last": 1, "inventory.report": 1, sync: 1 },
  });
  assert.equal(accounted(result), result.counts.rows, "Every store file must be accounted for");
  const out = JSON.stringify(result);
  for (const leak of [SECRET, "RAW-sku", "1999"])
    assert.ok(!out.includes(leak), `The portable document carries ${leak.slice(0, 6)}...: tokens, order lines and amounts stay behind`);
  assert.equal(readStore([...files].reverse()).digest, result.digest, "Directory listing order is not state");
  for (const kind of STORE_KINDS)
    assert.ok(readStore(files, { kinds: [kind] }).counts.imported > 0, `${kind} is importable but no fixture row proves its mapping`);
});

test("an Allegro store is refused when identity is unproven or a record is ambiguous", (t) => {
  const one = (key, value, more) => () => readStore(storeFiles(t, [[key, value]]), more);
  const raw = (name, text = "{}") => () => readStore([{ name, text }]);
  const cases = [
    ["ORIGIN_MISMATCH", "store of another seller", one("hosted/ws1/seller8/cursor", "ev-1")],
    ["ORIGIN_MISMATCH", "store of another workspace", one("hosted/ws2/seller9/cursor", "ev-1")],
    ["ORIGIN_MISMATCH", "legacy layout without a workspace", one("seller9/cursor", "ev-1")],
    ["ORIGIN_MISMATCH", "target workspace differs", one(p("cursor"), "ev-1", { scope: { ...STORE_SCOPE, workspaceId: "ws2" } })],
    ["INVALID", "receipt of another seller", one(p("order/s1"), receiptOf("s1", { account: "seller8" }))],
    ["INVALID", "receipt of another sale", one(p("order/s1"), receiptOf("s2"))],
    ["INVALID", "refund keyed under another id", one(p("refund/rf1"), { id: "rf2", orderId: "o", saleId: "s", status: "SUCCESS", amountPLNMinor: 1, action: "COMPLETED" })],
    ["AMBIGUOUS", "refund done but not successful", one(p("refund/rf1"), { id: "rf1", orderId: "o", saleId: "s", status: "WAITING", amountPLNMinor: 1, action: "COMPLETED" })],
    ["INVALID", "unknown stock lifecycle", one(p("inventory/777"), { recordId: "r", sku: "s", lifecycle: "paused" })],
    ["INVALID", "stock command without a record link", one(p("inventory/777"), { command: "cmd-1" })],
    ["INVALID", "unknown cancel status", one(p("cancel/s1"), { orderId: "o", status: "DONE", lines: [] })],
    ["INVALID", "return not under review", one(p("return/rt1"), { id: "rt1", orderId: "o", saleId: "s", action: "DONE" })],
    ["UNKNOWN_KIND", "unknown kind", one(p("mystery/1"), {})],
    ["UNKNOWN_KIND", "nested cursor", one(p("cursor/x"), "ev-1")],
    ["UNKNOWN_KIND", "prototype name as key", one(p("constructor"), {})],
    ["CORRUPT", "broken JSON", raw(encodeURIComponent(p("order/s1")) + ".json", "{nope")],
    ["AMBIGUOUS", "non-canonical file name", raw("hosted%2fws1%2Fseller9%2Fcursor.json", '"ev-1"')],
    ["AMBIGUOUS", "two files with one name", () => readStore([{ name: "a.json", text: "1" }, { name: "a.json", text: "2" }])],
    ["INVALID", "not a store entry", raw("notes.txt")],
    ["INVALID", "missing sellerId", one(p("cursor"), "ev-1", { origin: { workspaceId: "ws1" } })],
  ];
  for (const [code, why, run] of cases) rejects(run, code, why);
});

test("Allegro rejects missing seller evidence, ambiguous SKU ownership and environment changes", (t) => {
  const marker = ["allegro/ws1/acc1/seller", { sellerId: "seller9" }];
  const sku = [ak("sku","1"), { sku: "shared" }];
  rejects(() => readJournal(journalText(t,[sku])), "ORIGIN_UNVERIFIED", "missing marker");
  rejects(() => readJournal(journalText(t,[[k("allegro.sku","1"),sku[1]]])), "ORIGIN_MISMATCH", "missing seller prefix");
  rejects(() => readJournal(journalText(t,[marker,sku,[ak("sku","2"),sku[1]]])), "AMBIGUOUS", "one sku for two offers");
  const scope = {...SCOPE,environment:"PRODUCTION"};
  rejects(() => readJournal(journalText(t,[marker,sku]),{scope}), "ORIGIN_MISMATCH", "wrong journal environment");
  rejects(() => readStore(storeFiles(t,STORE_ROWS),{scope}), "ORIGIN_MISMATCH", "wrong store environment");
});

test("contradictory terminal states cannot settle an effect", (t) => {
  const sale = {state:"DONE",sent:SENT,sale:{saleId:"s1",orderId:"o1",blocked:true}};
  rejects(() => readJournal(journalText(t,[[k("sale","s1"),sale]])), "AMBIGUOUS", "blocked sale");
  const cancel = {orderId:"o1",status:"RESTORED",lines:[{sent:true,command:"c1"}]};
  rejects(() => readStore(storeFiles(t,[[p("cancel/s1"),cancel]])), "AMBIGUOUS", "unconfirmed line");
  const key = "ci_" + "x".repeat(90);
  const input = journalText(t,[[k("sale",key),{state:"SENDING",sent:SENT}]]);
  assert.ok(!JSON.stringify(readJournal(input)).includes(key));
});

test("Allegro settlement requires consistent offers and a single order per sale", t => {
  const marker = ["allegro/ws1/acc1/seller", { sellerId:"seller9" }];
  const sale = {state:"DONE",sent:SENT,sale:{saleId:"s1",status:"IMPORTED",orderId:"o1",offers:["UNKNOWN"]}};
  rejects(() => readJournal(journalText(t,[marker,[k("sale","s1"),sale]])), "AMBIGUOUS", "unmatched offer");
  const apply = {state:"DONE",action:SENT,offerId:"1",result:{externalOfferId:"2"}};
  rejects(() => readJournal(journalText(t,[marker,[ak("apply","op"),apply]])), "AMBIGUOUS", "different offer");
  const cancel = {orderId:"o2",status:"RESTORED",lines:[{sent:true,status:"RESTORED",command:"c1"}]};
  rejects(() => readStore(storeFiles(t,[STORE_ROWS[0],[p("cancel/s1"),cancel]]),{kinds:["order"]}), "AMBIGUOUS", "conflict in excluded cancellation");
  cancel.lines[0].sent = false;
  rejects(() => readStore(storeFiles(t,[[p("cancel/s1"),cancel]])), "AMBIGUOUS", "unsent cancellation");
});

test("seller binding covers generic rows and embedded command keys", t => {
  const marker = ["allegro/ws1/acc1/seller", { sellerId: "seller9" }];
  const sale = [k("sale","a"), {state:"SENDING",sent:SENT}];
  rejects(() => readJournal(journalText(t,[sale]), {origin:ORIGIN}), "ORIGIN_UNVERIFIED", "missing seller");
  const apply = {state:"SENDING",action:SENT};
  rejects(() => readJournal(journalText(t,[marker,[ak("apply","ws2/acc1/command/c"),apply]])), "ORIGIN_MISMATCH", "nested command");
  assert.equal(readJournal(journalText(t,[marker,[ak("apply","ws1/acc1/command/c"),apply]])).unresolved,1);
});
