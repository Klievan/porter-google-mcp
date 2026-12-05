#!/usr/bin/env node
// No arguments: the MCP server on stdio, which is how a client starts it.
// Anything else is a command (setup, add, list); see src/cli.ts.
if (process.argv.length > 2) {
  const { runCli } = await import("./cli.ts");
  process.exit(await runCli(process.argv.slice(2)));
}
const { StdioServerTransport } = await import("@modelcontextprotocol/sdk/server/stdio.js");
const { buildServer } = await import("./server.ts");
const { approverFromEnv } = await import("./core/approver.ts");
const approver = approverFromEnv(); // throws on a bad value: never a silent fallback
if (approver?.name === "allow") {
  console.error("porter-google-mcp: WARNING: PORTER_APPROVER=allow, every write runs without asking anyone");
}
await buildServer({ approver }).connect(new StdioServerTransport());
console.error(`porter-google-mcp: ready on stdio (${approver ? `writes on, ${approver.name} approver` : "read-only tools"})`);
