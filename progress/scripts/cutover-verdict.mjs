// Verdict for one mutant run, from the TAP output of a focused test run. Pure, so the suite can test it.
// KILLED needs: the same test count as the unmutated baseline, at least one failure, every failure an
// assertion (ERR_ASSERTION), and every failing test one the mutant was aimed at. A crash, a load error or a
// shrunken run is never a kill.
export function parseTap(output) {
  const total = Number(output.match(/^# tests (\d+)$/m)?.[1] ?? -1);
  const pass = Number(output.match(/^# pass (\d+)$/m)?.[1] ?? -1);
  const lines = output.split("\n");
  const tests = [];
  for (const line of lines) {
    const head = line.match(/^(not )?ok \d+ - (.*)$/); // top level only: nested results are indented
    if (head) tests.push({ name: head[2].replace(/ # .*$/, ""), failed: Boolean(head[1]), text: "" });
    else if (tests.length) tests.at(-1).text += `${line}\n`;
  }
  for (const test of tests) test.assertion = test.failed && /^ {2}code: 'ERR_ASSERTION'$/m.test(test.text);
  return { total, pass, tests };
}

// CUTOVER_MUTANTS words select by test key (reboot, drift, ...) or by label fragment. A word that selects nothing
// is an error: a typo or a renamed key must never turn into a sweep that runs zero mutants and passes.
export function selectMutants(mutants, words, keyOf) {
  if (!words.length) return mutants;
  const hit = (word) => mutants.filter(([label, pattern]) => keyOf(pattern) === word || label.includes(word));
  const empty = words.filter((word) => !hit(word).length);
  if (empty.length) throw new Error(`CUTOVER_MUTANTS selects no mutant: ${empty.join(", ")}`);
  return mutants.filter((m) => words.some((word) => hit(word).includes(m)));
}

export function classify(output, { count, names }) {
  const { total, pass, tests } = parseTap(output);
  if (total < 0 || pass < 0) return { verdict: "CRASHED", detail: "no test summary" };
  if (total !== count || tests.length !== count) return { verdict: "CRASHED", detail: `ran ${total} of ${count} tests` };
  const failed = tests.filter((t) => t.failed);
  if (!failed.length) return { verdict: "SURVIVED", detail: "all green" };
  const loose = failed.filter((t) => !t.assertion);
  if (loose.length) return { verdict: "CRASHED", detail: `non-assertion failure: ${loose.map((t) => t.name).join(" | ")}` };
  const stray = failed.filter((t) => !names.includes(t.name));
  if (stray.length) return { verdict: "WRONG_TEST", detail: `killed by an unintended test: ${stray.map((t) => t.name).join(" | ")}` };
  return { verdict: "KILLED", detail: `${failed.length} assertion failure: ${failed.map((t) => t.name).join(" | ")}` };
}
