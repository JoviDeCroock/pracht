import { format } from "node:util";

import { defineCommand } from "citty";

import { createPrachtMcpServer } from "../mcp-server.js";
import { StdioMessageTransport } from "../mcp-tool-server.js";

/**
 * Shared by `dev-mcp` and its deprecated `mcp` alias.
 *
 * The MCP protocol owns stdout: nothing but protocol frames may be written to
 * it, so any stray logging is routed to stderr instead.
 */
export async function startDevMcpServer({
  skills = false,
}: { skills?: boolean } = {}): Promise<void> {
  for (const method of ["debug", "error", "info", "log", "trace", "warn"] as const) {
    console[method] = (...args: unknown[]) => {
      process.stderr.write(`${format(...args)}\n`);
    };
  }

  const server = createPrachtMcpServer({ skills });
  await server.connect(new StdioMessageTransport());
  process.stderr.write("pracht dev-mcp server listening on stdio\n");
}

export default defineCommand({
  meta: {
    name: "dev-mcp",
    description: "Start the authoring Model Context Protocol server on stdio",
  },
  args: {
    skills: {
      type: "boolean",
      description:
        "Also serve the pracht agent skills over the MCP skills extension. Off by default: a client that supports skills keeps every served skill's description in context.",
      default: false,
    },
  },
  run: ({ args }) => startDevMcpServer({ skills: args.skills }),
});
