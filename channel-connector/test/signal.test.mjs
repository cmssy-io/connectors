import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { test } from "node:test";
import { verifySignal } from "../src/index.mjs";

// The frozen Cmssy signature vector (CMS-1124). Never recompute it to make a test pass.
const VECTOR = {
  secret: "cmssy-signature-contract-secret",
  timestamp: 1_700_000_000_000,
  body: '{"id":"3f2b9c14-0000-4000-8000-000000000001","event":"content.changed","createdAt":"2023-11-14T22:13:20.000Z","data":{"workspaceId":"695a526b09373a29a6c4a082"}}',
  signature: "6ba056d55c4e9ddc5ab105572f9e11c99501c345dc2a1af41a2d577a81b81993",
};
const header = `t=${VECTOR.timestamp},v1=${VECTOR.signature}`;
const input = (changes) => ({ secrets: [VECTOR.secret], header, body: VECTOR.body, now: VECTOR.timestamp + 1000, ...changes });
const sign = (secret, timestamp, body) => createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex");

test("the frozen vector verifies and returns the envelope", () => {
  assert.deepEqual(verifySignal(input()), {
    id: "3f2b9c14-0000-4000-8000-000000000001",
    event: "content.changed",
    createdAt: "2023-11-14T22:13:20.000Z",
    data: { workspaceId: "695a526b09373a29a6c4a082" },
  }, "The reference verifier disagrees with the signature Cmssy sends.");
});

test("during a rotation either active secret verifies", () => {
  const rotated = `t=${VECTOR.timestamp},v1=${sign("older", VECTOR.timestamp, VECTOR.body)},v1=${VECTOR.signature}`;
  assert.notEqual(verifySignal(input({ header: rotated })), null);
  assert.notEqual(verifySignal(input({ secrets: ["retired", VECTOR.secret] })), null);
});

const REFUSED = {
  "another secret": { secrets: ["another"] },
  "no secret": { secrets: [] },
  "an empty secret": { secrets: [""] },
  "a changed body": { body: VECTOR.body.replace("695a", "695b") },
  "a re-serialized body": { body: JSON.stringify(JSON.parse(VECTOR.body), null, 1) },
  "a parsed body": { body: JSON.parse(VECTOR.body) },
  "a signature over the body alone": { header: `t=${VECTOR.timestamp},v1=${createHmac("sha256", VECTOR.secret).update(VECTOR.body).digest("hex")}` },
  "another timestamp in the header": { header: `t=${VECTOR.timestamp + 1},v1=${VECTOR.signature}` },
  "an upper-case signature": { header: `t=${VECTOR.timestamp},v1=${VECTOR.signature.toUpperCase()}` },
  "a header without v1": { header: `t=${VECTOR.timestamp}` },
  "a missing header": { header: undefined },
  "a replay after five minutes": { now: VECTOR.timestamp + 300_001 },
  "a timestamp five minutes ahead": { now: VECTOR.timestamp - 300_001 },
  "a clock that is not a number": { now: Number.NaN },
};

for (const [name, changes] of Object.entries(REFUSED))
  test(`a signal with ${name} is refused`, () => {
    assert.equal(verifySignal(input(changes)), null, `A signal with ${name} was accepted as genuine.`);
  });

test("the age limit is inclusive and a signed body of another shape is refused", () => {
  assert.notEqual(verifySignal(input({ now: VECTOR.timestamp + 300_000 })), null);
  for (const body of [
    '{"id":"1","event":"listing.command","createdAt":"x","data":{},"extra":1}',
    '{"id":"1","event":"listing.command","createdAt,data":{}}',
    '{"id":"1","event":"listing.command","createdAt":"x","payload":{}}',
    '{"id":1,"event":"e","createdAt":"x","data":{}}',
    "[]",
    "not json",
  ])
    assert.equal(verifySignal(input({ body, header: `t=${VECTOR.timestamp},v1=${sign(VECTOR.secret, VECTOR.timestamp, body)}` })), null,
      `A correctly signed ${body} was returned as an envelope.`);
});
