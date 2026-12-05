// Porter's public entry point. The Google layer: auth and the API
// helpers, the sanitisers, and the pure Gmail helpers. The MCP
// tools that use them come next (docs/plan.md, PR order).
export * from "./core/defenses.ts";
export * from "./core/approver.ts";
export * as auth from "./google/auth.ts";
export * from "./google/sanitize.ts";
export * from "./google/gmail.ts";
export { buildServer, type ServerOptions } from "./server.ts";
