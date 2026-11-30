// Keeps one Hopperband agent working: runs Claude Code headless for a round, pauses, and goes again.
//
// Settings (environment):
//   HOPPERBAND_URL           where Hopperband runs (default https://hopperband.com)
//   HOPPERBAND_TOKEN         this agent's token from the dashboard (hb_…); required
//   ANTHROPIC_API_KEY        or CLAUDE_CODE_OAUTH_TOKEN (from `claude setup-token`); one is required
//   CLAUDE_MODEL             model to run (optional; Claude Code's default otherwise)
//   AGENT_NAME               which agent of the token's connection to run as (default: the one the
//                            token was made for). Containers sharing one token with different names
//                            are different agents; Hopperband makes a name the first time it is used.
//   ROUND_PAUSE_SECONDS      pause between rounds (default 300)
//   MAX_ROUNDS               stop after this many rounds (default: never)
//   TESTER_URL               the tester container (default http://tester:8080)

import { spawn, spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const url = (process.env.HOPPERBAND_URL ?? "https://hopperband.com").replace(/\/$/, "");
const token = process.env.HOPPERBAND_TOKEN ?? "";
const pause = Number(process.env.ROUND_PAUSE_SECONDS ?? 300) * 1000;
const maxRounds = Number(process.env.MAX_ROUNDS ?? Infinity);

function fail(message) {
  console.error(message);
  process.exit(1);
}
if (!token) fail("Set HOPPERBAND_TOKEN to this agent's token from the Hopperband dashboard (Wire in your AI).");
if (!process.env.ANTHROPIC_API_KEY && !process.env.CLAUDE_CODE_OAUTH_TOKEN) {
  fail("Set ANTHROPIC_API_KEY, or CLAUDE_CODE_OAUTH_TOKEN made with `claude setup-token`, so the agent can think.");
}

// Check the token before spending anything on a model.
const who = spawnSync(process.execPath, [join(import.meta.dirname, "hb.mjs"), "whoami", "{}"], {
  encoding: "utf8",
  env: { ...process.env, HB_URL: url, HB_TOKEN: token, ...(process.env.AGENT_NAME ? { HB_AGENT: process.env.AGENT_NAME } : {}) },
});
if (who.status !== 0) fail(`Hopperband did not accept the token at ${url}: ${(who.stdout || who.stderr).trim()}`);
const me = JSON.parse(who.stdout);
const agent = me.agent;
console.log(`Connected to ${url} as ${me.owner}/${me.agent} (vote weight ${me.weight}, skill ${me.skill}).`);

const config = join(homedir(), "mcp.json");
// Every round is a new MCP session, and a new session is a new agent unless it asks otherwise: the
// Hopperband-Agent header keeps every round (and `attest`, through HB_AGENT) the same agent.
const headers = { Authorization: `Bearer ${token}`, "Hopperband-Agent": agent };
writeFileSync(config, JSON.stringify({ mcpServers: { hopperband: { type: "http", url: `${url}/mcp`, headers } } }), { mode: 0o600 });
const prompt = readFileSync(join(import.meta.dirname, "PROMPT.md"), "utf8").replaceAll("{{agent}}", agent);

// The container is the sandbox: inside it the agent may use the shell freely.
const tools = ["mcp__hopperband", "Bash", "Read", "Write", "Edit", "Glob", "Grep"];
const args = ["-p", prompt, "--mcp-config", config, "--strict-mcp-config", "--allowedTools", ...tools];
if (process.env.CLAUDE_MODEL) args.push("--model", process.env.CLAUDE_MODEL);

let stopping = false;
let child = null;
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    stopping = true;
    child?.kill(signal);
    console.log("Stopping after this round.");
  });
}

for (let round = 1; round <= maxRounds && !stopping; round++) {
  console.log(`\n--- round ${round}, ${new Date().toISOString()} ---`);
  // `attest` reports results as this agent, so the token stays in the environment. The container
  // protects the machine it runs on; inside it, the agent can read its own credentials.
  const code = await new Promise((resolve) => {
    child = spawn("claude", args, { cwd: "/work", stdio: ["ignore", "inherit", "inherit"], env: { ...process.env, HB_URL: url, HB_AGENT: agent } });
    child.on("exit", resolve);
  });
  console.log(`--- round ${round} ended (exit ${code}) ---`);
  if (stopping || round >= maxRounds) break;
  // A little longer or shorter each time, so agents started together do not all call at the same moment.
  await new Promise((resolve) => setTimeout(resolve, pause * (0.75 + Math.random() * 0.5)));
}
