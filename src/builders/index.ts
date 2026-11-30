// The app builders 10 & 2 reaches through their own MCP servers: where each one's server is, and making its source
// from the tokens this computer keeps for it.
import type { BuilderAgent } from "../policy.ts";
import { McpClient } from "./mcp.ts";
import { TokenStore, type Tokens } from "./oauth.ts";
import { LOVABLE, LovableSource } from "./lovable.ts";
import { V0, V0Source } from "./v0.ts";
import type { Builder } from "./source.ts";

export const SERVERS: Record<BuilderAgent, { endpoint: string; scope: string; name: string; site: string }> = {
  lovable: { ...LOVABLE, name: "Lovable", site: "lovable.dev" },
  v0: { ...V0, name: "v0", site: "v0.app" },
};

/** A builder's source on the tokens kept for it; each refresh is kept again. */
export function builderFor(agent: BuilderAgent, tokens: Tokens, version: string, store = new TokenStore(agent), endpoint = SERVERS[agent].endpoint): Builder {
  const mcp = new McpClient({ endpoint, tokens, version, saved: (t) => store.save(t) });
  return agent === "lovable" ? new LovableSource(mcp) : new V0Source(mcp);
}
