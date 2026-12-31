// Offline cutover and rollback rehearsal. Synthetic data only: no network, no launchctl, no credentials.
// The progress store, its leases, the CLI backup and the restore are the real SQLite implementations.
// The machine, receiver, marketplace view and vault references are in-memory or temp-file stand-ins.
import { createHash, randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, linkSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { openSqliteProgressStore } from "../src/sqlite.mjs";

const CLI = fileURLToPath(new URL("../cli.mjs", import.meta.url));
export const EXPECTED_OFFERS = 12;
export const SELLER = "seller-1";
export const REQUIRED_REFS = ["ref-sandbox-1", "ref-refresh-1"];
export const sha = (value) => createHash("sha256").update(value).digest("hex");
export const RESOURCE = (kind) => ({ marketplace: "allegro", environment: "SANDBOX", sellerId: SELLER, kind, resourceId: SELLER });
const STALE = new Set(["LEASE_LOST", "LEASE_EXPIRED"]);
const SCOPE_FIELDS = ["workspaceId", "integrationId", "environment", "accountId"];
// The only codes a log may carry: ours and the store's. Anything else thrown (a callback, a stand-in) is just "ERROR".
const LOGGABLE = new Set([
  "AGENT_NOT_DISABLED", "BACKUP_FAILED", "CREDENTIAL_REF_MISSING", "CURSOR_DIRTY", "DESTINATION_MISMATCH", "DIGEST_MISMATCH", "LEDGER_UNREADABLE",
  "PREBLOCKED", "REFRESH_UNRESOLVED", "SCOPE_MISMATCH", "SELLER_MISMATCH", "SNAPSHOT_DRIFT", "SOURCE_DEACTIVATED", "TRANSFER_CLAIMED",
  "UNRESOLVED_INTENT", "WRITER_ALIVE", "ADMISSION_CLOSED", "NOT_RUNNING", "FLAG_REQUIRED",
  "BLOCKED", "INTENT_CONFLICT", "LEASE_EXPIRED", "LEASE_HELD", "LEASE_LOST", "MODE_CONFLICT", "REVISION_CONFLICT", "RESTORE_CONFLICT",
]);
export const safeCode = (error) => (LOGGABLE.has(error?.code) ? error.code : "ERROR");
const OFFER_ID = /^[a-z0-9-]{1,40}$/;

export class CutoverError extends Error {
  constructor(code, detail) {
    super(code);
    this.code = code;
    this.detail = detail;
  }
}

// Redacted by construction: steps carry a code and counts, ids only as short digests.
export class CutoverLog {
  entries = [];
  add(step, detail = {}) {
    this.entries.push({ step, ...detail });
  }
  tag = (id) => sha(String(id)).slice(0, 8);
}

// Fidelity digest: content that must survive a transfer. Mode, revisions and restore ids legitimately change.
export function contentDigest(snapshot) {
  const rows = snapshot.partitions.map((p) => ({
    scope: p.scope,
    cursor: p.cursor,
    cycle: p.cycle,
    mappings: [...p.mappings].sort((a, b) => a.localId.localeCompare(b.localId)),
    receipts: [...p.receipts]
      .map(({ operationId, fingerprint, kind, status, result }) => ({ operationId, fingerprint, kind, status, result }))
      .sort((a, b) => a.operationId.localeCompare(b.operationId)),
  }));
  return sha(JSON.stringify(rows));
}

// Ownership ledger: a sidecar next to a SOURCE store file. Its existence deactivates that file for every
// cooperating worker, whatever the LaunchAgent marker says, and it names the one transfer that owns the move.
// Status: TRANSFERRING -> UNBLOCKING -> ENABLED. Only ABORTED (proved: destination never active) allows another
// transfer. AMBIGUOUS and ACTIVATION_FAILED are never cleared automatically.
const ledgerFile = (path) => `${resolve(path)}.owner.json`;
const place = (path) => sha(resolve(path)).slice(0, 16);
export const deactivated = (path) => existsSync(ledgerFile(path));
export function readLedger(path) {
  try {
    return JSON.parse(readFileSync(ledgerFile(path), "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw new CutoverError("LEDGER_UNREADABLE");
  }
}
function writeLedger(path, record, { create }) {
  const file = ledgerFile(path);
  const staged = `${file}.${randomBytes(6).toString("hex")}.tmp`;
  writeFileSync(staged, JSON.stringify(record), { flag: "wx", mode: 0o600, flush: true });
  try {
    if (create) linkSync(staged, file); // atomic and exclusive: the loser of a race sees EEXIST
    else renameSync(staged, file);
  } catch (error) {
    throw error.code === "EEXIST" ? new CutoverError("TRANSFER_CLAIMED") : error;
  } finally {
    rmSync(staged, { force: true });
  }
}
// Test and operator seam: deactivate a source without a transfer.
export const deactivate = (path) => writeLedger(path, { transferId: "manual", destination: null, status: "AMBIGUOUS", sealed: {}, history: [] }, { create: true });
function advance(path, transferId, status) {
  const ledger = readLedger(path);
  if (ledger?.transferId !== transferId) throw new CutoverError("TRANSFER_CLAIMED");
  writeLedger(path, { ...ledger, status }, { create: false });
}
const assertActive = (path) => {
  if (deactivated(path)) throw new CutoverError("SOURCE_DEACTIVATED");
};

const SCOPE_KEY = (scope) => sha(JSON.stringify([...SCOPE_FIELDS.map((f) => scope[f]), scope.stream])).slice(0, 16);
const sameScope = (a, b) => Boolean(a && b) && [...SCOPE_FIELDS, "stream"].every((f) => a[f] === b[f]);

export class Receiver {
  records = new Map();
  cursors = {};
  readbackFails = false;
  gate = Promise.resolve();
  calls = 0; // every dispatch attempt, so an idempotent receiver cannot hide a double send
  static key = (scope, operationId) => JSON.stringify([...SCOPE_FIELDS.map((f) => scope[f]), scope.stream, operationId]);
  put(record) {
    this.records.set(Receiver.key(record.scope, record.operationId), record);
  }
  has = (operationId) => [...this.records.values()].some((r) => r.operationId === operationId);
  ids = () => [...this.records.values()].map((r) => r.operationId);
  async accept({ scope, operationId, fingerprint, kind }) {
    this.calls++;
    await this.gate;
    if (!this.records.has(Receiver.key(scope, operationId))) this.put({ scope, operationId, fingerprint, kind, status: "SUCCEEDED" });
  }
  async readback({ scope, operationId }) {
    if (this.readbackFails) throw new Error("readback unavailable");
    return this.records.get(Receiver.key(scope, operationId)) ?? null;
  }
}

// One synthetic process: a store handle plus a lease on one resource. kill() leaves the lease behind, like a power cut.
export class Worker {
  running = false;
  admitting = true; // dispatch admission: closed through drain, stop and (for a destination) activation
  inflight = new Set();
  #unresolved = false;
  constructor(name, path, kind, flagFile = null) {
    // A refresh owner without a durable flag could lose an unresolved outcome with its process.
    if (kind === "refresh" && !flagFile) throw new CutoverError("FLAG_REQUIRED");
    Object.assign(this, { name, path, kind, flagFile });
  }
  // An unresolved refresh must survive the process that noticed it, so the machine keeps it in a file.
  get unresolved() {
    return this.flagFile ? existsSync(this.flagFile) : this.#unresolved;
  }
  set unresolved(value) {
    if (!this.flagFile) this.#unresolved = value;
    else if (value) writeFileSync(this.flagFile, "1", { mode: 0o600 });
    else rmSync(this.flagFile, { force: true });
  }
  closeAdmission = () => (this.admitting = false);
  openAdmission = () => (this.admitting = true);
  async start() {
    assertActive(this.path); // durable, source-level: a lost LaunchAgent marker does not matter
    this.openedPath = resolve(this.path);
    this.store = await openSqliteProgressStore({ path: this.openedPath, requireLease: true });
    try {
      this.fence = await this.claim();
    } catch (error) {
      await this.store.close();
      throw error;
    }
    this.running = true;
  }
  claim = () => this.store.claim({ resource: RESOURCE(this.kind), owner: this.name, ttlMs: 60000 });
  async send(scope, operationId, receiver, { crash = false } = {}) {
    if (!this.admitting) throw new CutoverError("ADMISSION_CLOSED");
    if (!this.running) throw new CutoverError("NOT_RUNNING");
    const intent = { operationId, kind: "offer.stock", fingerprint: sha(operationId) };
    const attempt = async () => {
      assertActive(this.path);
      const part = this.store.scope(scope, this.fence);
      const { restoreId } = await part.read();
      const id = restoreId ? { restoreId } : {};
      const begun = await part.begin({ ...intent, ...id });
      if (!begun.created) return begun.receipt; // replay: the stored receipt answers, nothing is dispatched twice
      if (crash) return;
      await receiver.accept({ scope, ...intent });
      const { revision } = await part.read();
      await part.commit({ ...id, expectedRevision: revision, outcomes: [{ operationId, status: "SUCCEEDED" }] });
      return part.receipt(operationId);
    };
    const run = (async () => {
      try {
        return await attempt();
      } catch (error) {
        if (!STALE.has(error.code)) throw error;
        this.fence = await this.claim(); // LEASE_HELD here means someone else owns the resource: stop.
        return await attempt(); // same operation id: begin returns the stored receipt.
      }
    })();
    this.inflight.add(run);
    try {
      return await run;
    } finally {
      this.inflight.delete(run);
    }
  }
  async stop() {
    if (this.unresolved) throw new CutoverError("REFRESH_UNRESOLVED"); // never replay an unknown refresh, running or not
    if (!this.running) return;
    while (this.inflight.size) await Promise.allSettled([...this.inflight]);
    await this.store.release(this.fence);
    await this.store.close();
    this.running = false;
  }
  async kill() {
    if (this.running) await this.store.close();
    this.running = false;
  }
}

// Synthetic Mac. The LaunchAgent state is a file, so "disabled" has to survive a reboot to count.
export class Machine {
  constructor(dir, path) {
    this.file = join(dir, "agent.json");
    if (!existsSync(this.file)) writeFileSync(this.file, JSON.stringify({ disabled: false, path }), { mode: 0o600 });
    const saved = this.agent().path; // a rebuilt machine keeps the marker, the restored path and unresolved flags
    this.worker = new Worker("mac-writer", saved, "seller");
    this.refresh = new Worker("mac-refresh", saved, "refresh", join(dir, "refresh-unresolved"));
  }
  agent = () => JSON.parse(readFileSync(this.file, "utf8"));
  setAgent = (disabled) => writeFileSync(this.file, JSON.stringify({ ...this.agent(), disabled }), { mode: 0o600 });
  setPath(path) {
    this.worker.path = this.refresh.path = path;
    writeFileSync(this.file, JSON.stringify({ ...this.agent(), path }), { mode: 0o600 });
  }
  async boot() {
    if (this.agent().disabled) return 0;
    const path = resolve(this.agent().path);
    const check = () => {
      if (this.agent().disabled || resolve(this.agent().path) !== path) throw new CutoverError("DESTINATION_MISMATCH");
      checkOwners(path, this.worker, this.refresh, "refresh-unresolved");
    };
    for (const w of [this.worker, this.refresh]) w.closeAdmission();
    try {
      check();
      await this.worker.start();
      check();
      await this.refresh.start();
      check();
    } catch (error) {
      // Both owners are still closed, including while the first lease is held.
      for (const w of [this.worker, this.refresh]) await w.stop().catch(() => w.kill());
      throw error;
    }
    this.worker.openAdmission();
    this.refresh.openAdmission();
    return 2;
  }
  async reboot() {
    await this.worker.kill();
    await this.refresh.kill();
    return this.boot();
  }
}

// The workers must run on the very file the transfer fills; a path changed on one side would start them on an empty store.
function checkOwners(path, writer, refresh, flag) {
  if ([writer, refresh].some((w) => resolve(w.path) !== path || (w.running && w.openedPath !== path)) ||
      !refresh.flagFile || resolve(refresh.flagFile) !== resolve(path, "..", flag))
    throw new CutoverError("DESTINATION_MISMATCH");
  if (refresh.unresolved) throw new CutoverError("REFRESH_UNRESOLVED");
}

// Keep the original file and worker references even if an asynchronous callback edits the configuration.
function pinTransfer(env) {
  const { machine, cloud } = env;
  const { writer, refresh } = cloud;
  const path = resolve(cloud.path);
  const mac = resolve(machine.agent().path);
  const check = () => {
    if (env.cloud !== cloud || env.machine !== machine || cloud.writer !== writer || cloud.refresh !== refresh ||
        resolve(cloud.path) !== path || resolve(machine.agent().path) !== mac)
      throw new CutoverError("DESTINATION_MISMATCH");
    checkOwners(path, writer, refresh, "cloud-refresh-unresolved");
    checkOwners(mac, machine.worker, machine.refresh, "refresh-unresolved");
  };
  check();
  return { path, writer, refresh, mac, check };
}

const cli = (...args) => {
  try {
    return JSON.parse(execFileSync(process.execPath, ["--no-warnings", CLI, ...args], { encoding: "utf8", env: {}, stdio: ["ignore", "pipe", "pipe"] }));
  } catch {
    throw new CutoverError("BACKUP_FAILED");
  }
};

const held = (error) => {
  throw error.code === "LEASE_HELD" ? new CutoverError("WRITER_ALIVE") : error;
};

async function claimBoth(store, owner) {
  const seller = await store.claim({ resource: RESOURCE("seller"), owner, ttlMs: 60000 }).catch(held);
  try {
    return { seller, refresh: await store.claim({ resource: RESOURCE("refresh"), owner, ttlMs: 60000 }).catch(held) };
  } catch (error) {
    await store.release(seller); // do not leave our own lease behind to confuse a retry
    throw error;
  }
}

// Exact identity before anything is pooled: every partition belongs to the one expected account.
function checkScopes(snapshot, expected) {
  const bad = snapshot.partitions.filter(({ scope }) => SCOPE_FIELDS.some((f) => scope[f] !== expected[f]));
  if (bad.length || !snapshot.partitions.some((p) => p.scope.stream === "offers")) throw new CutoverError("SCOPE_MISMATCH", bad.length);
}

// Seal: take the ownership ledger, then block every partition so a process started later from this file cannot begin work.
async function seal(path, to, transferId, env) {
  const store = await openSqliteProgressStore({ path, requireLease: true });
  let fences;
  try {
    fences = await claimBoth(store, "cutover");
    const snapshot = await store.snapshot();
    checkScopes(snapshot, env.expected);
    const prior = readLedger(path);
    if (prior && prior.status !== "ABORTED") throw new CutoverError("TRANSFER_CLAIMED");
    // A block we did not place is somebody's decision (operator, restore): never lift it by transferring over it.
    const unknown = snapshot.partitions.filter((p) => p.mode === "BLOCKED" && !(p.blockReason === "TRANSFER" && prior?.sealed[SCOPE_KEY(p.scope)] === p.revision));
    if (unknown.length) throw new CutoverError("PREBLOCKED", unknown.length);
    const history = prior ? [...prior.history, { transferId: prior.transferId, destination: prior.destination, status: prior.status }] : [];
    const record = { transferId, destination: place(to), status: "TRANSFERRING", sealed: {}, history };
    writeLedger(path, record, { create: !prior });
    try {
      for (const p of snapshot.partitions) {
        const part = store.scope(p.scope, fences.seller);
        const { mode, revision, restoreId } = await part.read();
        if (mode !== "BLOCKED") await part.block({ ...(restoreId && { restoreId }), expectedRevision: revision, reason: "TRANSFER" });
        record.sealed[SCOPE_KEY(p.scope)] = (await part.read()).revision;
      }
      writeLedger(path, record, { create: false });
    } catch (error) {
      advance(path, transferId, "AMBIGUOUS"); // half sealed: the operator decides
      throw error;
    }
    return contentDigest(await store.snapshot());
  } finally {
    // Release our own leases on every exit, so a refusal never looks like a live writer to the next attempt.
    for (const fence of [fences?.seller, fences?.refresh]) if (fence) await store.release(fence).catch(() => {});
    await store.close();
  }
}

// Settle restored pending intents from receiver evidence only; anything else stays pending.
async function reconcile(store, fence, receiver) {
  let settled = 0;
  for (const { scope, operationId } of await store.unresolved(fence)) {
    const part = store.scope(scope, fence);
    const receipt = await part.receipt(operationId);
    const evidence = await receiver.readback({ scope, operationId }).catch(() => null);
    const same = evidence && evidence.operationId === operationId && sameScope(evidence.scope, scope) && evidence.fingerprint === receipt.fingerprint && evidence.kind === receipt.kind;
    if (!same || !["SUCCEEDED", "REJECTED"].includes(evidence.status)) continue;
    const { restoreId, revision } = await part.read();
    await part.commit({ restoreId, expectedRevision: revision, outcomes: [{ operationId, status: evidence.status === "SUCCEEDED" ? "SUCCEEDED" : "FAILED" }] });
    settled++;
  }
  return settled;
}

// hasRef may be async (a vault lookup); only a literal true counts, a thrown lookup or a truthy non-boolean does not.
const resolves = async (hasRef, ref) => (await Promise.resolve().then(() => hasRef(ref)).catch(() => false)) === true;
async function checkRefs({ refs, hasRef }) {
  const present = Array.isArray(refs) ? refs : [];
  let bad = present.filter((ref) => !REQUIRED_REFS.includes(ref)).length;
  for (const ref of REQUIRED_REFS) if (!present.includes(ref) || !(await resolves(hasRef, ref))) bad++;
  if (bad) throw new CutoverError("CREDENTIAL_REF_MISSING", bad);
}

const offerShape = (o) => o && typeof o === "object" && !Array.isArray(o) && Object.keys(o).sort().join() === "offerId,sku" && [o.sku, o.offerId].every((v) => typeof v === "string" && OFFER_ID.test(v));

async function checkSeller(readOffers, snapshot, expected) {
  const view = await readOffers(); // read-only view: the rehearsal passes no write capability
  const offers = snapshot.partitions.filter((p) => p.scope.stream === "offers");
  const stray = snapshot.partitions.some((p) => p.scope.stream !== "offers" && p.mappings.length);
  const mapped = new Map(offers.flatMap((p) => p.mappings.map((m) => [m.localId, m.remoteId])));
  const listed = Array.isArray(view?.offers) ? view.offers : [];
  const wellFormed = listed.length === EXPECTED_OFFERS && listed.every(offerShape) && new Set(listed.map((o) => o.sku)).size === EXPECTED_OFFERS && new Set(listed.map((o) => o.offerId)).size === EXPECTED_OFFERS;
  const found = wellFormed ? listed.filter((o) => mapped.get(o.sku) === o.offerId).length : 0;
  const ok = view?.sellerId === SELLER && view.workspaceId === expected.workspaceId && !stray && offers.length === 1 && found === EXPECTED_OFFERS && mapped.size === EXPECTED_OFFERS;
  return { ok, found };
}

const inactive = async (path, sealed) => {
  if (!existsSync(path)) return true;
  try {
    const store = await openSqliteProgressStore({ path, readOnly: true });
    try {
      const { partitions } = await store.snapshot();
      return partitions.length === Object.keys(sealed).length && partitions.every((p) =>
        p.mode === "BLOCKED" && p.blockReason === "RESTORED" && sealed[SCOPE_KEY(p.scope)] === p.revision);
    } finally {
      await store.close();
    }
  } catch {
    return false;
  }
};

// After a failure: ABORTED only when the destination is proved never active. Otherwise nobody may retry automatically.
async function settle(from, to, transferId) {
  const ledger = readLedger(from);
  if (ledger?.transferId !== transferId) return;
  if (ledger.status === "TRANSFERRING") advance(from, transferId, (await inactive(to, ledger.sealed)) ? "ABORTED" : "AMBIGUOUS");
  else if (ledger.status === "UNBLOCKING") advance(from, transferId, "AMBIGUOUS");
}

async function block(path, owner, reason) {
  const store = await openSqliteProgressStore({ path, requireLease: true });
  try {
    // A quarantined refresh lease can outlive its process. Only the seller lease governs partition writes.
    const seller = await store.claim({ resource: RESOURCE("seller"), owner, ttlMs: 60000 }).catch(held);
    for (const p of (await store.snapshot()).partitions) {
      const part = store.scope(p.scope, seller);
      const { mode, revision, restoreId } = await part.read();
      if (mode === "ACTIVE") await part.block({ ...(restoreId && { restoreId }), expectedRevision: revision, reason });
    }
    await store.release(seller);
  } finally {
    await store.close();
  }
}

// Move ownership from one SQLite file to another. Nothing here dispatches an effect.
async function transfer({ from, to, dir, label, env, log, check }) {
  const { receiver, readOffers } = env;
  await checkRefs(env); // before anything is sealed: both expected references, each resolving
  check();
  const transferId = randomBytes(8).toString("hex");
  const sealed = await seal(from, to, transferId, env);
  log.add(`${label}.sealed`, { digest: sealed.slice(0, 12), transfer: log.tag(transferId) });
  try {
    await env.afterSeal?.(); // rehearsal seam: lets a test inject a late write between seal and export
    const backup = join(dir, `${label}-backup.json`);
    cli("export", from, backup);
    cli("import", backup, to);
    log.add(`${label}.restored`, { backupDigest: sha(readFileSync(backup)).slice(0, 12), note: "encrypt and store the backup externally" });
    const store = await openSqliteProgressStore({ path: to, requireLease: true });
    try {
      const snapshot = await store.snapshot();
      if (contentDigest(snapshot) !== sealed) throw new CutoverError("DIGEST_MISMATCH");
      log.add(`${label}.digest`, { match: true, partitions: snapshot.partitions.length });
      const fences = await claimBoth(store, "cutover");
      const settled = await reconcile(store, fences.seller, receiver);
      const after = await store.snapshot();
      const pending = after.partitions.reduce((n, p) => n + p.pending, 0);
      log.add(`${label}.reconciled`, { settled, pending });
      if (pending) throw new CutoverError("UNRESOLVED_INTENT", pending);
      const dirty = after.partitions.filter((p) => (receiver.cursors[p.scope.stream] ?? null) !== p.cursor).length;
      if (dirty) throw new CutoverError("CURSOR_DIRTY", dirty);
      const seller = await checkSeller(readOffers, after, env.expected);
      log.add(`${label}.readonly-check`, { offers: `${seller.found}/${EXPECTED_OFFERS}`, ok: seller.ok });
      if (!seller.ok) throw new CutoverError("SELLER_MISMATCH", seller.found);
      // The verified snapshot is what we unblock: anything that moved since (even inside readOffers) is refused.
      check();
      const fresh = await store.snapshot();
      const drift = fresh.partitions.length !== after.partitions.length || fresh.partitions.some((p, i) => p.revision !== after.partitions[i].revision || p.mode !== "BLOCKED") || contentDigest(fresh) !== contentDigest(after);
      if (drift) throw new CutoverError("SNAPSHOT_DRIFT");
      const evidence = sha(JSON.stringify({ digest: sealed, offers: seller.found }));
      advance(from, transferId, "UNBLOCKING");
      const done = [];
      try {
        for (const [i, p] of after.partitions.entries()) {
          await env.beforeUnblock?.(i);
          check();
          await store.scope(p.scope, fences.seller).unblock({ restoreId: p.restoreId, expectedRevision: p.revision, evidence });
          done.push(p);
        }
        // An already unblocked partition may have changed while the rest was being unblocked.
        const final = await store.snapshot();
        check();
        const moved = final.partitions.length !== after.partitions.length ||
            final.partitions.some((p, i) => p.mode !== "ACTIVE" || p.evidence !== evidence ||
              p.revision !== after.partitions[i].revision + 1 || p.restoreId !== after.partitions[i].restoreId) ||
            contentDigest(final) !== contentDigest(after);
        if (moved) throw new CutoverError("SNAPSHOT_DRIFT");
      } catch (error) {
        for (const p of done) {
          const part = store.scope(p.scope, fences.seller);
          const { restoreId, revision } = await part.read();
          await part.block({ restoreId, expectedRevision: revision, reason: "OPERATOR" }).catch(() => {});
        }
        throw error;
      }
      advance(from, transferId, "ENABLED");
      await store.release(fences.seller);
      await store.release(fences.refresh);
      log.add(`${label}.writes-enabled`, { partitions: after.partitions.length });
      return { digest: sealed, evidence, transferId, from };
    } finally {
      await store.close();
    }
  } catch (error) {
    await settle(from, to, transferId).catch(() => {});
    log.add(`${label}.refused`, { code: safeCode(error), ledger: readLedger(from)?.status });
    throw error;
  }
}

// Partial start: stop what runs, keep admission closed, block the destination, and record that nobody may retry.
async function failActivation(cloud, log, result, error) {
  // Admission was closed before the transfer and opens only after both owners started, so it is still closed here.
  for (const w of [cloud.writer, cloud.refresh]) await w.stop().catch(() => w.kill());
  advance(result.from, result.transferId, "ACTIVATION_FAILED");
  const closed = await block(cloud.path, "cutover", "OPERATOR").then(() => true, () => false);
  log.add("cloud.activation-failed", { code: safeCode(error), stopped: true, destinationBlocked: closed });
}

// env: { machine, cloud: { path, writer, refresh }, dir, receiver, readOffers, refs, hasRef, expected, log }
export async function cutover(env) {
  const { machine, dir, log } = env;
  // A duplicate cutover is refused before it touches anything, so a healthy cloud writer keeps admitting.
  const claimed = readLedger(machine.agent().path);
  if (claimed && claimed.status !== "ABORTED") throw new CutoverError("TRANSFER_CLAIMED");
  const cloud = pinTransfer(env);
  machine.setAgent(true);
  if (!machine.agent().disabled) throw new CutoverError("AGENT_NOT_DISABLED");
  log.add("agent.disabled", { persisted: true });
  for (const w of [machine.worker, machine.refresh, cloud.writer, cloud.refresh]) w.closeAdmission(); // before the drain: no late send
  await machine.worker.stop();
  await machine.refresh.stop();
  if (machine.worker.running || machine.refresh.running) throw new CutoverError("WRITER_ALIVE");
  log.add("old.stopped", { writer: false, refreshOwner: false });
  const result = await transfer({ from: cloud.mac, to: cloud.path, dir, label: `cutover-${env.attempt ?? 1}`, env, log, check: cloud.check });
  try {
    cloud.check();
    await cloud.writer.start();
    cloud.check();
    await cloud.refresh.start();
    cloud.check();
  } catch (error) {
    await failActivation(cloud, log, result, error);
    throw error;
  }
  cloud.writer.openAdmission();
  cloud.refresh.openAdmission();
  log.add("cloud.started", { writerGeneration: cloud.writer.fence.generation });
  return result;
}

export async function rollback(env, restoredPath) {
  const { machine, dir, log } = env;
  const cloud = pinTransfer(env);
  const ledger = readLedger(cloud.mac);
  if (ledger?.status !== "ENABLED" || ledger.destination !== place(cloud.path) || !existsSync(cloud.path))
    throw new CutoverError("DESTINATION_MISMATCH");
  for (const w of [cloud.writer, cloud.refresh]) w.closeAdmission();
  await cloud.writer.stop();
  await cloud.refresh.stop();
  log.add("cloud.stopped", { writer: false, refreshOwner: false });
  const restored = resolve(restoredPath);
  const result = await transfer({ from: cloud.path, to: restored, dir, label: `rollback-${env.attempt ?? 1}`, env, log, check: cloud.check });
  try {
    cloud.check();
  } catch (error) {
    await failActivation({ path: restored, writer: machine.worker, refresh: machine.refresh }, log, result, error);
    throw error;
  }
  machine.setPath(restored);
  machine.setAgent(false);
  log.add("agent.enabled", { path: "restored" });
  return result;
}
