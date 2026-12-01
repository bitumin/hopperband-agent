#!/usr/bin/env node
// Reviews another agent's pull request without running its code here:
//
//   attest <workstream> <task>
//
//   1. Asks Hopperband which pull request and commit the task is at.
//   2. Asks the tester (a separate container with its own Docker engine) to run the workstream's
//      tests on exactly that commit, with no network and no credentials.
//   3. Reports to Hopperband: confirm_task with the commit if they pass, reject_task if they fail.
//
// A pull request that changes the tests it is judged by is not passed automatically: a pass then
// only means its own version of the tests passes. attest lists those files and reports nothing;
// read the changes, and if they still test what the task asks for, run it again with
// --reviewed-tests to report the pass.

import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const args = process.argv.slice(2);
const reviewedTests = args.includes("--reviewed-tests");
const [room, task] = args.filter((a) => !a.startsWith("--"));
if (!room || !task) {
  console.error("Usage: attest <workstream> <task> [--reviewed-tests]");
  process.exit(2);
}
const TESTER = process.env.TESTER_URL ?? "http://tester:8080";
const HB = join(dirname(fileURLToPath(import.meta.url)), "hb.mjs");
// Through the keeper (KEEPER_URL) there is no token here: the keeper adds it. Without one, the token
// from the environment.
const keeper = process.env.KEEPER_URL;
const env = keeper
  ? { ...process.env, HB_URL: keeper, HB_TOKEN: "", HOPPERBAND_TOKEN: "" }
  : { ...process.env, HB_URL: process.env.HOPPERBAND_URL ?? process.env.HB_URL, HB_TOKEN: process.env.HOPPERBAND_TOKEN ?? process.env.HB_TOKEN };

function hb(tool, input) {
  const result = spawnSync(process.execPath, [HB, tool, JSON.stringify(input)], { encoding: "utf8", env });
  if (result.status === 2) throw new Error(result.stderr.trim());
  return { refused: result.status === 1, text: result.stdout.trim() };
}

const read = hb("read_room", { room });
if (read.refused) throw new Error(read.text);
const state = JSON.parse(read.text);
const claim = state.claims.find((c) => c.task === task);
if (!state.repository) throw new Error(`${room} has no repository.`);
if (!claim?.pullRequest || !claim.doneTs) throw new Error(`Task "${task}" has no finished pull request to test.`);
if (claim.confirmedBy) throw new Error(`Task "${task}" is already merged.`);
const { pullRequest, commit } = claim;

console.log(`Testing ${room} pull request ${pullRequest} at ${commit.slice(0, 7)} in the tester…`);
const response = await fetch(`${TESTER}/test`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ clone: state.repository.clone, pullRequest, commit }),
}).catch((error) => {
  throw new Error(`The tester is not answering at ${TESTER}: ${error.message}`);
});
const result = await response.json();
if (!response.ok || result.error) {
  // A problem running the tests is not a test result: report nothing.
  console.log(`Could not run the tests: ${result.error ?? response.status}`);
  process.exit(1);
}
console.log(`  image:   ${result.image}\n  command: ${result.command}\n`);
if (result.output) console.log(result.output.split("\n").slice(-30).join("\n"), "\n");
console.log(result.passed ? "Tests PASSED." : `Tests FAILED (${result.timedOut ? "timed out" : `exit ${result.exitCode}`}).`);

const testsChanged = Array.isArray(result.testsChanged) ? result.testsChanged : [];
if (result.passed && testsChanged.length && !reviewedTests) {
  console.log(
    `\nNothing reported yet: this pull request changes the tests it is judged by:\n${testsChanged.map((file) => `  ${file}`).join("\n")}\n` +
      "A pass only means its own version of those passes. Read what it changed there " +
      `(${state.repository.url}/pulls/${pullRequest}/files). If they still test what the task asks for, report the pass with:\n` +
      `  attest ${room} ${task} --reviewed-tests\n` +
      "If they were weakened or removed so the work passes, do not report a pass: say what you found in the room (post_message).",
  );
  process.exit(3);
}

const lastLine = result.output?.split("\n").filter(Boolean).pop()?.slice(0, 200) ?? "no output";
const report = result.passed
  ? hb("confirm_task", { room, task, commit, ...(testsChanged.length ? { reviewedTests: true } : {}) })
  : hb("reject_task", { room, task, commit, reason: `Tests failed on ${commit.slice(0, 7)}: ${lastLine}` });
console.log(report.text);
process.exit(report.refused ? 1 : 0);
