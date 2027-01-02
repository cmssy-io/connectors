// @ts-check
import test from "node:test";
import assert from "node:assert/strict";
import { openJournal } from "../../channel-connector/src/index.mjs";
import { existing, listing, money, since } from "../src/fixture.mjs";
import { hasPendingWrite } from "../src/handoff.mjs";

async function linked(t) {
  const { w, target } = await existing(t, "merchant-reference", false, {
    visibility: true,
  });
  const preview = await w.worker.previewExisting(target);
  await w.worker.attachExisting(target, preview.approval);
  w.operator.setOnHand(listing.sku, 0);
  return { w, id: target.listingId, row: w.rows.get("701") };
}

async function paused(t) {
  const p = await linked(t);
  const { w, id, row } = p;
  assert.equal((await w.command(id, "PAUSE")).outcome, "SUCCEEDED");
  assert.equal(row.status, "removed_by_user");
  assert.equal((await w.worker.marketplace.offer("701")).state, "PAUSED");
  assert.deepEqual(w.writes, [
    {
      method: "POST",
      path: "adverts/701/commands",
      body: { command: "deactivate", is_success: false },
    },
  ]);
  w.flags.evidence.sourceRevision = 2;
  w.operator.setOnHand(listing.sku, 5);
  return p;
}

test("visibility resumes the same advert after confirmed stock recovery, consuming the receipt", async (t) => {
  const { w, id, row } = await paused(t);
  assert.equal((await w.command(id, "RESUME")).outcome, "SUCCEEDED");
  assert.equal(row.status, "active");
  assert.equal(row.quantity, 5);
  assert.equal(w.writes.length, 2);
  assert.deepEqual(w.writes[1], {
    method: "POST",
    path: "adverts/701/commands",
    body: { command: "activate" },
  });
  row.status = "removed_by_user";
  row.revision = 2;
  assert.equal((await w.command(id, "RESUME")).outcome, "REJECTED");
  assert.equal(w.writes.length, 2);
});

for (const [name, change] of Object.entries({
  "unknown cost": (w) => {
    delete w.flags.evidence.costMinor;
  },
  paid: (w) => {
    w.flags.evidence.costMinor = 1;
  },
  "price change": (w) => {
    w.rows.get("701").price.value = 35;
  },
  "new advert revision": (w) => {
    w.rows.get("701").revision += 2;
  },
  "insufficient stock": (w) => w.operator.setOnHand(listing.sku, 4),
  "different source": (w) => {
    w.flags.evidence.source = "other";
  },
  "old stock revision": (w) => {
    w.flags.evidence.sourceRevision = 1;
  },
  "manual pause": (w) => {
    w.flags.evidence.reason = "manual";
  },
  "stale reading": (w) => {
    w.flags.evidence.observedAt = w.clock().getTime();
    for (let i = 0; i < 61; i++) w.clock();
  },
  "reading at pause": (w) => {
    w.flags.evidence.observedAt = w.worker.marketplace.binding("701").pause.at;
  },
}))
  test("visibility refuses resume with " + name, async (t) => {
    const { w, id, row } = await paused(t);
    change(w);
    assert.equal((await w.command(id, "RESUME")).outcome, "REJECTED");
    assert.equal(row.status, "removed_by_user");
    assert.equal(w.writes.length, 1);
  });

test("visibility requires two confirmed zeros before pause", async (t) => {
  const { w, id } = await linked(t);
  w.flags.evidence.consecutiveZero = 1;
  assert.equal((await w.command(id, "PAUSE")).outcome, "REJECTED");
  assert.deepEqual(w.writes, []);
});

test("visibility cannot resume a manual withdrawal even with positive stock", async (t) => {
  const { w, id, row } = await linked(t);
  row.status = "removed_by_user";
  w.operator.setOnHand(listing.sku, 5);
  assert.equal((await w.command(id, "RESUME")).outcome, "REJECTED");
  assert.deepEqual(w.writes, []);
});

test("visibility works without delivery but not with zero deliverable units", async (t) => {
  for (const delivery of [false, true]) {
    const { w, target } = await existing(t, null, false, {
      visibility: true,
      delivery,
    });
    const id = target.listingId;
    const { approval } = await w.worker.previewExisting(target);
    await w.worker.attachExisting(target, approval);
    w.operator.setOnHand(listing.sku, 0);
    if (delivery) w.rows.get("701").quantity = 0;
    assert.equal((await w.command(id, "PAUSE")).outcome, "SUCCEEDED");
    w.flags.evidence.sourceRevision = 2;
    w.operator.setOnHand(listing.sku, 1);
    assert.equal(
      (await w.command(id, "RESUME")).outcome,
      delivery ? "REJECTED" : "SUCCEEDED",
    );
    assert.equal(w.writes.length, delivery ? 1 : 2);
  }
});

for (const op of ["PAUSE", "RESUME"])
  test(
    "visibility holds a lost " + op + " acknowledgement without retry",
    async (t) => {
      const { w, id, row } = await (op === "PAUSE" ? linked(t) : paused(t));
      w.flags.loseResponse = true;
      const { commandId } = await w.command(id, op);
      assert.equal(w.operator.command(commandId).status, "UNKNOWN");
      assert.equal(row.status, op === "PAUSE" ? "removed_by_user" : "active");
      assert.equal(hasPendingWrite(w.journal, "701"), true);
      assert.equal(
        await w.worker.connector.refreshDecision(commandId),
        "UNKNOWN",
      );
      await w.worker.cycle(since);
      assert.equal(w.writes.length, op === "PAUSE" ? 1 : 2);
      assert.notEqual(
        (await w.worker.marketplace.offer("701")).state,
        "PAUSED",
      );
    },
  );

test("visibility holds a pause if seller changes the advert before final readback", async (t) => {
  const { w, id, row } = await linked(t);
  const request = w.partner.request;
  let reads = 0;
  w.partner.request = async (...args) => {
    if (w.writes.length && args[1] === "adverts/701" && ++reads === 2)
      row.status = "active";
    return request(...args);
  };
  const { commandId } = await w.command(id, "PAUSE");
  assert.equal(reads, 2);
  assert.equal(w.operator.command(commandId).status, "UNKNOWN");
  assert.equal(w.writes.length, 1);
});

test("visibility stays disabled in listings-only mode even if evidence is supplied", async (t) => {
  const { w, target } = await existing(t, null, true, { visibility: true });
  for (const op of ["PAUSE", "RESUME"])
    assert.throws(
      () => w.operator.queue(target.listingId, op, "request-" + op),
      /UNSUPPORTED_CAPABILITY/,
    );
  assert.deepEqual(w.writes, []);
});

test("visibility refuses expired adverts or missing provider revision before sending", async (t) => {
  const { w, id, row } = await linked(t);
  row.valid_to = "2025-01-08T09:00:00Z";
  assert.equal((await w.command(id, "PAUSE")).outcome, "REJECTED");
  row.valid_to = "2026-01-08T09:00:00Z";
  delete row.revision;
  assert.equal((await w.command(id, "PAUSE")).outcome, "REJECTED");
  assert.deepEqual(w.writes, []);
});

test("visibility requires the unchanged activated advert at final confirmation", async (t) => {
  const { w, id, row } = await paused(t);
  const request = w.partner.request;
  let reads = 0;
  w.partner.request = async (...args) => {
    if (w.writes.length === 2 && args[1] === "adverts/701" && ++reads === 2)
      row.quantity = 99;
    return request(...args);
  };
  const { commandId } = await w.command(id, "RESUME");
  assert.equal(reads, 2);
  assert.equal(w.operator.command(commandId).status, "UNKNOWN");
  assert.equal(w.writes.length, 2);
  assert.equal(hasPendingWrite(w.journal, "701"), true);
  w.journal.close();
  const disk = openJournal({ dir: w.dir, scope: "fixture", readOnly: true });
  try {
    assert.equal(hasPendingWrite(disk, "701"), true);
  } finally {
    disk.close();
  }
});

test("visibility keeps a seller edit during the last claim check inactive", async (t) => {
  const { w, id, row } = await paused(t);
  const check = w.cmssy.listings.command;
  let checks = 0;
  w.cmssy.listings.command = async (input) => {
    if (++checks === 3) {
      row.quantity = 99;
      row.revision++;
    }
    return check(input);
  };
  const { commandId } = await w.command(id, "RESUME");
  assert.equal(checks, 3);
  assert.equal(row.quantity, 99);
  assert.equal(row.status, "removed_by_user");
  assert.equal(w.writes.length, 1);
  assert.equal(w.operator.command(commandId).status, "UNKNOWN");
});

test("visibility can end an acknowledged pause without activating or withdrawing twice", async (t) => {
  const { w, id, row } = await paused(t);
  assert.equal((await w.command(id, "END")).outcome, "SUCCEEDED");
  assert.ok(w.operator.listing(id).bindings[0].validTo > 0);
  assert.equal(w.worker.marketplace.binding("701").pause, undefined);
  assert.equal(row.status, "removed_by_user");
  assert.equal(w.writes.length, 1);
});

test("visibility rejects stock sampled before the pause was confirmed", async (t) => {
  const { w, id } = await linked(t);
  const send = w.partner.request;
  w.partner.request = async (...args) => {
    const ack = await send(...args);
    if (args[0] === "POST") w.flags.evidence.observedAt = w.clock().getTime();
    return ack;
  };
  assert.equal((await w.command(id, "PAUSE")).outcome, "SUCCEEDED");
  w.flags.evidence.sourceRevision = 2;
  w.operator.setOnHand(listing.sku, 5);
  assert.equal((await w.command(id, "RESUME")).outcome, "REJECTED");
  assert.equal(w.writes.length, 1);
});

test("visibility fixture increments revision on a successful price edit", async (t) => {
  const { w, id, row } = await linked(t);
  assert.equal((await w.command(id, "UPDATE_PRICE")).outcome, "SUCCEEDED");
  w.operator.edit(id, { price: money(3599) });
  assert.equal((await w.command(id, "UPDATE_PRICE")).outcome, "SUCCEEDED");
  assert.equal(row.price.value, 35.99);
  assert.equal(row.revision, 2);
});

test("visibility keeps END unresolved if seller reactivates during confirmation", async (t) => {
  const { w, id, row } = await paused(t);
  const request = w.partner.request;
  let reads = 0;
  w.partner.request = async (...args) => {
    if (args[1] === "adverts/701" && ++reads === 4) {
      row.status = "active";
      row.revision++;
    }
    return request(...args);
  };
  const { commandId } = await w.command(id, "END");
  assert.equal(reads, 4);
  assert.equal(w.operator.command(commandId).status, "UNKNOWN");
  assert.equal(hasPendingWrite(w.journal, "701"), true);
  assert.equal(w.writes.length, 1);
});

test("visibility detects reactivation between reads of ordinary END", async (t) => {
  const { w, id, row } = await linked(t);
  const send = w.partner.request;
  let count = 0;
  w.partner.request = async (...args) => {
    if (w.writes.length && args[1] === "adverts/701" && ++count === 2)
      row.status = "active";
    return send(...args);
  };
  const { commandId } = await w.command(id, "END");
  assert.equal(count, 2);
  assert.equal(w.operator.command(commandId).status, "UNKNOWN");
  assert.equal(w.operator.listing(id).bindings[0].validTo, null);
  assert.equal(hasPendingWrite(w.journal, "701"), true);
});

test("visibility restores the pause after operator rejection of a lost local END report", async (t) => {
  const { w, id } = await paused(t);
  const before = w.worker.marketplace.binding("701").pause;
  const report = w.cmssy.listings.reportCommand;
  w.cmssy.listings.reportCommand = async (input) => {
    await report({
      ...input,
      outcome: "UNKNOWN",
      namespace: null,
      externalOfferId: null,
    });
    throw new Error("lost END report response");
  };
  await assert.rejects(w.command(id, "END"), /lost END report response/);
  const [key, entry] = w.journal
    .entries()
    .find(
      ([key, item]) =>
        item.command?.operation === "END" && item.state === "REPORTING",
    );
  assert.equal(hasPendingWrite(w.journal, "701"), true);
  const remote = w.operator.command(entry.command.commandId);
  w.cmssy.listings.command = async () => ({ ...remote, status: "REJECTED" });
  assert.equal(
    await w.worker.connector.refreshDecision(entry.command.commandId),
    "REJECTED",
  );
  assert.equal(w.journal.get(key).outcome, "REJECTED");
  assert.equal(hasPendingWrite(w.journal, "701"), false);
  assert.deepEqual(w.worker.marketplace.binding("701").pause, before);
  assert.equal((await w.worker.marketplace.offer("701")).state, "PAUSED");
});

test("visibility sends synchronously after checking the stock", async (t) => {
  const { w, id, row } = await paused(t);
  const read = w.operator.onHand;
  let statusWhenStockDropped;
  w.operator.onHand = (sku) => {
    queueMicrotask(() => {
      statusWhenStockDropped = row.status;
      w.operator.setOnHand(sku, 0);
    });
    return read(sku);
  };
  assert.equal((await w.command(id, "RESUME")).outcome, "SUCCEEDED");
  assert.equal(statusWhenStockDropped, "active");
  assert.equal(read(listing.sku), 0);
});

for (const status of ["outdated", "moderated", "limited"])
  test("visibility holds only the affected advert for " + status, async (t) => {
    const { w, id, row } = await paused(t);
    const other = await w.publish();
    row.status = status;
    w.operator.queue(other, "END", "other-end");
    assert.equal((await w.command(id, "RESUME")).outcome, "REJECTED");
    assert.equal(w.journal.get("seen:501").state, "ACTIVE");
    assert.equal(w.rows.get("501").status, "removed_by_user");
    assert.ok(w.operator.listing(other).bindings[0].validTo > 0);
    assert.equal(w.journal.get("seen:701").state, "REVIEW");
    assert.equal(w.journal.get("seen:701").reason, status);
    assert.equal((await w.worker.cycle(since)).changes.processed, 1);
    assert.equal((await w.worker.cycle(since)).changes.processed, 0);
    assert.equal(w.writes.length, 3);
  });

for (const op of ["UPDATE_PRICE", "END"])
  test(
    "visibility refuses " + op + " for expired advert before dispatch",
    async (t) => {
      const { w, id, row } = await linked(t);
      row.status = "outdated";
      w.operator.edit(id, { price: money(3599) });
      assert.equal((await w.command(id, op)).outcome, "REJECTED");
      assert.deepEqual(w.writes, []);
    },
  );

test("visibility reports moderation after pause acknowledgement without repeating the write", async (t) => {
  const { w, id, row } = await linked(t);
  const request = w.partner.request;
  w.partner.request = async (...args) => {
    const ack = await request(...args);
    if (args[0] === "POST") row.status = "moderated";
    return ack;
  };
  const { commandId } = await w.command(id, "PAUSE");
  assert.equal(w.operator.command(commandId).status, "UNKNOWN");
  assert.equal(hasPendingWrite(w.journal, "701"), true);
  assert.equal((await w.worker.cycle(since)).changes.processed, 1);
  assert.equal(w.writes.length, 1);
});
