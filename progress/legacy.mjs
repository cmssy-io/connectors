// Offline reader for legacy connector state (CMS-2882). Pure: no file, network
// or clock access. Input is text the caller already holds, output is a frozen,
// canonical document. See LEGACY.md.
import { createHash } from "node:crypto";

export const LEGACY_FORMAT = "cmssy-legacy-import";
export const LEGACY_VERSION = 1;
export const ENVIRONMENTS = ["SANDBOX", "PRODUCTION"];
// Kinds a caller may assign to a stream.
export const JOURNAL_KINDS = [
  "allegro.apply", "allegro.created", "allegro.seller", "allegro.sku",
  "categories", "command", "cursor", "import", "sale",
];
export const STORE_KINDS = ["cancel", "cursor", "inventory", "order", "refund", "return", "review"];
// Schedules and diagnostics: counted under notPortable, never carried.
export const JOURNAL_DERIVED = ["allegro.reservations", "turn"];
export const STORE_DERIVED = ["evidence", "inventory.cycle", "inventory.last", "inventory.report", "sync"];

export class LegacyError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "LegacyError";
    this.code = code;
  }
}

// Messages name the place, never the value: rejected input may be a secret.
const fail = (code, message) => {
  throw new LegacyError(code, message);
};
const need = (ok, code, message) => ok || fail(code, message);

const ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
const CURSOR = /^[A-Za-z0-9_.:=+\/-]{1,256}$/;
const DIGEST = /^[a-f0-9]{64}$/;
const CODE = /^[A-Z][A-Z0-9_]{0,63}$/;
const PLAIN_ID = /^[A-Za-z0-9_.-]{1,100}$/;
const UUID_FILE = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}\.json$/;

const text = (pattern) => (v) => typeof v === "string" && pattern.test(v);
const credential = /(?:^|:)(?:ci_|cs_|gh[pousr]_|github_pat_|sk-|eyJ[A-Za-z0-9_-]+[.])/i;
const isId = (v) => text(ID)(v) && !credential.test(v);
const isDigest = text(DIGEST);
const isCode = text(CODE);
const isCursor = (v) => text(CURSOR)(v) && !credential.test(v);
const isInt = (v) => Number.isSafeInteger(v) && v >= 0;
const isBool = (v) => typeof v === "boolean";
const oneOf = (list) => (v) => list.includes(v);
const absent = (v) => v === undefined || v === null;
const maybe = (ok) => (v) => absent(v) || ok(v);
const plain = (v) =>
  v !== null && typeof v === "object" && Object.getPrototypeOf(v) === Object.prototype;

const sorted = (v) =>
  Array.isArray(v) ? v.map(sorted)
  : plain(v) ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sorted(v[k])]))
  : v;
const canon = (v) => JSON.stringify(sorted(v));
const sha = (v) => createHash("sha256").update(canon(v)).digest("hex");
const freeze = (v) => {
  if (v !== null && typeof v === "object") Object.values(v).forEach(freeze);
  return Object.freeze(v);
};

// Read own fields only and validate each one before use.
function pick(where, value, spec) {
  need(plain(value), "INVALID", `${where} must be an object`);
  const out = {};
  for (const [key, ok] of Object.entries(spec)) {
    const v = Object.hasOwn(value, key) ? value[key] : undefined;
    need(ok(v), "INVALID", `${where}.${key} is missing or malformed`);
    out[key] = v ?? null;
  }
  return out;
}

const exact = (where, value, keys) =>
  need(
    plain(value) && canon(Object.keys(value).sort()) === canon([...keys].sort()),
    "INVALID",
    `${where} must have exactly: ${keys.join(", ")}`,
  );

function readScope(scope) {
  exact("scope", scope, ["workspaceId", "integrationId", "environment", "accountId", "stream"]);
  return pick("scope", scope, {
    workspaceId: isId, integrationId: isId, environment: oneOf(ENVIRONMENTS),
    accountId: isId, stream: isId,
  });
}

function readKinds(kinds, known) {
  need(Array.isArray(kinds) && kinds.length > 0, "INVALID", "kinds must be a non-empty list");
  need(new Set(kinds).size === kinds.length && kinds.every(oneOf(known)), "INVALID",
    "kinds must be distinct legacy kinds of this source");
  return new Set(kinds);
}

const parse = (raw, where) => {
  try {
    return JSON.parse(raw);
  } catch {
    return fail("CORRUPT", `${where} is not valid JSON`);
  }
};

// Readable when the legacy id is unambiguous, hashed otherwise.
const operationId = (kind, id) =>
  kind + ":" + (PLAIN_ID.test(id) && !credential.test(id) ? id : "sha256:" + sha(id));

// A derived fingerprint never equals a new request fingerprint, so a retry
// under the same operationId conflicts instead of dispatching twice.
const receipt = (kind, id, status, { state = null, fingerprint, identity, remoteId = null, code = null }) => ({
  operationId: operationId(kind, id),
  kind,
  status,
  legacyState: state,
  fingerprint: fingerprint ?? sha(["legacy", kind, id, identity]),
  fingerprintOrigin: fingerprint ? "LEGACY" : "DERIVED",
  result: { remoteId, code: isCode(code) ? code : null },
});
const released = (kind, id, code) => ({
  released: { operationId: operationId(kind, id), kind, code: isCode(code) ? code : null },
});
const SKIP = { skip: true };
const keyed = (id, kind) => need(id !== "", "INVALID", `${kind} key has no id`);
const single = (id, kind) => need(id === "", "AMBIGUOUS", `${kind} key has an unexpected suffix`);

const JOURNAL = {
  command(id, entry) {
    keyed(id, "command");
    const { state, reason, outcome } = pick("command", entry, {
      state: oneOf(["CLAIMING", "CLAIMED", "APPLYING", "APPLIED", "REPORTING", "UNKNOWN", "REFUSED", "DONE"]),
      reason: maybe((v) => typeof v === "string"),
      outcome: maybe(isCode),
    });
    const c = pick("command.command", entry.command, {
      commandId: isId, listingId: isId, operation: isCode, contractVersion: isInt,
      assignmentRevision: isInt, listingRevision: isInt, attempt: isInt,
    });
    need(c.commandId === id, "MISMATCH", "command key and commandId differ");
    if (state === "REFUSED") return released("command", id, reason);
    const status =
      state !== "DONE" ? "PENDING"
      : outcome === "SUCCEEDED" ? "SUCCEEDED"
      : outcome === "REJECTED" ? "FAILED"
      : "PENDING";
    const identity = [c.commandId, c.listingId, c.operation, c.contractVersion, c.assignmentRevision, c.listingRevision];
    return { receipt: receipt("command", id, status, { state, identity, remoteId: c.listingId, code: reason }) };
  },
  sale(id, entry, origin) {
    keyed(id, "sale");
    const { state, sent, reason } = pick("sale", entry, {
      state: oneOf(["SENDING", "WAITING", "REFUSED", "DONE"]),
      sent: isDigest,
      reason: maybe((v) => typeof v === "string"),
    });
    if (state === "REFUSED") return released("sale", id, reason);
    let remoteId = null;
    if (state !== "SENDING") {
      const sale = pick("sale.sale", entry.sale, {
        saleId: (v) => v === id,
        orderId: state === "DONE" ? isId : maybe(isId),
      });
      if (state === "DONE")
        need(!entry.sale.blocked && entry.sale.status === "IMPORTED", "AMBIGUOUS", "Completed sale conflicts with its status");
      if (state === "DONE" && origin.sellerId)
        need(Array.isArray(entry.sale.offers) && entry.sale.offers.length && entry.sale.offers.every(x => x === "MATCHED"),
          "AMBIGUOUS", "Allegro sale lacks matched offers");
      remoteId = sale.orderId;
    }
    return {
      receipt: receipt("sale", id, state === "DONE" ? "SUCCEEDED" : "PENDING",
        { state, fingerprint: sent, remoteId, code: state === "WAITING" ? "WAITING" : null }),
    };
  },
  import(id, entry) {
    keyed(id, "import");
    const { state, sent, reason } = pick("import", entry, {
      state: oneOf(["SENDING", "REFUSED", "DONE"]),
      sent: isDigest,
      reason: maybe((v) => typeof v === "string"),
    });
    if (state === "REFUSED") return released("import", id, reason);
    return { receipt: receipt("import", id, state === "DONE" ? "SUCCEEDED" : "PENDING", { state, fingerprint: sent }) };
  },
  categories(id, entry) {
    single(id, "categories");
    const { state, fingerprint, snapshotId, reason } = pick("categories", entry, {
      state: oneOf(["SENDING", "REFUSED", "DONE"]),
      fingerprint: isDigest,
      snapshotId: isId,
      reason: maybe((v) => typeof v === "string"),
    });
    if (state === "REFUSED") return released("categories", snapshotId, reason);
    return {
      receipt: receipt("categories", snapshotId, state === "DONE" ? "SUCCEEDED" : "PENDING", { state, fingerprint }),
    };
  },
  cursor(id, entry) {
    need(isId(id), "INVALID", "cursor key has no valid name");
    need(plain(entry) && Object.hasOwn(entry, "after"), "INVALID", "Missing cursor");
    const { after } = pick("cursor", entry, { after: maybe(isCursor) });
    return { cursor: { name: id, value: after } };
  },
  turn(id, entry) {
    single(id, "turn");
    pick("turn", entry, { retry: isBool });
    return SKIP;
  },
  "allegro.apply"(id, entry) {
    keyed(id, "allegro.apply");
    const { state, action, offerId } = pick("allegro.apply", entry, {
      state: oneOf(["SENDING", "SENT", "REFUSED", "DONE"]),
      action: isDigest,
      offerId: entry?.state === "DONE" ? isId : maybe(isId),
    });
    if (state === "DONE") need(entry.result?.externalOfferId === offerId, "AMBIGUOUS", "Conflicting offer result");
    if (state === "REFUSED") return released("allegro.apply", id, "REFUSED");
    return {
      receipt: receipt("allegro.apply", id, state === "DONE" ? "SUCCEEDED" : "PENDING",
        { state, fingerprint: action, remoteId: offerId }),
    };
  },
  "allegro.created"(id, entry) {
    single(id, "allegro.created");
    const { offers } = pick("allegro.created", entry, { offers: plain });
    const pairs = Object.entries(offers);
    need(pairs.every(([offer, marker]) => isId(offer) && isId(marker)), "INVALID", "allegro.created.offers is malformed");
    need(new Set(pairs.map(([, marker]) => marker)).size === pairs.length, "AMBIGUOUS",
      "allegro.created maps one marker to two offers");
    return { mappings: pairs.map(([offer, marker]) => ({ kind: "allegro.created", localId: marker, remoteId: offer })) };
  },
  "allegro.sku"(id, entry) {
    need(isId(id), "INVALID", "allegro.sku key has no valid offer id");
    const { sku } = pick("allegro.sku", entry, { sku: isId });
    return { mappings: [{ kind: "allegro.sku", localId: sku, remoteId: id }] };
  },
  "allegro.seller"(id, entry, origin) {
    single(id, "allegro.seller");
    const { sellerId, sku, productId } = pick("allegro.seller", entry, {
      sellerId: isId, sku: maybe(isId), productId: maybe(isId),
    });
    need(sellerId === origin.sellerId, "ORIGIN_MISMATCH", "The journal is bound to another Allegro seller");
    need(absent(sku) === absent(productId), "INVALID", "allegro.seller binds sku and productId together");
    return { mappings: sku ? [{ kind: "allegro.seller", localId: sku, remoteId: productId }] : [] };
  },
  "allegro.reservations"(id, entry) {
    single(id, "allegro.reservations");
    pick("allegro.reservations", entry, { markers: (v) => Array.isArray(v) && v.every(isId) });
    return SKIP;
  },
};

const SETTLED = ["ALIGNED", "RESTORED"];
const stockStatus = maybe(oneOf([...SETTLED, "REVIEW"]));
const STORE = {
  order(id, value, origin) {
    const { status, orderId, blocked } = pick("order", value, {
      account: (v) => v === origin.sellerId,
      saleId: (v) => v === id,
      status: isCode,
      orderId: maybe(isId),
      blocked: maybe(isBool),
    });
    const done = status === "IMPORTED" && orderId !== null && !blocked;
    return {
      receipt: receipt("order", id, done ? "SUCCEEDED" : "PENDING",
        { state: status, identity: [id, orderId], remoteId: orderId, code: blocked ? "BLOCKED" : done ? null : status }),
    };
  },
  cancel(id, value) {
    const { orderId, status, lines } = pick("cancel", value, {
      orderId: isId,
      status: stockStatus,
      lines: (v) => Array.isArray(v) && v.every(plain),
    });
    const sent = lines
      .map((line, n) => pick(`cancel.lines[${n}]`, line, { command: isId, sent: maybe(isBool), status: stockStatus }))
      .some((line) => line.sent && !line.status);
    const done = SETTLED.includes(status);
    if (done) {
      const expected = lines.some(line => line.status === "RESTORED") ? "RESTORED" : "ALIGNED";
      need(lines.length && lines.every(line => SETTLED.includes(line.status) && (line.status !== "RESTORED" || line.sent === true)) && status === expected,
        "AMBIGUOUS", "Completed cancellation lacks confirmed line results");
    }
    const code = done ? status : status === "REVIEW" ? "STOCK_REVIEW" : sent ? "STOCK_COMMAND_SENT" : "CANCEL_UNCONFIRMED";
    return {
      receipt: receipt("cancel", id, done ? "SUCCEEDED" : "PENDING", { state: status, identity: [id, orderId], remoteId: orderId, code }),
    };
  },
  review(id, value) {
    const { status, orderId } = pick("review", value, { status: isCode, orderId: maybe(isId) });
    return { receipt: receipt("review", id, "PENDING", { state: status, identity: [id, orderId, status], remoteId: orderId, code: status }) };
  },
  refund(id, value) {
    const { orderId, saleId, status, action, amountPLNMinor } = pick("refund", value, {
      id: (v) => v === id,
      orderId: isId,
      saleId: isId,
      status: isCode,
      action: oneOf(["COMPLETED", "WAIT", "MANUAL_REVIEW"]),
      amountPLNMinor: isInt,
    });
    need((action === "COMPLETED") === (status === "SUCCESS"), "AMBIGUOUS", "refund status and action disagree");
    return {
      receipt: receipt("refund", id, action === "COMPLETED" ? "SUCCEEDED" : "PENDING",
        { state: status, identity: [id, saleId, orderId, amountPLNMinor], remoteId: orderId, code: action }),
    };
  },
  return(id, value) {
    const { orderId, saleId } = pick("return", value, {
      id: (v) => v === id,
      orderId: isId,
      saleId: isId,
      action: (v) => v === "MANUAL_REVIEW",
    });
    return { receipt: receipt("return", id, "PENDING", { identity: [id, saleId, orderId], remoteId: orderId, code: "MANUAL_REVIEW" }) };
  },
  cursor(id, value) {
    need(isCursor(value), "INVALID", "cursor is missing or malformed");
    return { cursor: { name: "events", value } };
  },
  // Only an in-flight or closed lifecycle carries a claim. Observations are
  // recomputed from the marketplace.
  inventory(id, value) {
    const { recordId, sku, command, lifecycle } = pick("inventory", value, {
      recordId: maybe(isId),
      sku: maybe(isId),
      command: maybe(isId),
      lifecycle: maybe(oneOf(["closed", "closing", "restocking", "activating"])),
    });
    if (!command && !lifecycle) return SKIP;
    need(recordId && sku, "INVALID", "inventory operation has no record link");
    // A closed offer can still be awaiting restock. Only reconciliation may settle it.
    const code = command ? "STOCK_COMMAND" : lifecycle.toUpperCase();
    return {
      receipt: receipt("inventory", id, "PENDING",
        { state: code, identity: [id, recordId, sku, command ?? lifecycle], remoteId: id, code }),
    };
  },
};
const STORE_FLAT = { cursor: "cursor", sync: "sync", "inventory/cycle": "inventory.cycle",
  "inventory/last": "inventory.last", "inventory/report": "inventory.report" };

function collect(source, scope, origin, kinds) {
  const state = {
    receipts: [], released: [], mappings: [], cursors: [],
    counts: { rows: 0, superseded: 0, tornTail: 0, credentials: 0, orphanTemp: 0, imported: 0, excluded: {}, notPortable: {} },
  };
  const bump = (bag, kind) => (state.counts[bag][kind] = (state.counts[bag][kind] ?? 0) + 1);
  return {
    state,
    add(kind, out) {
      if (out.skip) return bump("notPortable", kind);
      if (!kinds.has(kind)) return bump("excluded", kind);
      state.counts.imported++;
      if (out.receipt) state.receipts.push(out.receipt);
      if (out.released) state.released.push(out.released);
      if (out.cursor) state.cursors.push(out.cursor);
      state.mappings.push(...(out.mappings ?? []));
    },
    derived: (kind) => bump("notPortable", kind),
    seal() {
      const by = (...keys) => (a, b) => {
        const [x, y] = [a, b].map((row) => canon(keys.map((key) => row[key])));
        return x < y ? -1 : x > y ? 1 : 0;
      };
      const unique = (rows, ...keys) =>
        need(new Set(rows.map((row) => canon(keys.map((key) => row[key])))).size === rows.length,
          "AMBIGUOUS", "Two legacy rows claim one portable identity");
      unique([...state.receipts, ...state.released], "operationId");
      unique(state.mappings, "kind", "remoteId");
      unique(state.mappings, "kind", "localId");
      unique(state.cursors, "name");
      const { counts } = state;
      const body = {
        format: LEGACY_FORMAT,
        version: LEGACY_VERSION,
        source,
        scope,
        origin,
        // A backup cannot prove what happened after it was taken.
        dispatch: { mode: "BLOCKED", reason: "RESTORED" },
        unresolved: state.receipts.filter((row) => row.status === "PENDING").length,
        receipts: state.receipts.sort(by("operationId")),
        released: state.released.sort(by("operationId")),
        mappings: state.mappings.sort(by("kind", "remoteId")),
        cursors: state.cursors.sort(by("name")),
        counts,
      };
      return freeze({ ...sorted(body), digest: sha(body) });
    },
  };
}

function journalKey(key, { workspaceId, accountId, sellerId }) {
  const own = `${workspaceId}/${accountId}/`;
  const hits = [];
  if (key.startsWith(own)) hits.push(["", key.slice(own.length)]);
  if (key.startsWith("allegro/")) {
    need(sellerId, "ORIGIN_UNVERIFIED", "The journal has Allegro rows but origin.sellerId is not set");
    const channel = `allegro/${sellerId}/${own}`;
    if (key.startsWith(channel)) hits.push(["allegro.", key.slice(channel.length)]);
    if (key === `allegro/${own}seller`) hits.push(["allegro.", "seller"]);
  }
  need(hits.length > 0, "ORIGIN_MISMATCH", "A journal key belongs to another workspace, account or seller");
  need(hits.length === 1, "AMBIGUOUS", "A journal key matches two layouts");
  const [[family, rest]] = hits;
  const cut = rest.indexOf("/");
  const kind = family + (cut < 0 ? rest : rest.slice(0, cut));
  need(!!family === kind.startsWith("allegro."), "ORIGIN_MISMATCH", "Incorrect journal namespace");
  if (kind === "allegro.seller") need(key === `allegro/${own}seller`, "ORIGIN_MISMATCH", "Invalid seller marker");
  need(Object.hasOwn(JOURNAL, kind), "UNKNOWN_KIND", "A journal key has an unknown kind");
  const id = cut < 0 ? "" : rest.slice(cut + 1);
  if (kind === "allegro.apply" && id.includes("/")) {
    const prefix = own + "command/";
    need(id.startsWith(prefix) && isId(id.slice(prefix.length)), "ORIGIN_MISMATCH", "Nested command has a different scope");
  }
  return { kind, id };
}

// channel-connector/src/journal.mjs: a scope header, then { key, entry } rows.
export function readLegacyJournal({ text: input, scope: rawScope, kinds: rawKinds, origin: rawOrigin } = {}) {
  const scope = readScope(rawScope);
  const kinds = readKinds(rawKinds, JOURNAL_KINDS);
  need(plain(rawOrigin), "INVALID", "origin must be an object");
  exact("origin", { sellerId: null, ...rawOrigin }, ["apiUrl", "workspaceId", "accountId", "sellerId"]);
  const origin = pick("origin", rawOrigin, {
    apiUrl: (v) => typeof v === "string" && v !== "",
    workspaceId: isId, accountId: isId, sellerId: maybe(isId),
  });
  need(origin.workspaceId === scope.workspaceId && origin.accountId === scope.accountId, "ORIGIN_MISMATCH",
    "The journal origin is not the target workspace and account");
  need(typeof input === "string", "INVALID", "text must be a string");

  const end = input.lastIndexOf("\n") + 1;
  const lines = input.slice(0, end).split("\n").slice(0, -1);
  need(lines.length > 0, "ORIGIN_UNVERIFIED", "The journal has no scope header");
  const header = parse(lines[0], "Journal line 1");
  exact("Journal line 1", header, ["scope"]);
  // Same digest as channel-connector scopeOf: sha256 of the JSON array.
  const expected = createHash("sha256")
    .update(JSON.stringify([origin.apiUrl, origin.workspaceId, origin.accountId]))
    .digest("hex");
  need(header.scope === expected, "ORIGIN_MISMATCH", "The journal header does not match the declared origin");

  const latest = new Map();
  lines.slice(1).forEach((line, n) => {
    const row = parse(line, `Journal line ${n + 2}`);
    exact(`Journal line ${n + 2}`, row, ["key", "entry"]);
    need(typeof row.key === "string", "INVALID", `Journal line ${n + 2} has no key`);
    if (row.key.startsWith("allegro/")) {
      need(scope.environment === "SANDBOX", "ORIGIN_MISMATCH", "This Allegro journal is Sandbox only");
      if (row.key === `allegro/${origin.workspaceId}/${origin.accountId}/seller`)
        JOURNAL["allegro.seller"]("", row.entry, origin);
    }
    latest.delete(row.key);
    latest.set(row.key, row.entry);
  });
  const out = collect("channel-journal", scope,
    { workspaceId: origin.workspaceId, accountId: origin.accountId, sellerId: origin.sellerId, header: expected }, kinds);
  const { counts } = out.state;
  counts.rows = lines.length - 1;
  counts.superseded = counts.rows - latest.size;
  counts.tornTail = end < input.length ? 1 : 0;
  for (const [key, entry] of latest) {
    const { kind, id } = journalKey(key, origin);
    const item = JOURNAL[kind](id, entry, origin);

    out.add(kind, item);
  }
  if (origin.sellerId) {
    need(scope.environment === "SANDBOX", "ORIGIN_MISMATCH", "This Allegro journal is Sandbox only");
    need(latest.has(`allegro/${origin.workspaceId}/${origin.accountId}/seller`), "ORIGIN_UNVERIFIED", "Missing Allegro seller marker");
  }
  return out.seal();
}

// allegro-connector/src/store.js: one encodeURIComponent(key) + ".json" per key,
// under "hosted/<workspaceId>/<sellerId>/" as written by its CLI.
export function readLegacyAllegroStore({ files, scope: rawScope, kinds: rawKinds, origin: rawOrigin } = {}) {
  const scope = readScope(rawScope);
  need(scope.environment === "SANDBOX", "ORIGIN_MISMATCH", "This Allegro store is Sandbox only");
  const kinds = readKinds(rawKinds, STORE_KINDS);
  exact("origin", rawOrigin, ["workspaceId", "sellerId"]);
  const origin = pick("origin", rawOrigin, { workspaceId: isId, sellerId: text(/^[A-Za-z0-9_-]{1,128}$/) });
  need(origin.workspaceId === scope.workspaceId, "ORIGIN_MISMATCH", "The store origin is not the target workspace");
  need(Array.isArray(files), "INVALID", "files must be a list");
  files.forEach((file, n) => {
    exact(`files[${n}]`, file, ["name", "text"]);
    need(typeof file.name === "string" && typeof file.text === "string", "INVALID", `files[${n}] is malformed`);
  });
  need(new Set(files.map((file) => file.name)).size === files.length, "AMBIGUOUS", "Two files share one name");

  // The seller is the legacy key, not a SalesAccount: the caller declares the binding.
  const out = collect("allegro-store", scope, { ...origin, accountBinding: "DECLARED" }, kinds);
  const { counts } = out.state;
  counts.rows = files.length;
  const orders = new Map();
  const prefix = `hosted/${origin.workspaceId}/${origin.sellerId}/`;
  for (const { name, text: body } of files) {
    need(name.endsWith(".json") && !name.includes("/"), "INVALID", "A store file is not a .json entry");
    // Tokens are never parsed. A UUID name is the temp file of an interrupted write.
    if (name.startsWith("auth-")) { counts.credentials++; continue; }
    if (UUID_FILE.test(name)) { counts.orphanTemp++; continue; }
    let key;
    try {
      key = decodeURIComponent(name.slice(0, -5));
    } catch {
      fail("INVALID", "A store file name is not an encoded key");
    }
    need(encodeURIComponent(key) + ".json" === name, "AMBIGUOUS", "A store file name is not canonical");
    need(key.startsWith(prefix), "ORIGIN_MISMATCH", "A store key belongs to another workspace or seller");
    const rest = key.slice(prefix.length);
    const cut = rest.indexOf("/");
    const flat = Object.hasOwn(STORE_FLAT, rest);
    const kind = flat ? STORE_FLAT[rest] : cut < 0 ? "" : rest.slice(0, cut);
    const id = flat ? "" : rest.slice(cut + 1);
    if (STORE_DERIVED.includes(kind)) { out.derived(kind); continue; }
    need(Object.hasOwn(STORE, kind) && flat === (kind === "cursor"), "UNKNOWN_KIND", "A store key has an unknown kind");
    need(flat || isId(id), "INVALID", `${kind} key has no valid id`);
    const value = parse(body, `A ${kind} file`);
    const item = STORE[kind](id, value, origin);
    if (["order", "cancel", "review", "refund", "return"].includes(kind) && value.orderId) {
      const sale = ["refund","return"].includes(kind) ? value.saleId : id;
      need(!orders.has(sale) || orders.get(sale) === value.orderId, "AMBIGUOUS", "Conflicting order identities");
      orders.set(sale, value.orderId);
    }
    out.add(kind, item);
  }
  return out.seal();
}
