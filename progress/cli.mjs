import {
  closeSync, constants, fstatSync, fsyncSync, linkSync, lstatSync, mkdtempSync, openSync,
  readdirSync, readSync, readFileSync, realpathSync, rmSync, writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { LegacyError, readLegacyAllegroStore, readLegacyJournal } from "./legacy.mjs";
import { openSnapshot, ProgressError, sealSnapshot } from "./src/contract.mjs";
import { openSqliteProgressStore } from "./src/sqlite.mjs";
import { legacySnapshot } from "./legacy-snapshot.mjs";

const usage = `node cli.mjs inspect DB
node cli.mjs export DB NEW_JSON
node cli.mjs import JSON NEW_DB
node cli.mjs legacy-channel CONFIG JOURNAL NEW_DB
node cli.mjs legacy-allegro CONFIG DIRECTORY NEW_DB`;

function requireSafe(condition, code = "UNSAFE_PATH") {
  if (!condition) throw new ProgressError(code, "operation refused");
}

function directory(path) {
  const stat = lstatSync(path);
  requireSafe(stat.isDirectory() && stat.uid === process.getuid() && !(stat.mode & 0o022));
  return realpathSync(path);
}

function read(path) {
  const file = join(directory(dirname(path)), basename(path));
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    requireSafe(stat.isFile() && stat.nlink === 1 && stat.uid === process.getuid() && !(stat.mode & 0o077));
    return new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(fd));
  } finally {
    closeSync(fd);
  }
}

const absent = (path) => !lstatSync(path, { throwIfNoEntry: false });

// Publish only the finished file. Hard-link creation fails atomically if the name is taken.
async function publish(output, write) {
  const dir = directory(dirname(output));
  const path = join(dir, basename(output));
  requireSafe(!/-(journal|wal|shm)$/i.test(path), "SIDECAR");
  let published = false;
  const stage = mkdtempSync(join(dir, ".progress-"));
  try {
    const file = join(stage, "output");
    const result = await write(file);
    for (const suffix of ["-wal", "-shm", "-journal"]) {
      requireSafe(absent(file + suffix) && absent(path + suffix), "SIDECAR");
    }
    linkSync(file, path);
    published = true;
    return result;
  } finally {
    try {
      rmSync(stage, { recursive: true, force: true });
      const fd = openSync(dir, "r");
      try { fsyncSync(fd); } finally { closeSync(fd); }
    } catch (error) {
      if (published) throw new ProgressError("OUTPUT_NEEDS_CHECK", "check the published output");
      throw error;
    }
  }
}

async function snapshotOf(path, input) {
  const store = await openSqliteProgressStore({ path, readOnly: input === undefined });
  try {
    if (input !== undefined) await store.restore(input);
    const snapshot = await store.snapshot();
    if (input !== undefined) {
      const expected = input.partitions.length
        ? openSnapshot(input, snapshot.partitions[0]?.restoreId).map(({ head, receipts, mappings }) => ({ ...head, receipts, mappings }))
        : [];
      requireSafe(sealSnapshot(expected).digest === snapshot.digest, "RESTORE_MISMATCH");
    }
    return snapshot;
  } finally {
    await store.close();
  }
}

function summary({ partitions }) {
  const totals = { partitions: partitions.length, blocked: 0, pending: 0, receipts: 0, mappings: 0 };
  for (const row of partitions) {
    if (row.mode === "BLOCKED") totals.blocked++;
    totals.pending += row.pending;
    totals.receipts += row.receipts.length;
    totals.mappings += row.mappings.length;
  }
  return totals;
}

function readLegacy(command, configPath, source) {
  const config = JSON.parse(read(configPath));
  requireSafe(config && Object.keys(config).length === 3 && ["scope", "origin", "kinds"].every((key) => Object.hasOwn(config, key)), "INVALID");
  if (command === "legacy-channel") {
    const url = URL.canParse(config.origin?.apiUrl) && new URL(config.origin.apiUrl);
    requireSafe(url && !url.username && !url.password && !url.search && !url.hash && ["https:", "http:"].includes(url.protocol), "INVALID");
    const lock = join(dirname(source), "journal.lock");
    requireSafe(absent(lock) && absent(lock + ".guard"), "STORE_BUSY");
    return readLegacyJournal({ ...config, text: read(source) });
  }
  const dir = directory(source);
  const files = readdirSync(dir).map((name) => ({
    name,
    // Only operational keys can be opened. Pass auth and temp names for accounting.
    text: name.startsWith("hosted%2F") && name.endsWith(".json") ? read(join(dir, name)) : "",
  }));
  return readLegacyAllegroStore({ ...config, files });
}

async function run(command, ...args) {
  const arity = { inspect: 1, export: 2, import: 2, "legacy-channel": 3, "legacy-allegro": 3 };
  requireSafe(Object.hasOwn(arity, command) && args.length === arity[command] && args.every(Boolean), "USAGE");
  requireSafe(args.every(path => !path.split("/").includes("..")));
  const [input, target, db] = args.map((path) => resolve(path));
  if (command === "inspect" || command === "export") {
    for (const suffix of ["-wal", "-shm", "-journal"]) requireSafe(absent(input + suffix), "SIDECAR");
    const fd = openSync(input, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const header = Buffer.alloc(20);
      requireSafe(fstatSync(fd).isFile() && readSync(fd, header) === 20, "STORE_UNSAFE");
      requireSafe(header[18] === 1 && header[19] === 1, "SIDECAR");
    } finally { closeSync(fd); }
    const snapshot = await snapshotOf(input);
    if (target) {
      await publish(target, (path) => writeFileSync(path, JSON.stringify(snapshot) + "\n", { flag: "wx", mode: 0o600, flush: true }));
    }
    return summary(snapshot);
  }
  if (command === "import") {
    const snapshot = JSON.parse(read(input));
    return summary(await publish(target, (path) => snapshotOf(path, snapshot)));
  }
  const report = readLegacy(command, input, target);
  const snapshot = legacySnapshot(report);
  const restored = await publish(db, (path) => snapshotOf(path, snapshot));
  const pendingHints = report.receipts.filter(({ status, result }) => status === "PENDING" && (result.remoteId || result.code)).length;
  return { ...summary(restored), legacy: report.counts, released: report.released.length, pendingHints };
}

process.umask(0o077);
try {
  console.log(JSON.stringify(await run(...process.argv.slice(2))));
} catch (error) {
  const code = error instanceof ProgressError || error instanceof LegacyError ? error.code
    : error instanceof SyntaxError ? "INVALID_JSON" : error.code === "EEXIST" ? "OUTPUT_EXISTS" : "IO_ERROR";
  console.error(code === "USAGE" ? usage : code);
  process.exitCode = 1;
}
