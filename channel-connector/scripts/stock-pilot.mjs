import { reconcileStock, stockWorld } from "../conformance/stock-pilot.mjs";

const world = stockWorld();
console.log("Synthetic inventory rehearsal. No marketplace connection.");
try {
  reconcileStock({ ...world, events: world.live });
  throw new Error("Missing movement went unnoticed");
} catch (error) {
  if (error.message !== "GAP") throw error;
  console.log("Interrupted stream. Hold decisions until the full scan completes.");
}
const results = reconcileStock({ ...world, events: [...world.live, ...world.rescan] });
console.log(JSON.stringify(results, null, 2));
