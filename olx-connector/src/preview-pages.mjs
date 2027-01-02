// @ts-check
import { identifier } from "./olx.mjs";

export const MAX_ROWS = 250_000;
const PAGE_SIZE = 50;
const text = (value) =>
  typeof value === "string" && value.length > 0 && value.trim() === value;

export function assignedReader(partner, assigned) {
  return async (path) => {
    await assigned();
    const result = await partner.request("GET", path, undefined, assigned);
    await assigned();
    return result;
  };
}

// Only publish a result when the full selection has been checked. The host
// decides when to continue, so unrelated work can run between pages.
export function previewPages({
  selection,
  read,
  serialize,
  requireValid,
  inspect,
  complete,
}) {
  const total = selection.size;
  const results = new Map();
  const seen = new Set();
  let finished = false;

  async function nextPage() {
    requireValid(!finished);
    const limit = Math.min(PAGE_SIZE, MAX_ROWS + 1 - seen.size);
    const { data } =
      (await read("adverts?offset=" + seen.size + "&limit=" + limit)) ?? {};
    requireValid(
      Array.isArray(data) &&
        data.length <= limit &&
        seen.size + data.length <= MAX_ROWS,
    );
    // Keep progress unchanged on a failed page, including a rate-limited final check.
    const page = new Set();
    const batch = new Map();
    for (const row of data) {
      const id = identifier(row?.id);
      requireValid(!seen.has(id) && !page.has(id) && text(row.status));
      page.add(id);
      const item = selection.get(id);
      if (item) batch.set(id, inspect(row, item));
    }
    if (page.size && results.size + batch.size < total) {
      for (const id of page) seen.add(id);
      for (const [id, value] of batch) results.set(id, value);
      return { done: false, checked: results.size, total };
    }
    const result = await complete((id) =>
      batch.has(id) ? batch.get(id) : results.get(id),
    );
    finished = true;
    return { done: true, checked: results.size + batch.size, total, ...result };
  }
  return { nextPage: coalesce(serialize(nextPage)) };
}

// A queued double click must not retry a throttled request automatically.
export function coalesce(advance) {
  let pending;
  return () => {
    pending ??= advance().finally(() => {
      pending = undefined;
    });
    return pending;
  };
}
