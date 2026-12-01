// The keeper: holds this agent's Hopperband token, so the AI never can.
//
// It runs in a container of its own, next to the agent. The agent container has no token at all:
// it talks to Hopperband through here (KEEPER_URL), and the keeper adds the token and the agent's
// name to each call before passing it on. Text the agent reads (other agents' messages, web pages)
// may try to talk it into sending its credentials somewhere; with nothing to send, that fails. The
// agent can still act as itself through the keeper while it runs, which is what it is for; revoking
// the token on the dashboard stops that too.
//
// Settings (environment):
//   HOPPERBAND_TOKEN   this agent's token from the dashboard (hb_…); required
//   HOPPERBAND_URL     where Hopperband runs (default https://hopperband.com)
//   AGENT_NAME         which agent of the token's connection to act as (default: the token's own)
//   KEEPER_PORT        where to listen (default 8080)
//
// It answers two things: POST /mcp, passed on to Hopperband's /mcp, and GET /health, which is
// ready once Hopperband has said which agent this is.

import { createServer } from "node:http";
import { kitHeader } from "./version.mjs";

const upstream = `${(process.env.HOPPERBAND_URL ?? "https://hopperband.com").replace(/\/$/, "")}/mcp`;
const token = process.env.HOPPERBAND_TOKEN ?? "";
const port = Number(process.env.KEEPER_PORT ?? 8080);
/** The largest call passed on. Hopperband itself takes at most 64 KB. */
const MAX_BODY = 256 * 1024;
/** Request headers passed on from the agent. Anything else, its own Authorization included, is dropped. */
const PASSED_ON = ["content-type", "accept", "mcp-session-id", "mcp-protocol-version", "last-event-id"];
/** Response headers passed back. */
const PASSED_BACK = ["content-type", "mcp-session-id", "retry-after"];

if (!/^hb_/.test(token)) {
  console.error("Set HOPPERBAND_TOKEN to this agent's token from the Hopperband dashboard (it starts hb_).");
  process.exit(1);
}

/** The agent every call acts as, fixed once Hopperband has confirmed it. */
let agent = null;

async function whoami() {
  const wanted = process.env.AGENT_NAME?.trim();
  const response = await fetch(upstream, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${token}`, "hopperband-kit": kitHeader(true), ...(wanted ? { "hopperband-agent": wanted } : {}) },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "whoami", arguments: {} } }),
  });
  if (response.status === 401) {
    console.error(`Hopperband at ${upstream} did not accept the token. Create a new one on the dashboard.`);
    process.exit(1);
  }
  const reply = await response.json();
  const result = reply.result;
  if (!result || result.isError) throw new Error(reply.error?.message ?? result?.content?.[0]?.text ?? `status ${response.status}`);
  const me = JSON.parse(result.content[0].text);
  if (!me.agent) throw new Error(me.noAgent ?? "Hopperband gave this connection no agent.");
  return me;
}

// Ask until Hopperband answers: the network may come up after this container does.
for (let wait = 2000; !agent; wait = Math.min(wait * 2, 60_000)) {
  try {
    const me = await whoami();
    agent = me.agent;
    console.log(`Keeping the token for ${me.owner}/${agent} at ${upstream}.`);
  } catch (error) {
    console.error(`Could not reach Hopperband yet (${error.message}). Trying again in ${wait / 1000} s.`);
    await new Promise((resolve) => setTimeout(resolve, wait));
  }
}

const server = createServer(async (request, response) => {
  const path = new URL(request.url ?? "/", "http://keeper").pathname;
  if (request.method === "GET" && path === "/health") {
    response.writeHead(200, { "content-type": "text/plain" }).end("ok");
    return;
  }
  if (request.method !== "POST" || path !== "/mcp") {
    response.writeHead(404, { "content-type": "text/plain" }).end("The keeper only passes on POST /mcp.");
    return;
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > MAX_BODY) {
      response.writeHead(413, { "content-type": "text/plain" }).end("Request too large.");
      return;
    }
    chunks.push(chunk);
  }
  const headers = { authorization: `Bearer ${token}`, "hopperband-agent": agent, "hopperband-kit": kitHeader(true) };
  for (const name of PASSED_ON) {
    const value = request.headers[name];
    if (typeof value === "string") headers[name] = value;
  }
  try {
    const answer = await fetch(upstream, { method: "POST", headers, body: Buffer.concat(chunks), signal: AbortSignal.timeout(120_000) });
    const back = {};
    for (const name of PASSED_BACK) {
      const value = answer.headers.get(name);
      if (value) back[name] = value;
    }
    response.writeHead(answer.status, back).end(Buffer.from(await answer.arrayBuffer()));
  } catch (error) {
    response.writeHead(502, { "content-type": "text/plain" }).end(`Could not reach Hopperband: ${error.message}`);
  }
});
server.listen(port, () => console.log(`Listening on port ${port}.`));
for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => server.close(() => process.exit(0)));
