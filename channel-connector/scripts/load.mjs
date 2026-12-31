import fs from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { aggregate, cells, exportEvents, runCell, selfCheck } from "../load/matrix.mjs";
import { BANNER, FAULTS, LAYOUTS, MODES, NEIGHBORS, PARAM_LABEL } from "../load/params.mjs";

// Offline load and recovery simulation. Smoke by default. The full matrix needs
// --matrix --allow-large and is meant to run only after review.
const { values } = parseArgs({
  options: {
    matrix: { type: "boolean" }, "allow-large": { type: "boolean" }, "dry-run": { type: "boolean" },
    sizes: { type: "string" }, seeds: { type: "string" }, seed0: { type: "string" },
    modes: { type: "string" }, faults: { type: "string" }, layouts: { type: "string" },
    neighbor: { type: "string", default: "normal" }, param: { type: "string", multiple: true },
    out: { type: "string" }, summary: { type: "string" }, events: { type: "string" }, "no-samples": { type: "boolean" },
  },
});

// Whole numbers only: "abc", "", "1.5", "-2" and "NaN" are refused, never turned into NaN.
const whole = (text, name, min) => {
  if (!/^\d+$/.test(String(text)) || !Number.isSafeInteger(Number(text)) || Number(text) < min) throw new Error(`BAD_${name} ${JSON.stringify(text)}`);
  return Number(text);
};
const list = (text, all, name) => {
  const picked = text ? text.split(",") : all;
  for (const item of picked) if (!all.includes(item)) throw new Error(`BAD_${name} ${item}`);
  if (new Set(picked).size !== picked.length) throw new Error(`DUPLICATE_${name} ${text}`);
  return picked;
};
const model = {};
for (const pair of values.param ?? []) {
  const match = /^([A-Za-z]+)=(\d+(?:\.\d+)?(?:e\d+)?)$/.exec(pair);
  if (!match) throw new Error(`BAD_PARAM ${JSON.stringify(pair)}, expected key=number`);
  if (match[1] in model) throw new Error(`DUPLICATE_PARAM ${match[1]}`);
  model[match[1]] = Number(match[2]);
}
if (!NEIGHBORS.includes(values.neighbor)) throw new Error("BAD_NEIGHBOR");
const large = values.matrix === true;
if (large && !values["allow-large"] && !values["dry-run"]) throw new Error("LARGE_MATRIX needs --allow-large");
const sizes = (values.sizes ?? (large ? "5000,10000,20000" : "200")).split(",").map((size) => whole(size, "SIZE", 1));
if (new Set(sizes).size !== sizes.length) throw new Error(`DUPLICATE_SIZE ${values.sizes}`);
const seeds = whole(values.seeds ?? (large ? 30 : 2), "SEEDS", 1);
if (large && seeds < 30) throw new Error("MATRIX needs at least 30 seeds");
if (!large) Object.assign(model, { controlSkus: 100, ...model });
const plan = {
  modes: list(values.modes, MODES, "MODE"), layouts: list(values.layouts, LAYOUTS, "LAYOUT"),
  faults: list(values.faults, large ? FAULTS : ["CLEAN", "ALL"], "FAULT"),
  sizes, seeds, seed0: whole(values.seed0 ?? 1, "SEED0", 0), neighbor: values.neighbor, model: Object.keys(model).length ? model : undefined,
};
const all = [...cells(plan)];
console.log(BANNER);
console.log(`${large ? "MATRIX" : "SMOKE"}: ${all.length} runs (sizes ${sizes}, ${seeds} seeds, modes ${plan.modes}, faults ${plan.faults}, layouts ${plan.layouts})`);
console.log(`parameters: ${PARAM_LABEL}`);
if (values["dry-run"]) process.exit(0);

const check = selfCheck();
const missed = check.controls.filter((c) => !c.detected).map((c) => c.name);
if (!check.clean || missed.length) { console.error("NEGATIVE CONTROL FAILED", { clean: check.clean, violations: check.violations, missed }); process.exit(4); }
console.log(`negative controls: ${check.controls.length}/${check.controls.length} detected`);

if (values.events) fs.mkdirSync(values.events, { recursive: true });
const out = values.out ? fs.openSync(values.out, "w") : null;
const records = [];
for (const [n, config] of all.entries()) {
  const started = performance.now(); // wall clock: reported apart, never part of a simulated metric
  const { run, record } = runCell(config, { samples: !values["no-samples"] });
  record.wall = { ms: Math.round(performance.now() - started) };
  const label = `${config.mode}-${config.fault}-${config.layout}-${config.size ?? "x"}-${config.seed}`;
  if (out !== null) fs.writeSync(out, JSON.stringify(record) + "\n");
  if (values.events) fs.writeFileSync(join(values.events, `${label}.ndjson`), exportEvents(run, label));
  records.push(record);
  console.log(`${String(n + 1).padStart(5)}/${all.length} ${label} ${record.verdict.ok ? "ok" : "VIOLATION"} wall ${record.wall.ms} ms`);
  if (!record.verdict.ok) {
    console.error(JSON.stringify(record.verdict.violations, null, 2));
    process.exit(3);
  }
}
const summary = aggregate(records);
if (values.summary) fs.writeFileSync(values.summary, JSON.stringify(summary, null, 2));
for (const row of summary.rows) {
  const p = row.p95;
  console.log(`${row.mode} ${row.fault} ${row.layout} ${row.size ?? "-"} ${row.org}: seeds ${row.seeds}, zero(qty) ${p.zeroQtyMs?.median ?? "-"} ms, zero(end) ${p.zeroEndMs?.median ?? "-"} ms, order ${p.orderMs?.median ?? "-"} ms, block ${p.blockMs?.median ?? "-"} ms (median of per-seed p95), drain ${row.drainMs?.median ?? "-"} ms`);
}
