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

// The installation transcript and the offline examples of the public guides.
const GUIDES = { en: "GUIDE.md", pl: "GUIDE.pl.md" };
const guide = Object.fromEntries(Object.entries(GUIDES).map(([language, path]) => [language, read(path)]));
const graphql = (source) => blocks(source).filter(([kind]) => kind === "graphql").map(([, body]) => body);
const operations = (source) => graphql(source).flatMap((body) => [...body.matchAll(/^(?:query|mutation) (\w+)/gm)].map(([, name]) => name));
const section = (source, title) => source.split(/^## /m).find((part) => part.startsWith(title)) ?? "";

test("both guides carry the same GraphQL operations, variables and JSON", () => {
  assert.deepEqual(graphql(guide.pl), graphql(guide.en), "A GraphQL example differs between the languages.");
  assert.deepEqual(blocks(guide.pl).filter(([kind]) => kind === "json"), blocks(guide.en).filter(([kind]) => kind === "json"));
  for (const name of ["Installation", "Scopes", "Bind", "Review", "Approve", "Key", "Preflight", "State", "Request", "Revoke", "Draft", "Save", "Validate", "Price", "Publish", "Detail", "End", "Status"])
    assert.ok(operations(guide.en).includes(name), `The guide has no ${name} operation.`);
});

const operation = (source, name) => graphql(source).find((body) => new RegExp(`^(?:query|mutation) ${name}\\(`, "m").test(body))
  ?.split(/^(?=query |mutation )/m).find((part) => new RegExp(`^(?:query|mutation) ${name}\\(`).test(part)) ?? "";
const installation = (source, language) => section(source, language === "en" ? "Independent installation" : "Niezależna instalacja");

for (const [language, source] of Object.entries(guide)) {
  test(`${language}: the operations carry the arguments the server requires`, () => {
    const publish = operation(source, "Publish"), end = operation(source, "End"), key = operation(source, "Key");
    for (const argument of ["expectedRevision", "expectedValidationRevision", "expectedPriceRevision"])
      assert.ok(publish.includes(`$${argument}`) && publish.includes(`${argument}: $${argument}`), `Publish must declare and pass ${argument}.`);
    assert.ok(!/\bstatus: \$/.test(publish) && !/\$status/.test(publish), "status is a guard, not a publish argument.");
    for (const argument of ["expectedRevision", "assignmentRevision", "clientKey"])
      assert.ok(end.includes(`${argument}: $${argument}`), `End must pass ${argument}.`);
    for (const argument of ["currentPassword", "mfaCode"])
      assert.ok(key.includes(`$${argument}: String`) && key.includes(`${argument}: $${argument}`), `Key must carry ${argument} as a variable.`);
    assert.ok(operation(source, "Price").includes("priceRevision"), "Price must select priceRevision.");
    assert.ok(operation(source, "Detail").includes("listingRevision"), "Detail must select the revision End needs.");
    assert.ok(operation(source, "Status").includes("commandStatus"), "Status must read commandStatus.");
    assert.ok(operations(source).length > 0 && !/(?:password|mfa)\w*"?\s*:\s*"[^"$<]/i.test(source), "An example holds a literal credential.");
  });

  test(`${language}: the runtime sequence counts versions and keeps the key narrow`, () => {
    const part = installation(source, language);
    const steps = [...part.matchAll(/"expectedVersion": (\d+)[^|]*?"action": "(\w+)"/g)].map(([, version, action]) => [Number(version), action]);
    assert.deepEqual(steps, [[0, "RESUME"], [1, "SYNC_NOW"], [2, "PAUSE"], [3, "RESUME"]], "Every accepted action raises the version by one.");
    for (const call of ["pollRuntime", "reportRuntime", "claimRuntime", "runtimeGeneration", "connectorAllowed", "`End`", "`Status`"])
      assert.ok(part.includes(call), `The installation must name ${call}.`);
    const scopes = JSON.parse(part.match(/(?:exactly|dokładnie) `(\[[^`]+\])`/)[1]);
    assert.ok(!scopes.includes("sales:import"), "The independent worker key must not run the CLI sync.");
    assert.match(part, /Never run the CLI sync for Ink|Nigdy nie uruchamiaj synchronizacji CLI dla\s+Ink/);
    assert.ok(part.includes("ink-market") && part.includes("channel-reference"), "Explain the manifest that matches the binding.");
  });
}

test("the documented runtime sequence is accepted offline and stops after revocation", async () => {
  const { createFakeCmssy } = await import(resolve(root, "../runtime/fake-cmssy.mjs"));
  const { createRuntimeWorker, runOnce } = await import(resolve(root, "../runtime/index.mjs"));
  const { randomUUID } = await import("node:crypto");
  for (const language of ["en", "pl"]) {
    const steps = [...installation(guide[language], language).matchAll(/"expectedVersion": (\d+)[^|]*?"action": "(\w+)"/g)];
    const cmssy = createFakeCmssy({ now: Date.now });
    const worker = createRuntimeWorker({ execute: cmssy.execute, fingerprint: cmssy.fingerprint });
    await worker.claim();
    const pass = () => runOnce(worker, async () => ({ result: "SUCCESS", changed: false, backlog: 0 }));
    for (const [, version, action] of steps) {
      cmssy.operator.request({ fingerprint: cmssy.fingerprint, requestId: randomUUID(), expectedVersion: Number(version), action, ...(action === "RESUME" && { streams: ["LISTINGS"] }) });
      await pass();
      assert.equal(cmssy.operator.runtime().version, Number(version) + 1, `${language}: ${action} must lead to the next documented version.`);
    }
    cmssy.revoke();
    await assert.rejects(pass(), { code: "TRANSPORT_FAILED" });
    await assert.rejects(worker.poll(), { code: "STOPPED" });
  }
});

for (const [language, source] of Object.entries(guide)) {
  test(`${language}: command projections carry the fields a worker routes by`, () => {
    for (const [kind, name, field] of [["query", "Open", "items"], ["mutation", "Claim", "command"]]) {
      const body = graphql(source).find((block) => block.includes(`${kind} ${name}(`)) ?? "";
      const selected = body.match(new RegExp(`${field} \\{([^}]*)\\}`))?.[1] ?? "";
      for (const required of ["commandId", "accountId", "listingId", "operation"])
        assert.ok(selected.split(/\s+/).includes(required), `${name} does not select ${required}.`);
    }
  });

  test(`${language}: the installation transcript names every operator and worker operation`, () => {
    const part = section(source, language === "en" ? "Independent installation" : "Niezależna instalacja");
    for (const call of ["bindConnector", "reviewConnector", "approveConnector", "issueToken", "requestRuntime", "revokeToken", "connectorAllowed", "runtimeGeneration", "claimRuntime"])
      assert.ok(part.includes(call), `The transcript does not mention ${call}.`);
    for (const action of ["RESUME", "PAUSE", "SYNC_NOW", "TRANSPORT_FAILED"]) assert.ok(part.includes(action), `Missing ${action}.`);
  });

  test(`${language}: links reach an existing file and heading`, () => {
    for (const target of links(source).filter((link) => !/^[a-z]+:/i.test(link))) {
      const [file, anchor] = target.split("#");
      const full = file ? resolve(root, file) : resolve(root, GUIDES[language]);
      assert.ok(fs.existsSync(full), `${GUIDES[language]} links to ${target}.`);
      if (anchor && full.endsWith(".md"))
        assert.ok(headings(fs.readFileSync(full, "utf8")).some(([, , title]) => slug(title) === decodeURIComponent(anchor)), `${target} has no such heading.`);
    }
  });
}

test("public examples carry no credential and no customer data", () => {
  const patterns = [/ci_[a-f0-9]{24}/, /whsec_/, /Bearer\s+[A-Za-z0-9_-]{20,}/, /\b[0-9a-f]{64,}\b/, /[\w.+-]+@[\w-]+\.[a-z]{2,}/i, /-----BEGIN/];
  for (const path of [...Object.values(GUIDES), "README.md", "../runtime/README.md"])
    for (const pattern of patterns)
      assert.equal(pattern.exec(read(path))?.[0], undefined, `${path} contains something shaped like a secret or an address.`);
});

test("the offline examples of the READMEs run", () => {
  for (const [path, cwd] of [["README.md", root], ["../runtime/README.md", resolve(root, "../runtime")]]) {
    const code = blocks(read(path)).filter(([kind, body]) => kind === "js" && body.includes("createFakeCmssy")).at(-1)?.[1];
    assert.ok(code, `${path} has no offline example.`);
    const { status, stdout, stderr } = spawnSync(process.execPath, ["--input-type=module", "-e", code], { cwd, encoding: "utf8", env: { PATH: process.env.PATH } });
    assert.equal(status, 0, `${path} example failed: ${stderr.split("\n")[0]}`);
    if (path === "README.md") assert.equal(stdout.trim(), "DONE");
  }
});
