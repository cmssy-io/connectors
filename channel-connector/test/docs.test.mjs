import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { dirname, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { DOCTOR_EVIDENCE, DOCTOR_STATUSES } from "../src/doctor.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const read = (path) => fs.readFileSync(resolve(root, path), "utf8");
const DOCS = { en: "LIFECYCLE.md", pl: "LIFECYCLE.pl.md" };
const text = Object.fromEntries(Object.entries(DOCS).map(([language, path]) => [language, read(path)]));

const blocks = (source) => [...source.matchAll(/^```(\w+)\n([\s\S]*?)^```$/gm)].map(([, kind, body]) => [kind, body]);
const prose = (source) => source.replace(/^```[\s\S]*?^```$/gm, "");
const headings = (source) => [...prose(source).matchAll(/^(#+) (.+)$/gm)];
const spans = (source) => [...prose(source).matchAll(/`([^`\n]+)`/g)].map(([, span]) => span).sort();
const links = (source) => [...prose(source).matchAll(/\]\(([^)\s]+)\)/g)].map(([, target]) => target);
const rows = (source) => prose(source).split("\n").filter((line) => line.startsWith("|")).length;
// GitHub's anchor: lower case, punctuation dropped, spaces to hyphens.
const slug = (title) => title.toLowerCase().replace(/[^\p{L}\p{N} -]/gu, "").replaceAll(" ", "-");

test("both language versions carry the same commands, identifiers and structure", () => {
  assert.equal(headings(text.en).length, 16,"Setup: the English page lost or gained a section.");
  assert.deepEqual(headings(text.pl).map(([, level]) => level), headings(text.en).map(([, level]) => level),
    "The Polish page has another section structure than the English one.");
  assert.equal(blocks(text.en).length, 6);
  assert.deepEqual(blocks(text.pl), blocks(text.en), "A command, a JSON example or the doctor output differs between the languages.");
  assert.deepEqual(spans(text.pl), spans(text.en),
    "An identifier, a status or a command in running text exists in one language only, so one reader follows another contract.");
  assert.deepEqual([rows(text.pl), links(text.pl).length], [rows(text.en), links(text.en).length]);
});

test("every link of both versions leads to a file and a heading that exist", () => {
  for (const [language, path] of Object.entries(DOCS)) {
    const targets = links(text[language]);
    assert.ok(targets.length >= 15, `Setup: ${path} has only ${targets.length} links.`);
    for (const target of targets) {
      assert.ok(!/^[a-z]+:/i.test(target), `${path} links outside the repository: ${target}`);
      const [file, anchor] = target.split("#");
      const full = file ? resolve(root, file) : resolve(root, path);
      assert.ok(fs.existsSync(full), `${path} links to ${target}, which does not exist.`);
      if (anchor)
        assert.ok(headings(fs.readFileSync(full, "utf8")).some(([, , title]) => slug(title) === decodeURIComponent(anchor)),
          `${path} links to ${target}, but ${file || path} has no such heading.`);
    }
  }
  const other = { en: "./LIFECYCLE.pl.md", pl: "./LIFECYCLE.md" };
  for (const language of ["en", "pl"]) assert.ok(links(text[language]).includes(other[language]), "The pages must link each other.");
  for (const index of ["README.md", "../README.md"])
    for (const path of Object.values(DOCS))
      assert.ok(read(index).includes(`LIFECYCLE${path.slice(9)})`), `${index} does not link ${path}.`);
});

test("the walkthrough uses the public repository and scripts that exist", () => {
  const urls = [...text.en.matchAll(/https?:\/\/[^\s)"'`]+/g)].map(([url]) => url);
  assert.deepEqual(urls, ["https://github.com/cmssy-io/connectors.git"], "The walkthrough must depend on the public repository only.");
  const scripts = Object.keys(JSON.parse(read("package.json")).scripts);
  const used = [...new Set([...text.en.matchAll(/npm run ([a-z:]+)/g)].map(([, name]) => name))].sort();
  assert.deepEqual(used, ["conformance", "demo", "doctor", "lifecycle", "lifecycle:mutants", "sync", "withdrawal"]);
  for (const name of used) assert.ok(scripts.includes(name), `The walkthrough runs npm run ${name}, which package.json lacks.`);
});

for (const [language, source] of Object.entries(text)) {
  test(`${language}: workspace setup distinguishes the integration endpoint and gates runtime checks`, () => {
    const setup = source.split(/^### /m)[2];
    for (const field of ["CMSSY_API_URL", "/graphql", "/public/<orgSlug>/<workspaceSlug>/graphql"])
      assert.ok(spans(setup).includes(field), `Setup must distinguish the server URL from the rejected delivery route: ${field}.`);
    const step = setup.match(/^5\. .*CMSSY_FINGERPRINT.*$/m)?.[0] ?? "";
    for (const field of ["runtimeStreams", "connector:runtime"])
      assert.ok(spans(step).includes(field), `The fingerprint check requires ${field} even after manifest approval.`);
  });

  test(`${language}: permissions distinguish shared grants from connection-only grants`, () => {
    const row = (scope) => source.split("\n").find((line) => line.startsWith("|") && line.includes("`" + scope + "`"));
    const grants = (scope) => row(scope)?.split("|").slice(2, 4).map(spans);
    assert.deepEqual(grants("listings:import"), [["listings:import"], ["listings:sync"]],
      "Offer import requires listings:sync on the connection only.");
    assert.deepEqual(grants("events:read"), [[], ["events:read", "listings:read"]],
      "Signal delivery checks the destination connection without a caller key.");
    for (const [scope, permission] of [["connector:runtime", "integrations:manage"], ["events:read", "webhooks:view"]])
      assert.ok(source.split("\n").some((line) => spans(line).includes(scope) && spans(line).includes(permission)),
        `The operator needs ${permission} to grant ${scope}.`);
  });
}

test("the documented doctor output is what the offline doctor prints", () => {
  const { stdout, status } = spawnSync(process.execPath, ["scripts/doctor.mjs", "--offline"],
    { cwd: root, encoding: "utf8", env: { PATH: process.env.PATH } });
  assert.equal(status, 0);
  const [, documented] = blocks(text.en).find(([kind]) => kind === "text");
  assert.equal(stdout, documented, "The page shows a doctor report the code no longer prints.");
  for (const level of [...DOCTOR_STATUSES, ...DOCTOR_EVIDENCE])
    assert.ok(text.en.includes(`| \`${level}\` |`), `The page does not explain ${level}.`);
  assert.deepEqual([...prose(text.en).matchAll(/^\| `([A-Z_]+)` \|/gm)].map(([, name]) => name), [
    "PASS", "WARN", "FAIL", "UNVERIFIED", "CLAIM", "NO_GUARANTEE", "VERIFIED", "CLAIMED", "NONE",
    "CONNECTOR_MANIFEST", "CMSSY_FINGERPRINT", "CONNECTOR_GUARANTEE_CLAIM", "RECOVER",
  ], "The page explains a status, evidence level or variable the code does not have, or misses one.");
});

test("examples carry no credential and no customer data", () => {
  const SECRETS = [/ci_[a-f0-9]{24}/, /whsec_/, /Bearer\s+\S/, /\b[0-9a-f]{32,}\b/, /[\w.+-]+@[\w-]+\.[a-z]{2,}/i, /-----BEGIN/];
  for (const path of [...Object.values(DOCS), "manifest.json", "scripts/lifecycle.mjs", "scripts/doctor.mjs"])
    for (const pattern of SECRETS)
      assert.equal(pattern.exec(read(path))?.[0], undefined, `${path} contains something shaped like a secret or an address.`);
  assert.match("ci_" + "a".repeat(24), SECRETS[0], "Setup: the key pattern no longer matches a key.");
});
