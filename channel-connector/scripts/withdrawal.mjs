import { NEGATIVE, openReads, POSITIVE, withdrawalWorld } from "../conformance/withdrawal-fixtures.mjs";
import { confirmedEvidence, createWithdrawalVerifier, verifyWithdrawal } from "../src/index.mjs";

// Offline walk through the withdrawal evidence contract. Every record is
// synthetic: this shows how the verifier decides, not what a marketplace did.
async function decide(arrange) {
  const world = withdrawalWorld();
  arrange(world);
  const input = {
    target: world.target, scope: world.scope, reads: world.reads ?? openReads(world),
    now: () => new Date(world.now), timeoutMs: world.timeoutMs,
  };
  return { input, world, result: await verifyWithdrawal(input) };
}

for (const [title, arrange] of POSITIVE) {
  const { result } = await decide(arrange);
  console.log(`${result.status.padEnd(9)} ${"-".padEnd(26)} ${title}`);
}
for (const [title, , , arrange] of NEGATIVE) {
  const { result } = await decide(arrange);
  console.log(`${result.status.padEnd(9)} ${result.reason.padEnd(26)} ${title}`);
}

const { input, world, result } = await decide(() => {});
console.log("\nEvidence handed to the server for the first case:");
console.log(JSON.stringify(confirmedEvidence(result), null, 2));

const keyOnly = createWithdrawalVerifier({ ...input, scope: { ...world.scope, guarantee: undefined } });
console.log("\nKey-only client, server-facing answer:", await keyOnly.verify(world.target));
