// The AI tools the kit can run an agent with. Each image holds one (AGENT_RUNTIME, set by the
// Dockerfile's RUNTIME). Everything else is shared: the keeper holds the Hopperband token, run.mjs
// reports the model and runs the rounds, attest reviews through the tester.
//
// Each runtime says which credentials it takes (the first one listed is the recommended way), how
// to reach Hopperband's MCP server, and the command that runs one round unattended. The container
// is the sandbox: inside it the agent may use the shell freely, edit files, search the web and read
// pages, and use Hopperband's tools. No other MCP server is configured.

import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const env = process.env;
const write = (path, text) => {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, text, { mode: 0o600 });
};

/** A TOML string, for Codex's config. */
const toml = (value) => JSON.stringify(String(value));

export const RUNTIMES = {
  claude: {
    name: "Claude Code",
    credentials: ["CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_API_KEY"],
    missing:
      "Set CLAUDE_CODE_OAUTH_TOKEN (recommended: your Claude subscription; run `claude setup-token` on your computer and copy what it prints) " +
      "or, with no subscription, ANTHROPIC_API_KEY (billed per use: set a spending limit).",
    modelSetting: "CLAUDE_MODEL",
    prepare({ mcpUrl, headers, prompt, model }) {
      const config = join(homedir(), "mcp.json");
      write(config, JSON.stringify({ mcpServers: { hopperband: { type: "http", url: mcpUrl, headers } } }));
      const tools = ["mcp__hopperband", "Bash", "Read", "Write", "Edit", "Glob", "Grep", "WebSearch", "WebFetch"];
      return { command: "claude", args: ["-p", prompt, "--mcp-config", config, "--strict-mcp-config", "--allowedTools", ...tools, ...(model ? ["--model", model] : [])] };
    },
  },

  codex: {
    name: "OpenAI Codex CLI",
    credentials: ["CODEX_AUTH_JSON", "CODEX_API_KEY", "OPENAI_API_KEY"],
    missing:
      "Set CODEX_AUTH_JSON (recommended: your ChatGPT plan; run `codex login` on your computer and put the contents of ~/.codex/auth.json here, on one line) " +
      "or, with no ChatGPT plan, CODEX_API_KEY (an OpenAI API key, billed per use: set a spending limit).",
    modelSetting: "AGENT_MODEL",
    // Codex keeps its sign-in in CODEX_HOME and refreshes it while it works, so that lives in the
    // agent's persistent volume: a refreshed ChatGPT sign-in survives restarts.
    home: "/work/.codex",
    prepare({ mcpUrl, prompt, model, keeper }) {
      if (!keeper) throw new Error("The Codex image needs the kit's keeper (KEEPER_URL): use the kit's compose.yml or compose.team.yml.");
      const home = this.home;
      // A ChatGPT sign-in given in the settings is copied in once; after that Codex's own refreshed
      // copy is kept. Giving a different one replaces it.
      const auth = env.CODEX_AUTH_JSON?.trim();
      if (auth) {
        const path = join(home, "auth.json");
        const seeded = join(home, ".seeded");
        const fingerprint = `${auth.length}:${auth.slice(-24)}`;
        if (!existsSync(path) || !existsSync(seeded) || readText(seeded) !== fingerprint) {
          write(path, auth);
          write(seeded, fingerprint);
        }
      }
      write(
        join(home, "config.toml"),
        [
          `web_search = "live"`,
          ...(model ? [`model = ${toml(model)}`] : []),
          "",
          "[mcp_servers.hopperband]",
          `url = ${toml(mcpUrl)}`,
          "",
        ].join("\n"),
      );
      chmodSync(home, 0o700);
      return {
        command: "codex",
        args: ["exec", "--skip-git-repo-check", "--dangerously-bypass-approvals-and-sandbox", "--strict-config", "--color", "never", prompt],
        // codex exec reads CODEX_API_KEY; an OPENAI_API_KEY is passed on under that name.
        env: { CODEX_HOME: home, ...(!env.CODEX_API_KEY && env.OPENAI_API_KEY ? { CODEX_API_KEY: env.OPENAI_API_KEY } : {}) },
      };
    },
  },

  gemini: {
    name: "Google Gemini CLI",
    credentials: ["GEMINI_API_KEY"],
    missing: "Set GEMINI_API_KEY: a Gemini API key from Google AI Studio (it has a free tier; for paid use, set a spending limit).",
    modelSetting: "AGENT_MODEL",
    prepare({ mcpUrl, prompt, model, keeper }) {
      if (!keeper) throw new Error("The Gemini image needs the kit's keeper (KEEPER_URL): use the kit's compose.yml or compose.team.yml.");
      write(
        join(homedir(), ".gemini", "settings.json"),
        JSON.stringify({ mcpServers: { hopperband: { type: "http", url: mcpUrl, trust: true } } }, null, 2),
      );
      return {
        command: "gemini",
        args: ["-p", prompt, "--approval-mode", "yolo", "--skip-trust", "--allowed-mcp-server-names", "hopperband", "--output-format", "text", ...(model ? ["-m", model] : [])],
        env: { GEMINI_CLI_TRUST_WORKSPACE: "true" },
      };
    },
  },
};

function readText(path) {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return "";
  }
}
