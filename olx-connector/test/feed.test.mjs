// @ts-check
import test from "node:test";
import assert from "node:assert/strict";
import { consumeFeed } from "../src/feed.mjs";

const SINCE = "2026-01-01T00:00:00+01:00";
const FIRST = "status/orders?since=2026-01-01T00%3A00%3A00%2B01%3A00";
const UUID = "3f2b8c1e-9a4d-4e6f-8b7a-0c1d2e3f4a5b";

function memoryJournal(entries = {}) {
  const store = new Map(Object.entries(entries));
  return {
    store,
    snapshot: () => Object.fromEntries(store),
    get: (key) => store.get(key),
    put: (key, value) => void store.set(key, structuredClone(value)),
  };
}

function api(pagesByPath) {
  const calls = [];
  return {
    calls,
    get: async (path) => {
      calls.push(path);
      if (!Object.hasOwn(pagesByPath, path))
        throw new Error("unexpected path " + path);
      if (pagesByPath[path] instanceof Error) throw pagesByPath[path];
      return pagesByPath[path];
    },
  };
}

function recorder() {
  const handled = [];
  return { handled, handle: async (id) => void handled.push(id) };
}

test("walks order pages sequentially and saves the cursor only after each page", async () => {
  const { calls, get } = api({
    [FIRST]: { data: ["1001", UUID], hasMore: true, nextCursor: "c 1&x" },
    [FIRST + "&cursor=c+1%26x"]: {
      data: ["1002"],
      hasMore: false,
      nextCursor: "c2",
    },
  });
  const journal = memoryJournal();
  const events = [];
  let active = 0;
  let overlap = 0;
  const result = await consumeFeed({
    kind: "orders",
    since: SINCE,
    get,
    journal: {
      get: journal.get,
      put: (key, value) => {
        events.push("put:" + value.cursor);
        journal.put(key, value);
      },
    },
    handle: async (id) => {
      overlap = Math.max(overlap, ++active);
      await new Promise((resolve) => setImmediate(resolve));
      active--;
      events.push("handle:" + id);
    },
  });

  assert.deepEqual(result, { pages: 2, processed: 3, hasMore: false });
  assert.deepEqual(
    calls,
    [FIRST, FIRST + "&cursor=c+1%26x"],
    "First page must omit cursor and later pages must carry the encoded nextCursor without a leading slash.",
  );
  assert.equal(
    overlap,
    1,
    "Handlers overlapped - ids must be awaited one at a time so status order is preserved.",
  );
  assert.deepEqual(
    events,
    ["handle:1001", "handle:" + UUID, "put:c 1&x", "handle:1002", "put:c2"],
    "Cursor was saved before every id of its page was handled, so a crash would skip ids.",
  );
  assert.deepEqual(journal.snapshot(), {
    "feed:orders": { since: SINCE, cursor: "c2" },
  });
});

test("keeps adverts on their own path and journal key", async () => {
  const path = "status/adverts?since=2026-01-01T00%3A00%3A00Z";
  const { calls, get } = api({
    [path]: { data: ["77"], hasMore: false, nextCursor: "a1" },
  });
  const journal = memoryJournal({
    "feed:orders": { since: SINCE, cursor: "o9" },
  });
  const { handled, handle } = recorder();

  assert.deepEqual(
    await consumeFeed({
      kind: "adverts",
      since: "2026-01-01T00:00:00Z",
      get,
      journal,
      handle,
    }),
    { pages: 1, processed: 1, hasMore: false },
  );
  assert.deepEqual(
    calls,
    [path],
    "Adverts must not resume from the orders cursor - streams share no state.",
  );
  assert.deepEqual(handled, ["77"]);
  assert.deepEqual(journal.snapshot(), {
    "feed:orders": { since: SINCE, cursor: "o9" },
    "feed:adverts": { since: "2026-01-01T00:00:00Z", cursor: "a1" },
  });
});

test("resumes the saved cursor after catching up, saving empty and unchanged pages", async () => {
  const { calls, get } = api({
    [FIRST + "&cursor=c2"]: { data: [], hasMore: false, nextCursor: "c3" },
    [FIRST + "&cursor=c3"]: { data: [], hasMore: false, nextCursor: "c3" },
  });
  const journal = memoryJournal({
    "feed:orders": { since: SINCE, cursor: "c2" },
  });
  const { handled, handle } = recorder();
  const run = () => consumeFeed({ kind: "orders", get, journal, handle });

  assert.deepEqual(await run(), { pages: 1, processed: 0, hasMore: false });
  assert.deepEqual(
    journal.snapshot(),
    { "feed:orders": { since: SINCE, cursor: "c3" } },
    "An empty page still advances the cursor - skipping the save would re-read it forever.",
  );
  assert.deepEqual(
    await run(),
    { pages: 1, processed: 0, hasMore: false },
    "An unchanged cursor with hasMore=false means no changes, not a loop.",
  );
  assert.deepEqual(calls, [FIRST + "&cursor=c2", FIRST + "&cursor=c3"]);
  assert.deepEqual(handled, []);
  assert.deepEqual(journal.snapshot(), {
    "feed:orders": { since: SINCE, cursor: "c3" },
  });
});

test("replays the whole page after a handler failure", async () => {
  const { calls, get } = api({
    [FIRST]: { data: ["1"], hasMore: true, nextCursor: "c1" },
    [FIRST + "&cursor=c1"]: {
      data: ["2", "3"],
      hasMore: false,
      nextCursor: "c2",
    },
  });
  const journal = memoryJournal();
  const handled = [];
  const failure = new Error("handler down");
  let failing = true;
  const run = () =>
    consumeFeed({
      kind: "orders",
      since: SINCE,
      get,
      journal,
      handle: async (id) => {
        handled.push(id);
        if (failing && id === "3") throw failure;
      },
    });

  await assert.rejects(run(), (error) => error === failure);
  assert.deepEqual(
    journal.snapshot(),
    { "feed:orders": { since: SINCE, cursor: "c1" } },
    "A partially handled page must not move the cursor, or id 3 is lost.",
  );

  failing = false;
  assert.deepEqual(await run(), { pages: 1, processed: 2, hasMore: false });
  assert.deepEqual(handled, ["1", "2", "3", "2", "3"]);
  assert.deepEqual(calls, [FIRST, FIRST + "&cursor=c1", FIRST + "&cursor=c1"]);
  assert.deepEqual(journal.snapshot(), {
    "feed:orders": { since: SINCE, cursor: "c2" },
  });
});

test("fails without resetting when the saved cursor is rejected", async () => {
  const rejection = new Error("OLX HTTP 400 read failed");
  const { calls, get } = api({
    [FIRST]: { data: ["1"], hasMore: false, nextCursor: "c1" },
    [FIRST + "&cursor=stale"]: rejection,
  });
  const journal = memoryJournal({
    "feed:orders": { since: SINCE, cursor: "stale" },
  });
  const { handled, handle } = recorder();

  await assert.rejects(
    consumeFeed({ kind: "orders", since: SINCE, get, journal, handle }),
    (error) => error === rejection,
  );
  assert.deepEqual(
    calls,
    [FIRST + "&cursor=stale"],
    "A rejected cursor must not fall back to the first page - that replays the whole stream.",
  );
  assert.deepEqual(handled, []);
  assert.deepEqual(journal.snapshot(), {
    "feed:orders": { since: SINCE, cursor: "stale" },
  });
});

test("rejects malformed pages before handling or saving anything", async () => {
  const valid = { data: ["1"], hasMore: false, nextCursor: "c1" };
  const malformed = [
    null,
    [],
    {},
    { ...valid, data: "1" },
    { ...valid, data: { 0: "1", length: 1 } },
    { ...valid, hasMore: "false" },
    { ...valid, hasMore: undefined },
    { ...valid, nextCursor: undefined },
    { ...valid, nextCursor: "" },
    { ...valid, nextCursor: 5 },
    { ...valid, nextCursor: "c".repeat(1025) },
    { ...valid, data: Array.from({ length: 1001 }, (_, i) => String(i + 1)) },
    ...[
      12,
      null,
      {},
      "",
      "0",
      "012",
      "abc",
      "1 OR 1",
      "../1",
      "12\n",
      "1".repeat(20),
      UUID.slice(1),
      UUID + "0",
      UUID.replace("-", "_"),
    ].map((id) => ({ ...valid, data: ["1", id] })),
  ];
  assert.equal(malformed.length, 26);

  for (const page of malformed) {
    const { get } = api({ [FIRST]: page });
    const journal = memoryJournal();
    const { handled, handle } = recorder();
    const label = JSON.stringify(page)?.slice(0, 80);
    await assert.rejects(
      consumeFeed({ kind: "orders", since: SINCE, get, journal, handle }),
      { name: "FeedError", code: "INVALID_PAGE" },
      "Malformed page was accepted: " + label,
    );
    assert.deepEqual(
      handled,
      [],
      "An id was handled before the whole page was validated: " + label,
    );
    assert.deepEqual(journal.snapshot(), {}, "Cursor saved for: " + label);
  }
});

test("accepts boundary pages and handles a repeated id once per page", async () => {
  const ids = Array.from({ length: 1000 }, (_, i) => String(i + 1));
  const { get } = api({
    [FIRST]: { data: ids, hasMore: true, nextCursor: "c".repeat(1024) },
    [FIRST + "&cursor=" + "c".repeat(1024)]: {
      data: ["5", UUID.toUpperCase(), "5", "9".repeat(19)],
      hasMore: false,
      nextCursor: "end",
    },
  });
  const { handled, handle } = recorder();

  assert.deepEqual(
    await consumeFeed({
      kind: "orders",
      since: SINCE,
      get,
      journal: memoryJournal(),
      handle,
    }),
    { pages: 2, processed: 1003, hasMore: false },
  );
  assert.deepEqual(handled, [...ids, "5", UUID.toUpperCase(), "9".repeat(19)]);
});

test("stops on cursors that do not advance", async () => {
  const loops = [
    {
      name: "same cursor with hasMore",
      stored: "c1",
      pages: {
        [FIRST + "&cursor=c1"]: {
          data: ["7"],
          hasMore: true,
          nextCursor: "c1",
        },
      },
      calls: 1,
      cursor: "c1",
    },
    {
      name: "cycle back to an earlier cursor",
      pages: {
        [FIRST]: { data: [], hasMore: true, nextCursor: "c1" },
        [FIRST + "&cursor=c1"]: { data: [], hasMore: true, nextCursor: "c2" },
        [FIRST + "&cursor=c2"]: {
          data: ["7"],
          hasMore: true,
          nextCursor: "c1",
        },
      },
      calls: 3,
      cursor: "c2",
    },
    {
      name: "final page regressing to an earlier cursor",
      pages: {
        [FIRST]: { data: [], hasMore: true, nextCursor: "c1" },
        [FIRST + "&cursor=c1"]: { data: [], hasMore: true, nextCursor: "c2" },
        [FIRST + "&cursor=c2"]: {
          data: ["7"],
          hasMore: false,
          nextCursor: "c1",
        },
      },
      calls: 3,
      cursor: "c2",
    },
  ];

  for (const loop of loops) {
    const { calls, get } = api(loop.pages);
    const journal = memoryJournal(
      loop.stored
        ? { "feed:orders": { since: SINCE, cursor: loop.stored } }
        : {},
    );
    const { handled, handle } = recorder();
    await assert.rejects(
      consumeFeed({ kind: "orders", since: SINCE, get, journal, handle }),
      { name: "FeedError", code: "CURSOR_LOOP" },
      loop.name,
    );
    assert.equal(calls.length, loop.calls, loop.name);
    assert.deepEqual(handled, [], loop.name);
    assert.deepEqual(
      journal.snapshot(),
      { "feed:orders": { since: SINCE, cursor: loop.cursor } },
      "A looping page must not overwrite the last good cursor: " + loop.name,
    );
  }
});

test("caps a run at maxPages and reports more work", async () => {
  const endless = () => {
    const calls = [];
    return {
      calls,
      get: async (path) => {
        calls.push(path);
        const cursor = new URLSearchParams(path.split("?")[1]).get("cursor");
        const next = String(Number(cursor ?? 0) + 1);
        return { data: [next], hasMore: true, nextCursor: next };
      },
    };
  };
  const capped = endless();
  const journal = memoryJournal();
  const { handled, handle } = recorder();

  assert.deepEqual(
    await consumeFeed({
      kind: "orders",
      since: SINCE,
      get: capped.get,
      journal,
      handle,
      maxPages: 3,
    }),
    { pages: 3, processed: 3, hasMore: true },
  );
  assert.deepEqual(capped.calls, [
    FIRST,
    FIRST + "&cursor=1",
    FIRST + "&cursor=2",
  ]);
  assert.deepEqual(handled, ["1", "2", "3"]);
  assert.deepEqual(journal.snapshot(), {
    "feed:orders": { since: SINCE, cursor: "3" },
  });

  const byDefault = endless();
  assert.deepEqual(
    await consumeFeed({
      kind: "orders",
      since: SINCE,
      get: byDefault.get,
      journal: memoryJournal(),
      handle: async () => {},
    }),
    { pages: 50, processed: 50, hasMore: true },
  );
  assert.equal(byDefault.calls.length, 50);
});

test("rejects invalid input before any request", async () => {
  /** @type {Array<Record<string, unknown>>} */
  const invalid = [
    ...[undefined, "order", "ORDERS", "orders ", "__proto__", ["orders"]].map(
      (kind) => ({ kind }),
    ),
    ...[
      undefined,
      1767222000000,
      "",
      "2026-01-01",
      "2026-01-01T00:00:00",
      "2026-01-01 00:00:00+01:00",
      "2026-13-01T00:00:00Z",
      "2026-01-32T00:00:00Z",
      "2026-02-29T00:00:00Z",
      "2026-01-01T24:00:00Z",
      "2026-01-01T00:00:00+0100",
      "2026-01-01T00:00:00Z&cursor=x",
      " 2026-01-01T00:00:00Z",
    ].map((since) => ({ since })),
    ...[0, -1, 1.5, "5", 1001, Infinity, null].map((maxPages) => ({
      maxPages,
    })),
    { get: undefined },
    { handle: undefined },
    { journal: undefined },
    { journal: { get: () => undefined } },
    { journal: { put: () => undefined } },
  ];
  assert.equal(invalid.length, 31);

  for (const override of invalid) {
    const { calls, get } = api({
      [FIRST]: { data: ["1"], hasMore: false, nextCursor: "c1" },
    });
    const journal = memoryJournal();
    const { handled, handle } = recorder();
    const label = JSON.stringify(override) ?? String(Object.keys(override));
    await assert.rejects(
      consumeFeed({
        kind: "orders",
        since: SINCE,
        get,
        journal,
        handle,
        ...override,
      }),
      { name: "FeedError", code: "INVALID_INPUT" },
      "Invalid input was accepted: " + label,
    );
    assert.deepEqual(calls, [], "OLX was called for: " + label);
    assert.deepEqual(handled, []);
    assert.deepEqual(journal.snapshot(), {});
  }
});

test("refuses a corrupt journal entry or a changed since without resetting", async () => {
  const cases = [
    { entry: "c1", code: "INVALID_STATE" },
    { entry: { since: SINCE }, code: "INVALID_STATE" },
    { entry: { cursor: "c1" }, code: "INVALID_STATE" },
    { entry: { since: "2026-01-01", cursor: "c1" }, code: "INVALID_STATE" },
    { entry: { since: SINCE, cursor: "" }, code: "INVALID_STATE" },
    { entry: { since: SINCE, cursor: 5 }, code: "INVALID_STATE" },
    {
      entry: { since: "2025-06-01T00:00:00Z", cursor: "c1" },
      code: "SINCE_CONFLICT",
    },
  ];

  for (const { entry, code } of cases) {
    const { calls, get } = api({
      [FIRST]: { data: ["1"], hasMore: false, nextCursor: "c1" },
    });
    const journal = memoryJournal({ "feed:orders": entry });
    const { handled, handle } = recorder();
    const label = JSON.stringify(entry);
    await assert.rejects(
      consumeFeed({ kind: "orders", since: SINCE, get, journal, handle }),
      { name: "FeedError", code },
      "Journal entry was accepted: " + label,
    );
    assert.deepEqual(
      calls,
      [],
      "Unreadable state must not restart from the first page: " + label,
    );
    assert.deepEqual(handled, []);
    assert.deepEqual(journal.snapshot(), { "feed:orders": entry });
  }
});
