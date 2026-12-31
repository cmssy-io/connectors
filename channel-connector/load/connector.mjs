import { CHANNELS, POLICY } from "./params.mjs";

const ids = [0, 1];

// The connector of one org: two bindings (channels) over one durable ledger.
//
// A turn has three moments and the engine places each at its own simulation time:
//   begin  (dispatch)  claims the binding; the only mutation visible before the commit
//   send   (arrival)   the request reaches the marketplace; nothing of the connector changes
//   commit (end)       ONE atomic commit; every ledger, job, backoff and lease change lands here
// Other bindings dispatching in between see none of the turn's results.
//
// A write whose answer never came back may have been applied. It is never sent
// again blind: the job is held (REVIEW) and a read of its receipt decides whether
// it was applied (done) or not (sent again under the same key).
export function createConnector({ sc, rx, rngs, model, emit }) {
  const { id, skus } = sc;
  const ledger = Int32Array.from(sc.stock0); // source of truth for stock
  // Belief about each offer: value and the sold counter at that moment, plus the
  // units of sales already ingested. Quantity now = value - sales after the write.
  const value = ids.map(() => Int32Array.from(sc.stock0));
  const soldAt = ids.map(() => new Int32Array(skus));
  const seen = ids.map(() => new Int32Array(skus));
  const live = ids.map(() => new Uint8Array(skus).fill(1));
  const rows = ids.map(() => ({ leaseUntil: 0, retryAt: 0, failures: 0, dueAt: 0, lastTurn: 0, inflight: null }));
  const queues = ids.map(() => [{ a: [], h: 0 }, { a: [], h: 0 }]); // [rank 0, rank 1]
  const held = ids.map(() => new Set()); // uncertain writes waiting for a readback
  const jobs = new Map();
  const revs = new Map();
  const deferred = new Set();
  // A withdrawal observed in-flight must survive a restock before the reply.
  const withdrawals = new Set();
  const counts = [0, 0];
  const applied = new Set();
  const meter = new Set(); // unique logical operations
  const interventions = [];
  const cursor = [0, 0];
  const gen = [0, 0];
  const page = [0, 0];
  const importDone = [sc.mode !== "FULL", sc.mode !== "FULL"];
  const stats = { supersedes: 0, deferrals: 0, maxRank1: 0, redelivered: 0, kills: 0, jobs: 0, readbacks: 0, reviews: 0 };
  let rank1 = 0;
  let seq = 0;
  let turns = 0;
  let restockAt = 0;
  let now = 0;

  const estimate = (c, i) => Math.max(0, value[c][i] - Math.max(0, seen[c][i] - soldAt[c][i]));
  const satisfied = (c, i) => (ledger[i] > 0
    ? live[c][i] === 1 && estimate(c, i) === ledger[i]
    : !live[c][i] || estimate(c, i) === 0);
  const wanted = (i) => (ledger[i] > 0 ? { kind: "QTY", qty: ledger[i] }
    : sc.zeroMode[i] === 1 ? { kind: "END", qty: 0 } : { kind: "QTY", qty: 0 });

  // Queue transitions are part of the exported trace, with the depth after each.
  const note = (op, job) => emit({ k: "JOB", t: now, org: id, ch: CHANNELS[job.c], sku: job.i, op, key: job.key, zero: job.zero, rank: job.rank, rank1 });

  function drop(job, why) {
    jobs.delete(job.k);
    held[job.c].delete(job);
    counts[job.c]--;
    if (job.rank === 1) rank1--;
    note(why, job);
  }

  // At most one job per offer. A job that is running or uncertain is never
  // replaced. A queued withdrawal is never cancelled by a later restock (it goes
  // first, the restock follows once it has settled): progress/src/priority.mjs.
  function plan(i) {
    for (const c of ids) {
      const k = i * 2 + c;
      const job = jobs.get(k);
      if (job?.zero) continue;
      if (job && job.state !== "READY") {
        if (ledger[i] <= 0) withdrawals.add(k);
        continue;
      }
      const pending = withdrawals.delete(k);
      if (!pending && satisfied(c, i)) {
        if (job) { drop(job, "SUPERSEDED"); stats.supersedes++; }
        deferred.delete(k);
        continue;
      }
      const next = pending ? { kind: sc.zeroMode[i] === 1 ? "END" : "QTY", qty: 0 } : wanted(i);
      if (job && job.kind === next.kind && job.qty === next.qty) continue;
      if (job) { drop(job, "SUPERSEDED"); stats.supersedes++; }
      const zero = next.qty === 0;
      const rank = zero ? 0 : 1;
      if (rank === 1 && rank1 >= model.queueCap) { deferred.add(k); stats.deferrals++; continue; }
      deferred.delete(k);
      const rev = (revs.get(k) ?? 0) + 1;
      revs.set(k, rev);
      const created = { k, i, c, rank, zero, ...next, key: `${id}|${CHANNELS[c]}|${i}|${rev}`, state: "READY", seq: ++seq, attempts: 0 };
      jobs.set(k, created);
      queues[c][rank].a.push(created);
      counts[c]++;
      stats.jobs++;
      if (rank === 1) stats.maxRank1 = Math.max(stats.maxRank1, ++rank1);
      note("ENQUEUE", created);
    }
  }

  function refill() {
    for (const k of deferred) {
      if (rank1 >= model.queueCap) break;
      deferred.delete(k);
      plan(k >> 1);
    }
  }

  // The first job of the queue that may be dispatched. Running and held jobs stay
  // where they are; they come back to READY only after their readback.
  function head(queue) {
    for (let n = queue.h; n < queue.a.length; n++) {
      const job = queue.a[n];
      if (jobs.get(job.k) !== job) { if (n === queue.h) queue.h++; continue; }
      if (job.state === "READY") return job;
    }
    return null;
  }

  // A page may add up to a page of writes. Room is counted for the pages of the
  // other bindings that are still on their way to a commit, too.
  const pageRoom = (c) => rank1 + model.pageSize * (1 + rows.filter((row, other) => other !== c && row.paging).length) <= model.queueCap;
  const delay = (c, attempt) => Math.ceil(Math.min(POLICY.backoffCapMs, POLICY.backoffBaseMs * 2 ** Math.min(POLICY.backoffMaxExp, attempt)) * (0.5 + rngs[c]() / 2));

  function review(job) {
    job.state = "REVIEW";
    held[job.c].add(job);
    stats.reviews++;
    note("REVIEW", job);
  }

  // What this binding would do next. A readback of an uncertain write, then
  // zero-writes, orders, other writes and import pages.
  function task(c, t) {
    const row = rows[c];
    if (row.paging && t >= row.leaseUntil) row.paging = false; // the page turn died: its room is free again
    if (row.inflight && t >= row.leaseUntil) { now = t; review(row.inflight); row.inflight = null; }
    if (held[c].size) return { kind: "READBACK", job: held[c].values().next().value };
    const first = head(queues[c][0]);
    if (first) return { kind: "WRITE", job: first };
    if (t >= row.dueAt) return { kind: "ORDERS" };
    const second = head(queues[c][1]);
    if (second) return { kind: "WRITE", job: second };
    if (!importDone[c] && pageRoom(c)) return { kind: "PAGE" };
    return null;
  }

  function wakeAt(c) {
    const row = rows[c];
    const gate = Math.max(row.leaseUntil, row.retryAt);
    const work = counts[c] > 0 || (!importDone[c] && pageRoom(c));
    return Math.max(gate, work ? 0 : row.dueAt);
  }

  const converged = () => jobs.size === 0 && deferred.size === 0 && importDone.every(Boolean)
    && ids.every((c) => cursor[c] === rx[c].orderCount()) && restockAt === sc.restocks.length;

  // A failed turn: wait for Retry-After or the backoff, counted from the response.
  // From the third failure in a row on, at least a minute (progress/src/schedule.mjs).
  function refuse(c, tReply, res) {
    const row = rows[c];
    const backoff = delay(c, row.failures);
    let wait = res.st === "RATE_LIMITED" ? Math.max(res.retryAfterMs, backoff) : backoff;
    if (row.failures >= POLICY.breakerFailures) wait = Math.max(wait, POLICY.breakerMs);
    row.retryAt = Math.max(row.retryAt, tReply + wait);
    row.failures++;
  }

  function ingest(c, tCommit, res) {
    let n = 0;
    // Restocks are applied in event time relative to the orders they follow. Each
    // change of the ledger is planned at once: a sale-out queues its withdrawal
    // before a restock that follows in the same commit can be seen.
    const restocks = (limit, strict) => {
      while (restockAt < sc.restocks.length && (strict ? sc.restocks[restockAt].t < limit : sc.restocks[restockAt].t <= limit)) {
        const r = sc.restocks[restockAt++];
        ledger[r.sku] += r.qty;
        meter.add(`restock|${r.id}`);
        emit({ k: "RESTOCK", t: tCommit, org: id, id: r.id, sku: r.sku, qty: r.qty });
        plan(r.sku);
        n++;
      }
    };
    for (const ev of res.events) {
      if (applied.has(ev.id)) { stats.redelivered++; continue; }
      restocks(ev.t, true);
      applied.add(ev.id);
      meter.add(`order|${ev.id}`);
      const alloc = Math.min(ev.qty, ledger[ev.sku]);
      ledger[ev.sku] -= alloc;
      seen[c][ev.sku] += ev.qty;
      n++;
      emit({ k: "ALLOC", t: tCommit, org: id, id: ev.id, sku: ev.sku, qty: ev.qty, alloc, short: ev.qty - alloc });
      if (alloc < ev.qty) interventions.push({ reason: "OVERSOLD_ORDER", t: tCommit, id: ev.id, sku: ev.sku, short: ev.qty - alloc });
      plan(ev.sku);
    }
    if (!res.more) restocks(res.asOf, false);
    cursor[c] = Math.max(cursor[c], res.next);
    gen[c]++;
    rows[c].dueAt = res.more ? tCommit : tCommit + POLICY.orderIntervalMs;
    return n + 1;
  }

  function settle(c, job, result) {
    drop(job, "DONE");
    if (job.kind === "END") live[c][job.i] = 0;
    else { value[c][job.i] = job.qty; soldAt[c][job.i] = result.soldAt; if (job.qty > 0) live[c][job.i] = 1; }
    plan(job.i);
  }

  // Dispatch: claim the binding. Nothing else changes before the commit.
  function begin(c, t, work) {
    const row = rows[c];
    row.leaseUntil = t + POLICY.leaseMs;
    const turn = { id: `${id}|${CHANNELS[c]}|${++turns}`, c, work, t0: t, claimEnd: row.leaseUntil, res: null, key: null, lost: false };
    if (work.kind === "WRITE") { work.job.state = "RUNNING"; row.inflight = work.job; }
    if (work.kind === "PAGE") row.paging = true;
    return turn;
  }

  // The request reaches the marketplace at `tSend`. `answerLost`: the worker dies
  // or the commit is refused before the answer is used.
  function send(turn, tSend, answerLost) {
    const { c, work } = turn;
    let res;
    let key;
    let extra = {};
    if (work.kind === "WRITE") {
      const job = work.job;
      job.attempts++;
      key = job.key;
      res = rx[c].write(tSend, key, job.i, job.kind, job.qty);
      extra = { sku: job.i, wk: job.kind, wq: job.qty };
    } else if (work.kind === "READBACK") {
      stats.readbacks++;
      key = `readback|${work.job.key}`;
      res = rx[c].readback(tSend, work.job.key);
      extra = { sku: work.job.i };
    } else if (work.kind === "ORDERS") {
      key = `poll|${id}|${CHANNELS[c]}|${gen[c]}`;
      res = rx[c].readOrders(tSend, cursor[c]);
      extra = { n: res.events?.length ?? null };
    } else {
      key = `page|${id}|${CHANNELS[c]}|${page[c]}`;
      res = rx[c].readPage(tSend, page[c] * model.pageSize);
      extra = { from: page[c] * model.pageSize, n: res.qty?.length ?? null };
    }
    if (work.kind !== "READBACK") meter.add(key);
    turn.res = res;
    turn.key = key;
    turn.lost = answerLost || res.lost === true;
    emit({ k: "REQ", t: tSend, org: id, ch: CHANNELS[c], op: work.kind, key, turn: turn.id, st: res.st, ra: res.retryAfterMs, dup: res.dup === true, lost: turn.lost, cause: res.cause, ...extra });
  }

  // The single atomic commit of a turn. `keepLease`: the worker died right after
  // the commit, so the claim runs out on its own.
  function commit(turn, tReply, tCommit, keepLease = false) {
    now = tCommit;
    const { c, work, res } = turn;
    const row = rows[c];
    let written = 1;
    row.paging = false;
    if (res.lost) {
      // Applied, answer swallowed. Unknown until read back; never resent blind.
      if (work.kind === "WRITE") { row.inflight = null; review(work.job); }
      refuse(c, tReply, res);
    } else if (res.st !== "SUCCESS") {
      if (work.kind === "WRITE") { work.job.state = "READY"; row.inflight = null; plan(work.job.i); }
      refuse(c, tReply, res);
    } else {
      row.failures = 0;
      if (work.kind === "WRITE") {
        row.inflight = null;
        settle(c, work.job, res);
      } else if (work.kind === "READBACK") {
        if (res.applied) settle(c, work.job, res);
        else { held[c].delete(work.job); work.job.state = "READY"; note("UNSENT", work.job); plan(work.job.i); }
      } else if (work.kind === "ORDERS") {
        written = ingest(c, tCommit, res);
      } else {
        for (let n = 0; n < res.qty.length; n++) {
          const i = res.from + n;
          value[c][i] = res.qty[n];
          soldAt[c][i] = res.sold[n];
          live[c][i] = res.active[n];
          plan(i);
        }
        page[c]++;
        importDone[c] = res.done;
        if (res.done) emit({ k: "IMPORT_DONE", t: tCommit, org: id, ch: CHANNELS[c] });
        written = res.qty.length;
      }
    }
    if (!keepLease) row.leaseUntil = tCommit;
    refill();
    emit({ k: "COMMIT", t: tCommit, org: id, ch: CHANNELS[c], turn: turn.id, claimEnd: turn.claimEnd, rows: written, lost: res.lost === true });
  }

  // The commit arrived after the lease ran out: it is refused, nothing changes.
  function refused(turn, tCommit) {
    now = tCommit;
    emit({ k: "COMMIT_REFUSED", t: tCommit, org: id, ch: CHANNELS[turn.c], turn: turn.id, reason: "LEASE_LOST" });
  }

  return {
    id, rows, task, wakeAt, begin, send, commit, refused, converged,
    died: () => { stats.kills++; },
    claims: () => ({ ledger: ledger.slice(), meterUnits: meter.size, interventions, converged: converged(), stats: { ...stats } }),
  };
}
