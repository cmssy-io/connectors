// @ts-check
import { sampleAdverts, simulate } from "./simulation.mjs";
const rows = sampleAdverts();
const session = await simulate(rows, rows.toReversed());
console.log(
  JSON.stringify(
    {
      mode: "offline",
      phase: session.phase,
      read: rows.length,
      active: session.items.length,
      fixedPrices: session.items.filter((row) => row.price).length,
      pagesPerPass: session.digests.length,
    },
    null,
    2,
  ),
);
