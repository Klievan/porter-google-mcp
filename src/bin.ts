#!/usr/bin/env node
// `npx porter-google-mcp`: one server over stdio, which is one session.
// stdout carries the protocol, so anything else goes to stderr.
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { buildServer } from "./server.ts";

await buildServer().connect(new StdioServerTransport());
console.error("porter-google-mcp: ready on stdio (read-only tools)");
