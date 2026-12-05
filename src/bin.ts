#!/usr/bin/env node
// No arguments: the MCP server on stdio, which is how a client starts it.
// Anything else is a command (setup, add, list); see src/cli.ts.
if (process.argv.length > 2) {
  const { runCli } = await import("./cli.ts");
  process.exit(await runCli(process.argv.slice(2)));
}
const { StdioServerTransport } = await import("@modelcontextprotocol/sdk/server/stdio.js");
const { buildServer } = await import("./server.ts");
await buildServer().connect(new StdioServerTransport());
console.error("porter-google-mcp: ready on stdio (read-only tools)");
