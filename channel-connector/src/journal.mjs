import fs from "node:fs";
import { join } from "node:path";

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}

// Serialize stale-PID replacement, including the instant the lock file is empty.
function acquire(lock) {
  const guard = lock + ".guard";
  try {
    fs.mkdirSync(guard, { mode: 0o700 });
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    throw new Error("Journal acquisition in progress. Inspect journal.lock.guard before recovery.");
  }
  try {
    return acquireExclusive(lock);
  } finally {
    fs.rmdirSync(guard);
  }
}

function acquireExclusive(lock) {
  for (let attempt = 0; attempt < 2; attempt++) {
    let fd;
    try {
      fd = fs.openSync(lock, "wx", 0o600);
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      const owner = Number(fs.readFileSync(lock, "utf8"));
      if (Number.isInteger(owner) && owner > 0 && alive(owner))
        throw new Error("Another run holds the journal of this account");
      fs.rmSync(lock, { force: true });
      continue;
    }
    try {
      try {
        fs.writeFileSync(fd, String(process.pid));
        return fs.fstatSync(fd, { bigint: true });
      } finally {
        fs.closeSync(fd);
      }
    } catch (error) {
      // Only remove a file we created, while holding the acquisition guard.
      fs.rmSync(lock, { force: true });
      throw error;
    }
  }
  throw new Error("Cannot acquire the journal lock");
}

function syncDir(dir) {
  const fd = fs.openSync(dir, "r");
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

function load(file, scope, repair) {
  const entries = new Map();
  if (!fs.existsSync(file)) return { entries, empty: true };
  // Split on the newline byte before decoding. The log can outgrow a JS
  // string and a crash can leave a partial UTF-8 character at the tail.
  const input = fs.openSync(file, repair ? "r+" : "r");
  let lines = 0;
  try {
    const size = fs.fstatSync(input).size;
    const buffer = Buffer.alloc(64 * 1024);
    let offset = 0;
    let committed = 0;
    let parts = [];
    while (offset < size) {
      const n = fs.readSync(input, buffer, 0, Math.min(buffer.length, size - offset), offset);
      if (!n) throw new Error("Journal shortened during recovery");
      const chunk = buffer.subarray(0, n);
      let start = 0;
      for (let end = chunk.indexOf(10); end !== -1; end = chunk.indexOf(10, start)) {
        const tail = chunk.subarray(start, end);
        const line = parts.length ? Buffer.concat([...parts, tail]) : tail;
        parts = [];
        let row;
        try {
          row = JSON.parse(line.toString("utf8"));
        } catch {
          throw new Error("The journal is corrupt at line " + (lines + 1));
        }
        if (lines === 0) {
          if (row.scope !== scope)
            throw new Error("The journal belongs to another workspace or account");
        } else entries.set(row.key, row.entry);
        lines++;
        start = end + 1;
        committed = offset + start;
      }
      if (start < n) parts.push(Buffer.from(chunk.subarray(start)));
      offset += n;
    }
    if (repair && committed < size) fs.ftruncateSync(input, committed);
  } finally {
    fs.closeSync(input);
  }
  return { entries, empty: lines === 0 };
}

export function openJournal({ dir, scope, readOnly = false }) {
  const file = join(dir, "journal.jsonl");
  const lock = join(dir, "journal.lock");
  if (readOnly) {
    const { entries } = load(file, scope, false);
    return {
      get: (key) => entries.get(key),
      entries: () => [...entries],
      put() {
        throw new Error("The journal is open read-only");
      },
      close() {},
    };
  }
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  let ownership = acquire(lock);
  let fd;
  function release() {
    if (!ownership) return;
    const handle = fd;
    fd = undefined;
    try {
      if (handle !== undefined) fs.closeSync(handle);
    } finally {
      // A retry after unlink failure must never delete a successor's lock.
      const current = fs.statSync(lock, { bigint: true, throwIfNoEntry: false });
      if (current && current.dev === ownership.dev && current.ino === ownership.ino &&
        current.birthtimeNs === ownership.birthtimeNs) fs.rmSync(lock, { force: true });
      ownership = undefined;
    }
  }
  try {
    const { entries, empty } = load(file, scope, true);
    fd = fs.openSync(file, "a", 0o600);
    let failed;
    function usable() {
      if (failed || fd === undefined)
        throw new Error("Close and reopen the journal before continuing", { cause: failed?.cause });
    }
    const append = (row) => {
      usable();
      const line = JSON.stringify(row) + "\n";
      try {
        fs.writeFileSync(fd, line);
        fs.fsyncSync(fd);
      } catch (error) {
        // A complete line may already be visible, or only a prefix. Never
        // append to the fragment or make decisions from stale memory.
        failed = { cause: error };
        throw error;
      }
    };
    if (empty) append({ scope });
    else fs.fsyncSync(fd);
    syncDir(dir);
    return {
      get(key) {
        usable();
        return entries.get(key);
      },
      entries() {
        usable();
        return [...entries];
      },
      put(key, entry) {
        append({ key, entry });
        entries.set(key, entry);
        return entry;
      },
      close() {
        release();
      },
    };
  } catch (error) {
    release();
    throw error;
  }
}
