import assert from "node:assert/strict";
import { test } from "node:test";
import { rehearse } from "../scripts/shadow.mjs";

test("the observer follows the durable queue across pause, retry and restart", async () => {
  const { events, decisions, checkpoints, timeline, ids, fingerprint } = await rehearse();
  assert.deepEqual(timeline.map(row => row.event === undefined ? "d" + row.decision : "e" + row.event),
    ["e0", "d0", "d1", "e1", "e2", "d2", "e3", "e4", "e5", "e6", "e7"]);
  assert.equal(Date.parse(timeline[2].at) - Date.parse(timeline[1].at), 120000);
  for (const point of timeline) {
    const event = events[point.event];
    const row = event ?? decisions[point.decision];
    assert.equal(row.integrationId, ids.integrationId);
    assert.equal(row.organizationId, ids.organizationId);
    if (event) {
      assert.equal(point.at, event.observedAt);
      assert.equal(event.workspaceId, ids.workspaceId);
      assert.equal(event.fingerprint, fingerprint);
    }
  }
  assert.deepEqual(checkpoints, [
    ["paused", "READY", 0], ["backoff", "READY", 1],
    ["restarted", "READY", 1], ["accepted", "DONE", 2],
    ["lost", "REVIEW", 3], ["late", "REVIEW", 3], ["verified", "DONE", 3],
  ]);
  assert.deepEqual(decisions.map(row => row.kind), ["STOCK_CHANGE", "STOCK_CHANGE", "WITHDRAWAL"]);
  assert.equal(decisions[0].operationId, decisions[1].operationId);
  assert.notEqual(decisions[1].operationId, decisions[2].operationId);
  assert.ok(decisions.every(row => row.actual === "SENT" && !("class" in row)));
  assert.equal(decisions[1].after, 0);
  assert.equal(events.filter(row => row.type === "COMMAND_ACK").length, 1);
  const proof = events.filter(row => row.commandId);
  assert.deepEqual(proof.map(r => [r.type, r.visibleActive]), [
    ["COMMAND_ACK", undefined], ["READBACK", 1], ["READBACK", 0],
  ]);
  assert.ok(proof.every(row => row.commandId === decisions[2].operationId));
  assert.ok(Date.parse(proof[2].observedAt) > Date.parse(proof[0].observedAt));
  assert.deepEqual(events.map(r => r.sequence), events.map((_, i) => i + 1));
  assert.deepEqual(events.filter(r => r.type === "REPORT").map(r => r.snapshot.listings[0].visibility),
    ["ACTIVE", "ZERO", "WITHDRAWN"]);
  assert.deepEqual(events.filter(r => r.type === "BATCH").map(r => r.ackMs), [250, 6000]);
});
