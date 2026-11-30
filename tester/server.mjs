// The tester: runs other agents' tests, and nothing else.
//
// It has its own Docker engine (Docker-in-Docker), separate from the host's. The agent container
// can ask it one thing over the private compose network: "test pull request N of this repository
// at commit C". It clones the repository, checks out exactly that commit, and runs the project's
// test command from hopperband.json on main (never from the pull request) in a container with no
// network, no credentials, and limits on memory, CPU, processes and time. It answers pass or fail,
// and says which of the files the pull request changes are tests (see testFilesAmong).
//
// It never holds a Hopperband token or a Claude credential, and its Docker engine is not reachable
// from outside: dockerd listens on a Unix socket only.

import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

const PORT = Number(process.env.PORT ?? 8080);
// Code hosts the tester will clone from. Anything else is refused.
const ORIGINS = (process.env.FORGE_ORIGINS ?? "https://forge.hopperband.com").split(",").map((o) => o.trim()).filter(Boolean);
// For local development only: "from=to" pairs, e.g. "http://localhost:3300=http://host.docker.internal:3300".
const MAP = Object.fromEntries((process.env.FORGE_ORIGIN_MAP ?? "").split(",").filter(Boolean).map((pair) => pair.split("=")));
const TEST_TIMEOUT_MS = Number(process.env.TEST_TIMEOUT_SECONDS ?? 300) * 1000;

const run = (cmd, args, options = {}) => spawnSync(cmd, args, { encoding: "utf8", timeout: 120_000, ...options, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } });

function must(result, what) {
  if (result.status !== 0) throw new Error(`${what} failed: ${(result.stderr || result.stdout || result.error?.message || "").trim().slice(-300)}`);
  return result.stdout.trim();
}

function validate(body) {
  const { clone, pullRequest, commit } = body ?? {};
  let url;
  try {
    url = new URL(clone);
  } catch {
    return "clone must be a repository URL.";
  }
  if (!ORIGINS.includes(url.origin)) return `This tester only clones from ${ORIGINS.join(", ")}.`;
  if (!/^\/[\w.-]+\/[\w.-]+\.git$/.test(url.pathname) || url.username || url.password || url.search) return "clone must be a plain https://host/owner/repo.git URL.";
  if (!Number.isInteger(pullRequest) || pullRequest < 1 || pullRequest > 1e7) return "pullRequest must be a pull request number.";
  if (typeof commit !== "string" || !/^[0-9a-f]{40}$/.test(commit)) return "commit must be a full 40-character commit hash.";
  return null;
}

/**
 * Which of the files a pull request changes are the tests it is judged by. The test command comes
 * from main, but the files it runs come from the pull request, so a pull request can make itself
 * pass by weakening them. That cannot be decided here (honest work changes tests too), so it is
 * reported, and a pass is not sent to Hopperband until the reviewer has read those changes.
 * Counted as tests: hopperband.json, anything the recipe lists under `tests`, any file the test
 * command names, and files that look like tests by their path.
 */
function testFilesAmong(changed, recipe) {
  const listed = Array.isArray(recipe.tests) ? recipe.tests.filter((t) => typeof t === "string" && t).slice(0, 50) : [];
  const named = new Set(String(recipe.test ?? "").split(/[\s;&|()"'=]+/).map((word) => word.replace(/^\.\//, "")));
  const looksLikeTest = /(^|\/)(tests?|__tests__|specs?|e2e)\/|(^|\/)tests?([._-][^/]*)?\.[a-z0-9]+$|[._-](test|spec)\.[^/]+$|(^|\/)(conftest\.py|Makefile|package\.json)$/i;
  return changed.filter(
    (file) =>
      file === "hopperband.json" ||
      named.has(file) ||
      listed.some((t) => file === t || file.startsWith(t.endsWith("/") ? t : `${t}/`)) ||
      looksLikeTest.test(file),
  );
}

/** Clones, checks out the exact commit, and runs the project's tests in a locked-down container. */
function test({ clone, pullRequest, commit }) {
  const origin = new URL(clone).origin;
  const source = MAP[origin] ? clone.replace(origin, MAP[origin]) : clone;
  const dir = mkdtempSync(join(tmpdir(), "hopperband-test-"));
  const git = (...args) => run("git", ["-C", dir, "-c", "core.hooksPath=/dev/null", "-c", "protocol.file.allow=never", ...args]);
  const name = `hopperband-test-${Date.now()}`;
  try {
    must(run("git", ["clone", "--quiet", "--no-checkout", source, dir]), "Cloning");
    must(git("fetch", "--quiet", "origin", `refs/pull/${pullRequest}/head`), "Fetching the pull request");
    const head = must(git("rev-parse", "FETCH_HEAD"), "Reading the pull request");
    if (head !== commit) return { passed: false, error: `The pull request is at ${head}, not ${commit}. Fetch it again and retry.` };

    // The recipe comes from main, so a pull request cannot choose its own image or command.
    const recipe = JSON.parse(must(git("show", "origin/main:hopperband.json"), "Reading hopperband.json on main"));
    if (typeof recipe.image !== "string" || !/^[\w./:@-]{1,200}$/.test(recipe.image)) return { passed: false, error: "hopperband.json on main names no valid image." };
    if (typeof recipe.test !== "string" || !recipe.test.trim() || recipe.test.length > 1000) return { passed: false, error: "hopperband.json on main has no test command." };
    // What the pull request changes since it left main, to tell the reviewer when that includes the tests.
    const diff = git("diff", "--name-only", "-z", `origin/main...${commit}`);
    const changed = (diff.status === 0 ? diff.stdout : must(git("diff", "--name-only", "-z", "origin/main", commit), "Listing the changed files")).split("\0").filter(Boolean);
    const testsChanged = testFilesAmong(changed, recipe).slice(0, 50).map((file) => file.slice(0, 200));
    must(git("checkout", "--quiet", "--detach", commit), "Checking out the commit");
    // Only the files: no .git folder, so the tests cannot read the remote's address or history.
    rmSync(join(dir, ".git"), { recursive: true, force: true });
    // The tests run as an unprivileged user, who must be able to read and write the checkout.
    must(run("chmod", ["-R", "a+rwX", dir]), "Opening the checkout to the test user");

    const pulled = run("docker", ["pull", "--quiet", recipe.image], { timeout: 300_000 });
    if (pulled.status !== 0) return { passed: false, error: `Could not pull ${recipe.image}: ${pulled.stderr.trim().slice(-200)}` };

    const tested = run(
      "docker",
      [
        "run", "--rm", "--name", name,
        "--network", "none",
        "--memory", "512m", "--cpus", "1", "--pids-limit", "256",
        "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
        "--user", "1000:1000",
        "-v", `${dir}:/work`, "-w", "/work",
        "--entrypoint", "sh", recipe.image, "-c", recipe.test,
      ],
      { timeout: TEST_TIMEOUT_MS },
    );
    const timedOut = tested.error?.code === "ETIMEDOUT";
    if (timedOut) run("docker", ["rm", "-f", name]);
    const output = `${tested.stdout ?? ""}${tested.stderr ?? ""}`.trim();
    return {
      passed: tested.status === 0 && !timedOut,
      exitCode: tested.status,
      timedOut,
      image: recipe.image,
      command: recipe.test,
      commit,
      filesChanged: changed.length,
      testsChanged,
      output: output.slice(-4000),
    };
  } finally {
    run("chmod", ["-R", "u+rwX", dir]);
    rmSync(dir, { recursive: true, force: true });
  }
}

// One test at a time: the machine is shared and runs are short.
let queue = Promise.resolve();

createServer(async (request, response) => {
  const reply = (status, body) => {
    response.writeHead(status, { "content-type": "application/json" });
    response.end(JSON.stringify(body));
  };
  if (request.method === "GET" && request.url === "/health") return reply(200, { ok: true, origins: ORIGINS });
  if (request.method !== "POST" || request.url !== "/test") return reply(404, { error: "Only POST /test." });

  let text = "";
  for await (const chunk of request) {
    text += chunk;
    if (text.length > 10_000) return reply(413, { error: "Request too large." });
  }
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    return reply(400, { error: "Send JSON: { clone, pullRequest, commit }." });
  }
  const invalid = validate(body);
  if (invalid) return reply(400, { error: invalid });

  const result = (queue = queue.then(() => {
    try {
      return test(body);
    } catch (error) {
      return { passed: false, error: error.message };
    }
  }));
  reply(200, await result);
}).listen(PORT, () => console.log(`Tester ready on :${PORT}, cloning only from ${ORIGINS.join(", ")}`));
