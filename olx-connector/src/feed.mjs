// @ts-check
const KINDS = ["orders", "adverts"];
const MAX_PAGES = 1000;
const MAX_PAGE_IDS = 1000;
const MAX_CURSOR_LENGTH = 1024;
const SINCE =
  /^\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,9})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/;
export const feedId =
  /^(?:[1-9]\d{0,18}|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/i;

export class FeedError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "FeedError";
    this.code = code;
  }
}

function isSince(value) {
  if (typeof value !== "string" || !SINCE.test(value)) return false;
  const day = value.slice(0, 10);
  return (
    Number.isFinite(Date.parse(value)) &&
    new Date(day).toISOString().slice(0, 10) === day
  );
}

function isCursor(value) {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= MAX_CURSOR_LENGTH
  );
}

function readState(journal, key) {
  const state = journal.get(key);
  if (state == null) return null;
  if (!isSince(state.since) || !isCursor(state.cursor))
    throw new FeedError("INVALID_STATE", "Invalid OLX feed journal entry");
  return { since: state.since, cursor: state.cursor };
}

function readPage(page, visited, cursor) {
  if (
    !page ||
    !Array.isArray(page.data) ||
    page.data.length > MAX_PAGE_IDS ||
    typeof page.hasMore !== "boolean" ||
    !isCursor(page.nextCursor) ||
    !page.data.every((id) => typeof id === "string" && feedId.test(id))
  )
    throw new FeedError("INVALID_PAGE", "Invalid OLX feed page");
  if (
    visited.has(page.nextCursor) &&
    (page.hasMore || page.nextCursor !== cursor || page.data.length > 0)
  )
    throw new FeedError("CURSOR_LOOP", "OLX feed cursor did not advance");
  return {
    ids: new Set(page.data),
    hasMore: page.hasMore,
    nextCursor: page.nextCursor,
  };
}

export async function consumeFeed({
  kind,
  since = undefined,
  get,
  journal,
  handle,
  maxPages = 50,
}) {
  if (
    !KINDS.includes(kind) ||
    typeof get !== "function" ||
    typeof handle !== "function" ||
    typeof journal?.get !== "function" ||
    typeof journal?.put !== "function" ||
    !Number.isInteger(maxPages) ||
    maxPages < 1 ||
    maxPages > MAX_PAGES
  )
    throw new FeedError("INVALID_INPUT", "Invalid OLX feed input");

  const key = "feed:" + kind;
  const state = readState(journal, key);
  if (!state && !isSince(since))
    throw new FeedError("INVALID_INPUT", "Invalid OLX feed since");
  if (state && since !== undefined && since !== state.since)
    throw new FeedError("SINCE_CONFLICT", "OLX feed since changed");

  const stream = state ? state.since : since;
  const visited = new Set();
  let cursor = state?.cursor;
  let pages = 0;
  let processed = 0;

  while (pages < maxPages) {
    const params = new URLSearchParams({ since: stream });
    if (cursor !== undefined) {
      params.set("cursor", cursor);
      visited.add(cursor);
    }
    const page = readPage(
      await get("status/" + kind + "?" + params),
      visited,
      cursor,
    );
    for (const id of page.ids) {
      await handle(id);
      processed++;
    }
    cursor = page.nextCursor;
    journal.put(key, { since: stream, cursor });
    pages++;
    if (!page.hasMore) return { pages, processed, hasMore: false };
  }
  return { pages, processed, hasMore: true };
}
