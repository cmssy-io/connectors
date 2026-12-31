import { fileURLToPath } from "node:url";
import { runDoctor } from "../src/doctor.mjs";
import { describeError, readManifest } from "../src/index.mjs";
import { run } from "./runtime.mjs";

// Read-only. `--offline` uses no key and contacts nothing.
const env = process.env;
const offline = process.argv.includes("--offline");

function print({ ok, checks }) {
  for (const { status, evidence, name, detail } of checks)
    console.log(`${status.padEnd(12)} ${evidence.padEnd(8)} ${name.padEnd(32)} ${detail}`);
  console.log("automatic transfer: never on this report. Cmssy verifies withdrawal evidence itself.");
  if (!ok) process.exitCode = 1;
}

try {
  const manifest = readManifest(env.CONNECTOR_MANIFEST ?? fileURLToPath(new URL("../manifest.json", import.meta.url)));
  const claims = { manifest, guarantee: env.CONNECTOR_GUARANTEE_CLAIM || undefined };
  if (offline) print(await runDoctor(claims));
  else
    await run(env, { readOnly: true }, async (connector, cmssy) =>
      print(await runDoctor({
        ...claims,
        connector,
        execute: typeof cmssy.execute === "function" ? (...query) => cmssy.execute(...query) : undefined,
        fingerprint: env.CMSSY_FINGERPRINT || undefined,
        secrets: [env.CMSSY_TOKEN],
      })));
} catch (error) {
  console.error(describeError(error, [env.CMSSY_TOKEN]));
  process.exitCode = 1;
}
