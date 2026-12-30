#!/usr/bin/env node
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { MongoClient } from "mongodb";
import { openMongoProgressStore } from "../src/mongo.mjs";

const digest = (value) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const seller = { workspaceId: "qa", integrationId: "demo", environment: "SANDBOX", accountId: "a", stream: "offers" };
const peer = { ...seller, accountId: "b" };
const operationId = "publish-42";
const localId = "listing-42";
const intent = { operationId, kind: "offer.publish", fingerprint: digest([localId, 4900]) };
const guard = ({ restoreId, revision }) => ({ restoreId, expectedRevision: revision });

function stores(client, run) {
  const dbName = `qa_progress_${run}`;
  const source = client.db(dbName);
  const target = client.db(`${dbName}_restored`);
  return {
    source, target,
    original: () => openMongoProgressStore({ client, dbName }),
    restored: () => openMongoProgressStore({ client, dbName: target.databaseName }),
    marker: source.collection("qa_runs"),
    backups: source.collection("qa_backups"),
    effects: source.collection("qa_marketplace"),
  };
}

// The fake marketplace records every dispatch, including duplicates. It has no idempotency key.
async function dispatch(db, scope, beforeEffect) {
  const { restoreId } = await scope.read();
  const attempt = await scope.begin({ ...intent, restoreId });
  if (attempt.created) {
    await beforeEffect?.();
    await db.effects.insertOne({
      ...seller, ...intent, remoteId: randomUUID(), worker: process.env.HOSTNAME,
    });
  }
  return attempt;
}

async function interrupt(db) {
  const store = await db.original();
  const other = store.scope(peer);
  const first = await other.begin({ ...intent, fingerprint: digest([localId, 8100]) });
  await other.commit({
    expectedRevision: first.revision, cursor: "peer-8",
    outcomes: [{ operationId, status: "SUCCEEDED", result: { remoteId: "peer-offer" } }],
    mappings: [{ localId, remoteId: "peer-offer" }],
  });
  const scope = store.scope(seller);
  await scope.commit({ expectedRevision: 0, cursor: "event-41" });
  const attempt = await dispatch(db, scope, async () => {
    await db.backups.insertOne({ snapshot: await store.snapshot() });
  });
  assert.equal(attempt.created, true, "the peer's receipt must not suppress a new seller's dispatch");
  process.kill(process.pid, "SIGKILL");
  throw new Error("worker survived SIGKILL");
}

async function readEvidence(db) {
  const rows = await db.effects.find({ ...seller, ...intent }, { projection: { _id: 0 } }).toArray();
  assert.equal(rows.length, 1, "recovery requires exactly one matching seller, operation and payload at the receiver");
  assert.equal(await db.effects.countDocuments(), 1, "a retry dispatched another marketplace effect");
  return rows[0];
}

async function recover(db) {
  const live = (await db.original()).scope(seller);
  const retry = await dispatch(db, live);
  assert.equal(retry.created, false, "replacement must find the original durable intent");
  assert.equal(retry.receipt.status, "PENDING", "the killed worker must have left the effect unacknowledged");
  assert.equal((await live.read()).cursor, "event-41", "the crash advanced past unresolved work");

  const store = await db.restored();
  const { snapshot } = await db.backups.findOne({});
  assert.deepEqual(await store.restore(snapshot), { partitions: 2, mode: "BLOCKED" }, "restore must quarantine both accounts");
  const scope = store.scope(seller);
  const blocked = await scope.read();
  assert.equal(blocked.blockReason, "RESTORED", "the backup must start in quarantine");
  assert.equal(blocked.cursor, "event-41", "restore lost the last confirmed cursor");
  assert.deepEqual(await scope.pending(), [retry.receipt], "the backup must contain the same unresolved intent");
  assert.equal(await scope.mapping(localId), null, "the peer's mapping must be invisible before reconciliation");
  await assert.rejects(dispatch(db, scope), { code: "BLOCKED" }, "restore must prevent dispatch even on replay");
  const proof = await readEvidence(db);
  assert.notEqual(proof.worker, process.env.HOSTNAME, "recovery must run in a different container");
  const evidence = digest(proof);
  await assert.rejects(scope.unblock({ ...guard(blocked), evidence }), { code: "UNRESOLVED" },
    "a digest cannot bypass the pending receipt");
  const { remoteId } = proof;
  const resolved = await scope.commit({
    ...guard(blocked),
    outcomes: [{ operationId, status: "SUCCEEDED", result: { remoteId } }],
    mappings: [{ localId, remoteId }],
  });
  const active = await scope.unblock({ ...guard(resolved), evidence });
  await scope.commit({ ...guard(active), cursor: "event-42" });
  const replay = await dispatch(db, scope);
  assert.equal(replay.created, false, "the confirmed operation must never be dispatched again");
  assert.equal(replay.receipt.status, "SUCCEEDED", "the replacement must serve the reconciled result");
  console.log(process.env.HOSTNAME);
}

async function verify(db) {
  const proof = await readEvidence(db);
  const store = await db.restored();
  const scope = store.scope(seller);
  const head = await scope.read();
  assert.equal(head.cursor, "event-42", "the new cursor must survive worker exit");
  assert.equal(head.mode, "ACTIVE", "the reconciled seller must be active");
  assert.equal(head.evidence, digest(proof), "the stored evidence must match the independent receiver record");
  assert.deepEqual(await scope.pending(), [], "reconciliation left an unresolved receipt");
  const ack = await scope.receipt(operationId);
  assert.equal(ack.status, "SUCCEEDED", "the restored ACK must be durable");
  assert.equal(ack.result.remoteId, proof.remoteId, "ACK lost the remote ID");
  assert.equal(await scope.mapping(localId), proof.remoteId, "mapping differs from the receiver's offer");
  const other = store.scope(peer);
  const peerHead = await other.read();
  assert.equal(peerHead.mode, "BLOCKED", "unlocking one seller unblocked another");
  assert.equal(peerHead.cursor, "peer-8", "one seller advanced the peer's cursor");
  assert.equal((await other.receipt(operationId)).result.remoteId, "peer-offer", "the peer's receipt was replaced");
  assert.equal(await other.mapping(localId), "peer-offer", "the peer's mapping was replaced");
  return { interrupted: proof.worker, effects: await db.effects.countDocuments(), cursor: head.cursor, otherAccount: peerHead.mode };
}

function docker(args, status = 0) {
  const result = spawnSync("docker", args, { encoding: "utf8", timeout: 60000 });
  if (result.error) throw result.error;
  assert.equal(result.status, status, result.stderr || "unexpected Docker exit");
  return result.stdout.trim();
}

function worker(stage, run, status) {
  const mount = (path) => `${resolve(import.meta.dirname, "..", path)}:/qa/${path}:ro`;
  return docker([
    "run", "--pull=never", "--rm", "--init", "--read-only", "--platform", "linux/amd64",
    "--entrypoint", "node", "-v", mount("src"), "-v", mount("node_modules"), "-v", mount("scripts/rehearsal.mjs"),
    "cmssy-worker-qa:local", "/qa/scripts/rehearsal.mjs", stage, run,
  ], status);
}

async function rehearse(db, run) {
  assert.match(docker(["context", "inspect", "--format", "{{.Endpoints.docker.Host}}"]), /^unix:\/\//, "use a local Docker context");
  if (process.env.DOCKER_HOST) assert.match(process.env.DOCKER_HOST, /^unix:\/\//, "use a local Docker socket");
  const { setName, isWritablePrimary } = await db.source.command({ hello: 1 });
  assert.ok(setName && isWritablePrimary, "local test Mongo must be a writable replica set");
  for (const database of [db.source, db.target])
    assert.deepEqual(await database.listCollections().toArray(), [], "refusing to reuse a database");
  try {
    await db.marker.insertOne({ _id: run });
    worker("interrupt", run, 137);
    const replacement = worker("recover", run, 0);
    const result = await verify(db);
    assert.match(result.interrupted, /^[a-f0-9]{12}$/, "expected the interrupted container ID");
    assert.match(replacement, /^[a-f0-9]{12}$/, "expected the replacement container ID");
    assert.notEqual(result.interrupted, replacement, "containers must be distinct");
    return { ...result, replacement };
  } finally {
    await Promise.all([db.source.dropDatabase(), db.target.dropDatabase()]);
  }
}

const [stage, id] = process.argv.slice(2);
const run = stage ? id : randomUUID();
assert.match(run, /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/);
if (stage) {
  assert.ok(["interrupt", "recover"].includes(stage));
  assert.equal(import.meta.filename, "/qa/scripts/rehearsal.mjs", "worker stages are container-only");
}
const host = stage ? "host.docker.internal" : "127.0.0.1";
const client = new MongoClient(`mongodb://${host}:27318/?directConnection=true&serverSelectionTimeoutMS=5000&socketTimeoutMS=20000`);
try {
  const db = stores(client, run);
  if (stage) assert.equal(await db.marker.countDocuments({ _id: run }), 1, "worker must reach the host's temporary database");
  if (stage === "interrupt") await interrupt(db);
  else if (stage === "recover") await recover(db);
  else console.log(JSON.stringify(await rehearse(db, run)));
} finally {
  await client.close();
}
