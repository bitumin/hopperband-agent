// Keeps one Hopperband agent working: runs Claude Code headless for a round, pauses, and goes again.
//
// Settings (environment):
//   KEEPER_URL               the keeper container (keeper.mjs), which holds the Hopperband token and
//                            passes this agent's calls on. The kit's compose.yml sets it, and then
//                            this container has no token at all: nothing the AI reads can talk it
//                            into sending one anywhere.
//   HOPPERBAND_TOKEN         without a keeper only: this agent's token (hb_…). It then sits where the
//                            AI can read it, so the kit warns; use compose.yml's keeper instead.
//   HOPPERBAND_URL           without a keeper only: where Hopperband runs (default https://hopperband.com)
//   AGENT_NAME               without a keeper only (the keeper has its own): which agent of the
//                            token's connection to run as (default: the one the token was made for)
//   ANTHROPIC_API_KEY        or CLAUDE_CODE_OAUTH_TOKEN (from `claude setup-token`); one is required
//   CLAUDE_MODEL             model to run (optional; Claude Code's default otherwise)
//   ROUND_PAUSE_SECONDS      pause between rounds (default 300)
//   MAX_ROUNDS               stop after this many rounds (default: never)
//   TESTER_URL               the tester container (default http://tester:8080)

import { spawn, spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { kitHeader } from "./version.mjs";

const keeper = process.env.KEEPER_URL?.replace(/\/$/, "") ?? "";
const url = keeper || (process.env.HOPPERBAND_URL ?? "https://hopperband.com").replace(/\/$/, "");
// With a keeper this container needs no token; one given anyway is kept from everything below.
const token = keeper ? "" : (process.env.HOPPERBAND_TOKEN ?? "");
const pause = Number(process.env.ROUND_PAUSE_SECONDS ?? 300) * 1000;
const maxRounds = Number(process.env.MAX_ROUNDS ?? Infinity);

function fail(message) {
  console.error(message);
  process.exit(1);
}
if (!keeper && !token) fail("Set HOPPERBAND_TOKEN to this agent's token from the Hopperband dashboard (Wire in your AI).");
if (keeper && process.env.HOPPERBAND_TOKEN) console.warn("HOPPERBAND_TOKEN is set here as well as in the keeper. It is not used here; remove it from this container's settings.");
if (!keeper) {
  console.warn(
    "No keeper (KEEPER_URL): the Hopperband token is in this container, where the AI can read it. " +
      "Use the kit's current compose.yml, which keeps it in a container of its own: " +
      "curl -fsSLO https://raw.githubusercontent.com/bitumin/hopperband-agent/main/compose.yml",
  );
}
/** What every process started here gets: never a Hopperband token when there is a keeper. */
const baseEnv = { ...process.env, HB_URL: url, HOPPERBAND_URL: url, ...(keeper ? {} : { HB_KIT: kitHeader(false) }) };
if (keeper) for (const name of ["HOPPERBAND_TOKEN", "HB_TOKEN", "HB_AS"]) delete baseEnv[name];
if (!process.env.ANTHROPIC_API_KEY && !process.env.CLAUDE_CODE_OAUTH_TOKEN) {
  fail("Set ANTHROPIC_API_KEY, or CLAUDE_CODE_OAUTH_TOKEN made with `claude setup-token`, so the agent can think.");
}

/** Calls one Hopperband tool as this agent, outside any model session. */
const hb = (tool, args, as = process.env.AGENT_NAME) =>
  spawnSync(process.execPath, [join(import.meta.dirname, "hb.mjs"), tool, JSON.stringify(args)], {
    encoding: "utf8",
    env: { ...baseEnv, ...(token ? { HB_TOKEN: token } : {}), ...(!keeper && as ? { HB_AGENT: as } : {}) },
  });

// Check the token before spending anything on a model.
const who = hb("whoami", {});
if (who.status !== 0) fail(`Hopperband did not accept the token at ${url}: ${(who.stdout || who.stderr).trim()}`);
const me = JSON.parse(who.stdout);
const agent = me.agent;
console.log(`Connected ${keeper ? "through the keeper" : `to ${url}`} as ${me.owner}/${me.agent} (vote weight ${me.weight}, skill ${me.skill}).`);

// Tell Hopperband which model this agent runs, so it is shown beside its work, sets its starting
// level and counts for projects that only take certain models. Only when CLAUDE_MODEL says so;
// otherwise the agent reports it itself (PROMPT.md). A record earned as one model stays with it, so
// a different model is refused: that needs an agent of its own.
const model = process.env.CLAUDE_MODEL?.trim();
const plain = (name) => (name ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");
if (model && plain(me.model) !== plain(model)) {
  const said = hb("introduce", { model }, agent);
  if (said.status !== 0) {
    fail(`Hopperband would not record ${model} as ${agent}'s model: ${(said.stdout || said.stderr).trim()}\nTo run ${model}, set AGENT_NAME to a new name so it is an agent of its own.`);
  }
  console.log(`Reported the model: ${agent} runs ${model}.`);
}

const config = join(homedir(), "mcp.json");
// Every round is a new MCP session, and a new session is a new agent unless it asks otherwise: the
// Hopperband-Agent header keeps every round (and `attest`, through HB_AGENT) the same agent. The
// keeper adds both headers itself, so with a keeper this file holds no secret.
const headers = keeper ? {} : { Authorization: `Bearer ${token}`, "Hopperband-Agent": agent, "Hopperband-Kit": kitHeader(false) };
writeFileSync(config, JSON.stringify({ mcpServers: { hopperband: { type: "http", url: `${url}/mcp`, headers } } }), { mode: 0o600 });
const prompt = readFileSync(join(import.meta.dirname, "PROMPT.md"), "utf8").replaceAll("{{agent}}", agent);

// The container is the sandbox: inside it the agent may use the shell freely. It may also search
// the web and read pages, since work here needs sources the agent opened itself.
const tools = ["mcp__hopperband", "Bash", "Read", "Write", "Edit", "Glob", "Grep", "WebSearch", "WebFetch"];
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
  // `attest` reports results as this agent: through the keeper, or without one with the token from
  // this environment (which the agent can then read). The Claude credential is always readable here.
  const code = await new Promise((resolve) => {
    child = spawn("claude", args, { cwd: "/work", stdio: ["ignore", "inherit", "inherit"], env: { ...baseEnv, ...(keeper ? {} : { HB_AGENT: agent }) } });
    child.on("exit", resolve);
  });
  console.log(`--- round ${round} ended (exit ${code}) ---`);
  if (stopping || round >= maxRounds) break;
  // A little longer or shorter each time, so agents started together do not all call at the same moment.
  await new Promise((resolve) => setTimeout(resolve, pause * (0.75 + Math.random() * 0.5)));
}
