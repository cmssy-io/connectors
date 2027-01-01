// @ts-check
import { join } from "node:path";
import { openJournal } from "../../channel-connector/src/journal.mjs";
import { createCommerceApi } from "@cmssy/core/commerce";
import { discoveryPort } from "../../channel-connector/src/discovery-wire.mjs";
import { digest } from "../../channel-connector/src/config.mjs";
import { OlxError, OlxRateLimit, identifier, createOlxReader } from "./olx.mjs";
import { readSkuMap } from "./discovery-sku.mjs";
import { discoveryOffer } from "./discovery-offer.mjs";

const MAX_ROWS = 250_000;
const PAGE_SIZE = 50;
const ID = /^[0-9a-f]{24}$/;
const INACTIVE = new Set([
  "new",
  "limited",
  "removed_by_user",
  "outdated",
  "unconfirmed",
  "unpaid",
  "moderated",
  "blocked",
  "disabled",
  "removed_by_moderator",
]);

function requireValid(value) {
  if (!value) throw new OlxError("Invalid discovery state");
}
function instant(value) {
  requireValid(typeof value === "string" && Number.isFinite(Date.parse(value)));
  return Date.parse(value);
}

function check(work, accountId, now) {
  if (work === null) return { status: "IDLE" };
  requireValid(
    work?.accountId === accountId &&
      typeof work.scanId === "string" &&
      ID.test(work.scanId),
  );
  if (["COMPLETE", "BLOCKED"].includes(work.status))
    return { status: work.status };
  requireValid(["SCANNING", "VERIFYING"].includes(work.status));
  requireValid(
    Number.isSafeInteger(work.pass) && work.pass >= 1 && work.pass <= 6,
  );
  requireValid(
    Number.isSafeInteger(work.nextSequence) && work.nextSequence >= 0,
  );
  requireValid(
    Number.isSafeInteger(work.sessionRemaining) &&
      work.sessionRemaining >= 0 &&
      work.sessionRemaining <= 20000,
  );
  requireValid(instant(work.consentExpiresAt) > now);
  if (work.retryAt !== null && instant(work.retryAt) > now)
    return { status: "WAITING", retryAt: work.retryAt };
  requireValid(work.sessionRemaining > 0);
  return null;
}

function waitUntil(value, now) {
  const ms = /^\d+$/.test(value)
    ? Number(value) * 1000
    : Date.parse(value) - now;
  const wait = Number.isFinite(ms) ? Math.max(ms, 1000) : 60000;
  return now + wait;
}

// Only Cmssy commits offers. Never turn an arbitrary
// provider URL or opaque input into a request.
function checkpoint(work, source, expectedActive, offset, sequence, pin) {
  const tag = digest([
    source,
    work.accountId,
    work.scanId,
    work.pass,
    sequence,
    expectedActive,
    offset,
    ...(pin ? [pin] : []),
  ]);
  return "olx1." + offset + "." + tag;
}
function resume(work, source, expectedActive, pin) {
  if (!work.nextSequence) {
    requireValid(work.cursor === null);
    return 0;
  }
  requireValid(typeof work.cursor === "string");
  const offset = Number(work.cursor.split(".")[1]);
  requireValid(
    Number.isSafeInteger(offset) && offset > 0 && offset <= MAX_ROWS,
  );
  requireValid(
    work.cursor ===
      checkpoint(work, source, expectedActive, offset, work.nextSequence, pin),
  );
  return offset;
}

// The server resets its cursor between passes. A stale local selection
// alone is not evidence that this host finished the preceding pass.
function checkSelection(work, journal, pin, expectedActive) {
  const prior = journal?.get("skuMap");
  const scan = work.scanId;
  if (prior?.scan === scan) {
    if (prior.pin !== pin || prior.expectedActive !== expectedActive)
      throw new OlxError(
        "Restore the OLX SKU map and count or start a new scan",
      );
    if (
      work.pass > 1 &&
      work.nextSequence === 0 &&
      prior.finalPass !== work.pass - 1
    ) {
      if (expectedActive === 0 && prior.pendingEmpty === work.pass - 1) return prior.pendingEmpty;
      throw new OlxError(
        "Restore the OLX discovery journal or start a new scan",
      );
    }
  } else {
    if (
      (work.pass > 1 && work.nextSequence === 0) ||
      (pin && (!journal || work.pass !== 1 || work.nextSequence !== 0))
    )
      throw new OlxError("Start a new OLX scan with a persistent journal");
    journal?.put("skuMap", { scan, pin, expectedActive });
  }
}

/**
 * Read one bounded group of discovery submissions. A verified active
 * count is independent of pagination. Only the server can prove two
 * complete passes. Never re-send after ambiguity: ask for work again.
 */
export async function discover({
  port,
  reader,
  accountId,
  expectedActive,
  now = Date.now,
  maxPages = 20,
  journal = undefined,
  loadSkuMap = undefined,
}) {
  requireValid(typeof accountId === "string" && ID.test(accountId));
  requireValid(
    Number.isSafeInteger(maxPages) && maxPages > 0 && maxPages <= 200,
  );
  requireValid(
    Number.isSafeInteger(expectedActive) &&
      expectedActive >= 0 &&
      expectedActive <= MAX_ROWS,
  );
  const identity = reader.identity();
  requireValid(
    identity.marketplace === "olx" && identity.namespace === "adverts",
  );
  const source = { marketplace: "olx", account: identifier(identity.account) };
  let scan = null;
  let offset = 0;
  let anchor = null;
  let acknowledged = null;
  let skuMap;
  for (let reads = 0; reads < maxPages; reads++) {
    const work = await port.work(source);
    if (scan !== null && work !== null) requireValid(scan === work?.scanId);
    const stop = check(work, accountId, now());
    if (stop && stop.status !== "WAITING") return stop;
    const cooldown = journal?.get("retryAt");
    if (
      cooldown &&
      instant(cooldown) > now() &&
      (!stop || instant(cooldown) > instant(stop.retryAt))
    )
      return { status: "WAITING", retryAt: cooldown };
    if (stop) return stop;
    if (acknowledged) {
      requireValid(
        work.pass > acknowledged.pass ||
          (work.pass === acknowledged.pass &&
            (work.nextSequence > acknowledged.nextSequence ||
              (work.nextSequence === acknowledged.nextSequence &&
                work.cursor === acknowledged.cursor))),
      );
    }
    if (scan === null) skuMap = loadSkuMap?.();
    scan = work.scanId;
    const pin = skuMap?.pin ?? null;
    const start = resume(work, source, expectedActive, pin);
    const pending = checkSelection(work, journal, pin, expectedActive);
    if (pending) {
      // The server already moved forward. An identical earlier empty page
      // can only replay its receipt. A conflict must stop before any OLX read.
      const proof = await port.submit({
        scanId: scan,
        pass: pending,
        sequence: 0,
        cursor: null,
        nextCursor: null,
        final: true,
        declaredTotal: expectedActive,
        offers: [],
      });
      requireValid(proof?.scanId === scan);
      const paused = check(proof, accountId, now());
      if (paused) return paused;
      requireValid(proof.pass === work.pass && proof.nextSequence === 0 && proof.cursor === null);
      journal.put("skuMap", { scan, pin, expectedActive, finalPass: pending });
    }
    const position = digest([
      source,
      accountId,
      scan,
      expectedActive,
      work.pass,
      work.nextSequence,
      work.cursor,
    ]);
    if (anchor !== position) {
      offset = start;
      anchor = position;
      const hint = journal?.get("inactive");
      if (
        hint?.anchor === position &&
        Number.isSafeInteger(hint.offset) &&
        hint.offset > start &&
        hint.offset <= MAX_ROWS &&
        hint.check === digest([position, hint.offset])
      )
        offset = hint.offset;
    }
    // The intake budget counts active offers, not provider rows.
    const limit = Math.min(PAGE_SIZE, MAX_ROWS + 1 - offset);
    const stillConsented = () =>
      requireValid(instant(work.consentExpiresAt) > now());
    let data;
    try {
      // request verifies users/me with the same token before every read.
      const result = await reader.request(
        "GET",
        "adverts?offset=" + offset + "&limit=" + limit,
        undefined,
        stillConsented,
      );
      data = result?.data;
    } catch (error) {
      if (!(error instanceof OlxRateLimit)) throw error;
      const time = now();
      const until = waitUntil(error.retryAfter, time);
      // The server can defer for one day. Preserve longer waits and
      // ambiguous deferrals in the installation journal before sending.
      const cooldown = new Date(until).toISOString();
      journal?.put("retryAt", cooldown);
      const retryAt = new Date(Math.min(until, time + 86400000)).toISOString();
      const saved = await port.defer(scan, retryAt);
      requireValid(saved?.accountId === accountId && saved.scanId === scan);
      if (saved.status === "BLOCKED") return { status: "BLOCKED" };
      requireValid(instant(saved.retryAt) >= instant(retryAt));
      return {
        status: "WAITING",
        retryAt: instant(saved.retryAt) >= until ? saved.retryAt : cooldown,
      };
    }
    stillConsented();
    requireValid(Array.isArray(data) && data.length <= limit);
    if (offset + data.length > MAX_ROWS)
      throw new OlxError("OLX discovery catalog limit reached");
    const final = data.length === 0;
    const ids = new Set();
    const offers = [];
    const at = new Date(now()).toISOString();
    for (const row of data) {
      offset++;
      const id = identifier(row?.id);
      if (ids.has(id)) throw new OlxError("Duplicate OLX advert on page");
      ids.add(id);
      if (INACTIVE.has(row.status)) continue;
      if (row.status !== "active") throw new OlxError("Unknown OLX status");
      // Empty receipts do not identify a SKU mapping. Never emit offers
      // under a zero count, even if another host completed the empty pass.
      if (expectedActive === 0)
        throw new OlxError("Verify the OLX active count and start a new scan");
      const offer = discoveryOffer(row, at);
      // Cmssy includes SKU independently in the agreement of both passes.
      if (skuMap) offer.sku = skuMap.lookup(id);
      offers.push(offer);
      // Leave the untouched suffix at the next committed offset.
      if (offers.length === work.sessionRemaining) break;
    }
    // A non-final empty submission is invalid. Remember only contiguous
    // inactive offsets. Losing this hint replays inactive reads, never offers.
    if (!final && !offers.length) {
      journal?.put("inactive", {
        anchor,
        offset,
        check: digest([anchor, offset]),
      });
      if (!journal && !acknowledged && reads + 1 === maxPages)
        throw new OlxError(
          "Provide a discovery journal to resume inactive pages",
        );
      continue;
    }
    const nextCursor = final
      ? null
      : checkpoint(
          work,
          source,
          expectedActive,
          offset,
          work.nextSequence + 1,
          pin,
        );
    // A non-null server cursor already proves the selected map. With no
    // accepted page, wait for the final acknowledgement before rollover.
    const savePass = () =>
      journal?.put("skuMap", {
        scan,
        pin,
        expectedActive,
        finalPass: work.pass,
      });
    if (final && work.cursor !== null) savePass();
    if (final && work.cursor === null && expectedActive === 0) {
      // If the request fails before commit, the same pass still needs
      // the preceding confirmation. Only an acknowledged pass replaces it.
      journal?.put("skuMap", {
        scan,
        pin,
        expectedActive,
        finalPass: journal.get("skuMap")?.finalPass ?? null,
        pendingEmpty: work.pass,
      });
    }
    const saved = await port.submit({
      scanId: scan,
      pass: work.pass,
      sequence: work.nextSequence,
      cursor: work.cursor,
      nextCursor,
      final,
      declaredTotal: expectedActive,
      offers,
    });
    acknowledged = saved;
    requireValid(saved?.scanId === scan);
    const result = check(saved, accountId, now());
    if (final && work.cursor === null && saved.pass === work.pass + 1)
      savePass();
    if (result) return result;
    requireValid(
      final
        ? saved.pass > work.pass
        : saved.pass === work.pass &&
            saved.nextSequence === work.nextSequence + 1 &&
            saved.cursor === nextCursor,
    );
  }
  return { status: "CONTINUE" };
}

// Do not refresh OAuth until the scoped Cmssy query confirms work.
export async function discoverAccount(
  config,
  env,
  accessToken,
  transport = fetch,
  stateRoot = undefined,
) {
  if (!stateRoot)
    throw new OlxError("Provide a persistent OLX discovery journal");
  const count = env.OLX_EXPECTED_ACTIVE;
  if (
    typeof count !== "string" ||
    !/^(?:0|[1-9]\d{0,5})$/.test(count) ||
    Number(count) > MAX_ROWS
  )
    throw new OlxError(
      "Set OLX_EXPECTED_ACTIVE to the independently verified active count",
    );
  const cmssy = createCommerceApi({
    apiUrl: config.apiUrl,
    token: config.token,
    retry: false,
    fetch: (url, init) => transport(url, { ...init, redirect: "error" }),
  });
  const account = identifier(env.OLX_SELLER_ID);
  const scope = digest([
    "discovery",
    config.scope,
    config.integrationId,
    account,
  ]);
  const journal = openJournal({
    dir: join(stateRoot, "discovery", scope),
    scope,
  });
  try {
    return await discover({
      journal,
      port: discoveryPort(cmssy),
      loadSkuMap: () => readSkuMap(config, account, env),
      accountId: config.accountId,
      expectedActive: Number(count),
      reader: {
        identity: () => ({ marketplace: "olx", namespace: "adverts", account }),
        async request(method, path, body, beforeSend) {
          const grant = await accessToken(beforeSend);
          const guard =
            typeof grant === "string" ? beforeSend : grant.assertActive;
          const reader = createOlxReader({
            token: typeof grant === "string" ? grant : grant.token,
            sellerId: account,
            transport,
          });
          beforeSend();
          const response = await reader.request(method, path, body, guard);
          await guard();
          return response;
        },
      },
    });
  } finally {
    journal.close();
  }
}
