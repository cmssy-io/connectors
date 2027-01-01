// @ts-check
// CMS-2910: optional pinned SKU map for discoverAccount, offline (synthetic SDK transport).
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readConfig } from "../../channel-connector/src/config.mjs";
import { discoverAccount } from "../src/discovery.mjs";
import { OlxError } from "../src/olx.mjs";

const SECRET = "SECRET-SKU-ü-77";
const accountId = "1".repeat(24);
const env = {
  CMSSY_API_URL: "https://offline.invalid/graphql",
  CMSSY_TOKEN: `ci_${"a".repeat(24)}_${"b".repeat(24)}_${"A".repeat(43)}`,
  CMSSY_ACCOUNT_ID: accountId,
  OLX_SELLER_ID: "42",
  OLX_EXPECTED_ACTIVE: "3",
};
const config = readConfig(env);
const header = ["v1", config.workspaceId, config.integrationId, accountId, "42"];

const roots = [];
after(() => roots.forEach((dir) => rmSync(dir, { recursive: true, force: true })));
const tmp = () => {
  const dir = mkdtempSync(join(tmpdir(), "olx-sku-"));
  roots.push(dir);
  return dir;
};

const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
const tsv = (rows, head = header) => [head.join("\t"), ...rows.map((r) => r.join("\t"))].join("\n") + "\n";
/** Map env for exact bytes; the pin defaults to their digest. */
function mapEnv(dir, content, pin) {
  const bytes = Buffer.isBuffer(content) ? content : Buffer.from(content, "utf8");
  const file = join(dir, "sku-map.tsv");
  writeFileSync(file, bytes);
  return { OLX_SKU_MAP_FILE: file, OLX_SKU_MAP_SHA256: pin ?? sha(bytes) };
}

const ads = [
  { id: 101, title: "SKU-LIKE-TITLE", external_id: "EXT-9", status: "active" },
  { id: 102, title: "Two", status: "active" },
  { id: 103, title: "Three", status: "active" },
];

/** Synthetic Cmssy (GraphQL via SDK) and OLX on one fetch; state is shared across runs. */
function world() {
  const state = {
    work: {
      accountId,
      scanId: "2".repeat(24),
      pass: 1,
      nextSequence: 0,
      cursor: null,
      status: "SCANNING",
      sessionRemaining: 20000,
      retryAt: null,
      consentExpiresAt: new Date(Date.now() + 86400000).toISOString(),
    },
    /** @type {any[]} */ pages: [],
    olx: 0,
    offline: false,
    loseFinal: false,
  };
  const transport = async (url, init) => {
    if (String(url).startsWith("https://www.olx.pl/")) {
      state.olx++;
      if (state.offline) throw new OlxError("offline");
      if (String(url).endsWith("/me")) return Response.json({ data: { id: 42 } });
      const q = new URL(String(url)).searchParams;
      const from = Number(q.get("offset"));
      return Response.json({ data: ads.slice(from, from + Number(q.get("limit"))) });
    }
    const { query, variables } = JSON.parse(String(init.body));
    const w = state.work;
    if (/submitDiscoveryPage/.test(query)) {
      state.pages.push(variables);
      state.work = variables.final
        ? {
            ...w,
            pass: w.pass + 1,
            nextSequence: 0,
            cursor: null,
            status: "VERIFYING",
            retryAt: new Date(Date.now() + 3600000).toISOString(),
          }
        : { ...w, nextSequence: w.nextSequence + 1, cursor: variables.nextCursor };
      if (variables.final && state.loseFinal) throw new Error("lost");
      return Response.json({ data: { listing: { submitDiscoveryPage: state.work } } });
    }
    return Response.json({ data: { listing: { discoveryWork: w } } });
  };
  const run = (extra, root) =>
    discoverAccount(config, { ...env, ...extra }, () => "fixture", transport, root);
  const offers = () => new Map(state.pages.flatMap((p) => p.offers).map((o) => [o.externalOfferId, o]));
  return { state, run, offers };
}

/** Every byte the connector left in the private state root, as text. */
function stateText(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) out.push(stateText(path));
    else if (path.includes("discovery"))
      out.push(readFileSync(path).toString("latin1") + readFileSync(path, "utf8"));
  }
  return out.join("\n");
}
const leaks = (text) => text.includes(SECRET) || text.includes("SECRET-SKU");

test("mapped ads carry the SKU; several offers may share one; the rest stay null", async () => {
  const dir = tmp();
  const w = world();
  const map = mapEnv(
    dir,
    tsv([
      ["101", "SHARED"],
      ["102", "SHARED"],
    ]),
  );
  assert.equal((await w.run(map, dir)).status, "WAITING");
  const o = w.offers();
  assert.equal(o.get("101").sku, "SHARED");
  assert.equal(o.get("102").sku, "SHARED");
  // Unlisted: no title / external_id fallback. Quantity is never inferred.
  assert.equal(o.get("103").sku, null);
  for (const offer of o.values()) assert.equal(offer.quantity, null);
  assert.ok(!JSON.stringify(stateText(dir)).includes("SHARED"), "no raw SKU in local state");
});

test("max-length and non-ASCII NFC SKUs are accepted", async () => {
  const dir = tmp();
  const w = world();
  const long = "😀".repeat(128); // 256 UTF-16 units
  await w.run(
    mapEnv(
      dir,
      tsv([
        ["101", long],
        ["102", "Zażółć-é"],
      ]).replaceAll("\n", "\r\n"),
    ),
    dir,
  );
  assert.equal(w.offers().get("101").sku, long);
  assert.equal(w.offers().get("102").sku, "Zażółć-é");
});

test("no map, or a blank pair, leaves every SKU null and reads no file", async () => {
  for (const extra of [{}, { OLX_SKU_MAP_FILE: "", OLX_SKU_MAP_SHA256: "" }]) {
    const w = world();
    await w.run(extra, tmp());
    assert.equal(w.offers().size, 3);
    for (const offer of w.offers().values()) assert.equal(offer.sku, null);
  }
});

test("a stale host cannot resume a different host's completed pass without the map", async () => {
  const stale = tmp(),
    active = tmp();
  const w = world();
  w.state.offline = true;
  await assert.rejects(w.run({}, stale), /offline/);
  w.state.offline = false;
  const map = mapEnv(active, tsv([["101", SECRET]]));
  assert.equal((await w.run(map, active)).status, "WAITING");
  assert.equal(w.state.work.pass, 2);
  w.state.work.retryAt = null;
  const before = w.state.olx;
  await assert.rejects(w.run({}, stale), OlxError);
  assert.equal(w.state.olx, before);
});

test("lost final acknowledgement resumes with the same map and journal", async () => {
  const dir = tmp(),
    w = world();
  const map = mapEnv(dir, tsv([["101", SECRET]]));
  w.state.loseFinal = true;
  await assert.rejects(w.run(map, dir));
  assert.equal(w.state.work.pass, 2);
  w.state.work.retryAt = null;
  w.state.loseFinal = false;
  assert.equal((await w.run(map, dir)).status, "WAITING");
  assert.equal(w.state.work.pass, 3);
  assert.equal(w.state.pages.at(-2).offers[0].sku, SECRET);
});

test("account discovery without persistent state stops before the first read", async () => {
  const w = world();
  await assert.rejects(w.run({}, undefined), /persistent OLX discovery journal/);
  assert.equal(w.state.olx, 0);
  assert.deepEqual(w.state.pages, []);
});

const bad = (rows) => tsv(rows);
const INVALID = {
  "header only": tsv([]),
  "extra empty row": tsv([["101", SECRET]]) + "\n",
  "embedded format control": tsv([["101", SECRET + "\u200d"]]),
  "zero id": bad([["0", SECRET]]),
  "leading zero id": bad([["0101", SECRET]]),
  "signed id": bad([["-101", SECRET]]),
  "decimal id": bad([["101.0", SECRET]]),
  "non-numeric id": bad([["x1", SECRET]]),
  "unsafe id": bad([["9007199254740993", SECRET]]),
  "empty SKU": bad([["101", ""]]),
  "padded SKU": bad([["101", " " + SECRET]]),
  "trailing space SKU": bad([["101", SECRET + " "]]),
  "control SKU": bad([["101", SECRET + "\u0001"]]),
  "DEL SKU": bad([["101", SECRET + "\u007f"]]),
  "C1 SKU": bad([["101", SECRET + "\u0085"]]),
  "NFD SKU": bad([["101", SECRET.normalize("NFD")]]),
  "257 units": bad([["101", SECRET + "x".repeat(257 - SECRET.length)]]),
  "258 units (pairs)": bad([["101", "😀".repeat(129)]]),
  "duplicate id, equal row": bad([
    ["101", SECRET],
    ["101", SECRET],
  ]),
  "duplicate id, other SKU": bad([
    ["101", SECRET],
    ["101", SECRET + "2"],
  ]),
  "extra column": bad([["101", SECRET, "x"]]),
  "missing column": bad([["101"]]),
  "no header": `101\t${SECRET}\n`,
  "bad version": tsv([["101", SECRET]], ["v2", ...header.slice(1)]),
  "other workspace": tsv([["101", SECRET]], [header[0], "c".repeat(24), ...header.slice(2)]),
  "other integration": tsv([["101", SECRET]], [...header.slice(0, 2), "c".repeat(24), ...header.slice(3)]),
  "other account": tsv([["101", SECRET]], [...header.slice(0, 3), "c".repeat(24), header[4]]),
  "other seller": tsv([["101", SECRET]], [...header.slice(0, 4), "43"]),
  "invalid UTF-8": Buffer.concat([
    Buffer.from(tsv([])),
    Buffer.from("101\t"),
    Buffer.from([0xff, 0xfe]),
    Buffer.from("\n"),
  ]),
};

test("invalid maps fail with a generic OlxError, no OLX read, no SKU leak", async () => {
  for (const [name, content] of Object.entries(INVALID)) {
    const dir = tmp();
    const w = world();
    const error = await w.run(mapEnv(dir, content), dir).then(
      () => assert.fail(name + " was accepted"),
      (e) => e,
    );
    assert.ok(error instanceof OlxError, name);
    assert.ok(!leaks(String(error.message) + String(error.stack)), name + ": SKU in error");
    assert.equal(w.state.olx, 0, name + ": OLX read");
    assert.equal(w.state.pages.length, 0, name);
    assert.ok(!leaks(stateText(dir)), name + ": SKU in state");
  }
});

test("bad pins and partial options fail before any OLX read", async () => {
  const good = tsv([["101", SECRET]]);
  const ok = mapEnv(tmp(), good);
  const other = sha("another file");
  const cases = {
    "wrong digest": { ...ok, OLX_SKU_MAP_SHA256: other },
    "uppercase digest": { ...ok, OLX_SKU_MAP_SHA256: ok.OLX_SKU_MAP_SHA256.toUpperCase() },
    "short digest": { ...ok, OLX_SKU_MAP_SHA256: ok.OLX_SKU_MAP_SHA256.slice(1) },
    "prefixed digest": { ...ok, OLX_SKU_MAP_SHA256: "sha256:" + ok.OLX_SKU_MAP_SHA256 },
    "file only": { OLX_SKU_MAP_FILE: ok.OLX_SKU_MAP_FILE },
    "digest only": { OLX_SKU_MAP_SHA256: ok.OLX_SKU_MAP_SHA256 },
    "file, blank digest": { OLX_SKU_MAP_FILE: ok.OLX_SKU_MAP_FILE, OLX_SKU_MAP_SHA256: "" },
    "blank file, digest": { OLX_SKU_MAP_FILE: "", OLX_SKU_MAP_SHA256: ok.OLX_SKU_MAP_SHA256 },
    "missing file": { ...ok, OLX_SKU_MAP_FILE: join(tmp(), "absent.tsv") },
  };
  for (const [name, extra] of Object.entries(cases)) {
    const dir = tmp();
    const w = world();
    const error = await w.run(extra, dir).then(
      () => assert.fail(name + " was accepted"),
      (e) => e,
    );
    assert.ok(error instanceof OlxError, name);
    assert.ok(!leaks(String(error.message)), name);
    assert.equal(w.state.olx, 0, name);
  }
});

test("a map that changes or vanishes between passes of one scan is blocked; a new scan may change it", async () => {
  const dir = tmp();
  const w = world();
  const a = mapEnv(
    dir,
    tsv([
      ["101", "A-1"],
      ["102", "A-2"],
    ]),
  );
  assert.equal((await w.run(a, dir)).status, "WAITING"); // pass 1 done, restart point
  assert.equal(w.state.work.pass, 2);
  const settled = () => {
    w.state.work = { ...w.state.work, retryAt: null };
    return w.state.olx;
  };

  const changed = mapEnv(
    tmp(),
    tsv([
      ["101", "B-1"],
      ["102", "A-2"],
    ]),
  );
  const removed = {};
  const narrowed = mapEnv(tmp(), tsv([["101", "A-1"]]));
  const pages = w.state.pages.length;
  for (const [name, extra] of Object.entries({ changed, removed, narrowed })) {
    const before = settled();
    const error = await w.run(extra, dir).then(
      () => assert.fail(name + " continued the scan"),
      (e) => e,
    );
    assert.ok(error instanceof OlxError, name);
    assert.ok(!leaks(String(error.message)), name);
    assert.equal(w.state.olx, before, name + ": OLX read before the block");
    assert.equal(w.state.pages.length, pages, name);
  }

  // A fresh state directory cannot silently switch off a mapped scan at rollover.
  const before = settled();
  await assert.rejects(w.run({}, tmp()), OlxError);
  assert.equal(w.state.olx, before);

  // Same exact map resumes the same scan.
  settled();
  const again = mapEnv(
    tmp(),
    tsv([
      ["101", "A-1"],
      ["102", "A-2"],
    ]),
  );
  await w.run(again, dir);
  assert.ok(w.state.olx > 0);
  assert.ok(w.state.pages.length > pages);
  assert.equal(w.state.pages.at(-2).offers.find((o) => o.externalOfferId === "101").sku, "A-1");

  // A new scan of the same account starts afresh.
  w.state.work = {
    ...w.state.work,
    scanId: "3".repeat(24),
    pass: 1,
    nextSequence: 0,
    cursor: null,
    status: "SCANNING",
    retryAt: null,
  };
  await w.run(changed, dir);
  assert.equal(w.offers().get("101").sku, "B-1"); // latest submission wins
  assert.ok(!/A-1|B-1/.test(stateText(dir)), "no raw SKU in the journal");
});
