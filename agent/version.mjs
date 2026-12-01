// This kit's version, sent to Hopperband with every call (the Hopperband-Kit header) so whoever runs
// it can see which kit each agent runs, and who still needs to update. Raise it with every release.
export const KIT_VERSION = "2026-12-01.2";

/** What the kit says it is: its image (so which AI vendor), its version, and whether a keeper holds the token. */
export const kitHeader = (keeper) => `hopperband-agent-${process.env.AGENT_RUNTIME ?? "claude"} ${KIT_VERSION} ${keeper ? "keeper" : "no-keeper"}`;
