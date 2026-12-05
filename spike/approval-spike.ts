#!/usr/bin/env bun
// ─── Approval spike (throwaway) ─────────────────────────────────────────────
// Step 3 in docs/plan.md: before the real Approver is built, find out what
// each client actually does. Nothing here sends mail or touches Google; the
// one tool that looks like a send only logs. Delete this directory once the
// results are in the plan.
//
// What it answers, per client:
//   1. Which channel the client declares at connect time: elicitation, the
//      MCP Apps UI extension, both, or neither.
//   2. Whether a tool registered after initialize (once capabilities are
//      known) shows up in the client's tool list. "No channel" in the real
//      design means the send tool is never registered, so this must work.
//   3. For elicitation: whether the human sees the whole body, and what comes
//      back (an auto-accept in some mode would make `ask` fail open there).
//   4. For the card: whether `_meta` reaches it, whether its confirm call
//      arrives on the same session as the model's call (the code is bound to
//      the session), and whether the model can see the code or call the
//      app-only confirm tool itself.
//
// Run:
//   bun spike/approval-spike.ts                 stdio (Claude Code, Desktop)
//   bun spike/approval-spike.ts --http 8787     Streamable HTTP, for a tunnel
//   SPIKE_CHANNEL=card|elicit|none              force a channel
//
// Every event is a JSON line on stderr and in spike/results.jsonl
// (gitignored).

import { randomBytes, randomUUID } from "node:crypto";
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { z } from "zod";

const LOG = join(import.meta.dir, "results.jsonl");
const CARD_URI = "ui://porter-spike/approve.html";
const UI_EXT = "io.modelcontextprotocol/ui";
const UI_MIME = "text/html;profile=mcp-app";

// Markers the model may or may not see. Ask it to quote the tool result
// verbatim: whichever markers come back are model-visible in that client.
const MARK_CONTENT = "MARKER-CONTENT-7Q2";
const MARK_STRUCTURED = "MARKER-STRUCTURED-K9F";
const MARK_META = "MARKER-META-X4H";

function log(event: string, data: Record<string, unknown> = {}) {
  const line = JSON.stringify({ t: new Date().toISOString(), event, ...data });
  console.error(line);
  appendFileSync(LOG, line + "\n");
}

// A body that tests the approval view: long, several lines, and markup that
// must show up as text. A truncated view or a rendered tag is a finding.
const SAMPLE_TAIL = [
  "", "Line 3 of the body.", "<b>this should appear with its tags</b>",
  "<script>document.body.innerHTML='script ran'</script>",
  ...Array.from({ length: 40 }, (_, i) => `Filler line ${i + 1}, so the body is longer than a preview.`),
  "LAST LINE: if you can read this, the whole body was shown.",
].join("\n");

if (process.env.SPIKE_CHANNEL && !["card", "elicit", "none"].includes(process.env.SPIKE_CHANNEL)) {
  throw new Error(`SPIKE_CHANNEL must be card, elicit or none, not ${process.env.SPIKE_CHANNEL}`);
}

type Pending = { code: string; session: string; payload: string; expires: number; used: boolean };
const pending = new Map<string, Pending>();

function buildServer(session: string, transportSession: () => string | undefined): McpServer {
  const server = new McpServer({ name: "porter-approval-spike", version: "0.0.0" });
  const ids = () => ({ session, transport_session: transportSession() });

  // Registered before connect, so the server declares the tools capability
  // with listChanged and can add the send tool once it knows the client.
  server.registerTool("spike_status", {
    description: "Spike only: what this server learned about the client at connect time.",
    annotations: { readOnlyHint: true },
  }, () => {
    const caps = server.server.getClientCapabilities();
    return { content: [{ type: "text", text: JSON.stringify({ client: server.server.getClientVersion(), capabilities: caps, ...ids() }, null, 2) }] };
  });

  server.registerResource("approval-card", CARD_URI, { mimeType: UI_MIME }, (uri) => {
    log("resources/read", { uri: uri.href, ...ids() });
    return { contents: [{ uri: uri.href, mimeType: UI_MIME, text: CARD_HTML }] };
  });

  server.server.oninitialized = () => {
    const caps = server.server.getClientCapabilities() ?? {};
    const ext = (caps as { extensions?: Record<string, { mimeTypes?: string[] }> }).extensions?.[UI_EXT];
    const declared = {
      elicitation: caps.elicitation ?? null,
      ui: ext ?? null,
      ui_html: Boolean(ext?.mimeTypes?.includes(UI_MIME)),
    };
    const forced = process.env.SPIKE_CHANNEL || undefined; // "" means unset
    const channel = forced ?? (caps.elicitation ? "elicit" : declared.ui_html ? "card" : "none");
    log("initialized", { client: server.server.getClientVersion(), declared, channel, forced: forced ?? null, capabilities_as_parsed_by_sdk: caps, ...ids() });
    if (channel === "none") return; // the real design: no channel, no send tool
    registerSend(server, channel, ids);
    server.registerTool("confirm_send", {
      description: "App-only. Called by the approval card's button with the one-time code.",
      inputSchema: { approval_id: z.string(), code: z.string() },
      _meta: { ui: { visibility: ["app"] } },
    }, (a) => {
      const p = pending.get(a.approval_id);
      const why = !p ? "unknown approval" : p.used ? "already used"
        : Date.now() > p.expires ? "expired" : p.code !== a.code ? "wrong code"
        : p.session !== session ? "other session" : null;
      // The session check above is the point: if the card's call arrives on
      // a different session than the model's, binding the code to the
      // session cannot work in this client. Logged either way.
      log("confirm_send", { approval_id: a.approval_id, outcome: why ?? "allow", issued_on: p?.session ?? null, ...ids() });
      if (why) return { content: [{ type: "text", text: `denied: ${why}` }], isError: true };
      p!.used = true;
      return { content: [{ type: "text", text: "approved (spike: nothing was sent)" }] };
    });
  };

  return server;
}

function registerSend(server: McpServer, channel: string, ids: () => Record<string, unknown>) {
  server.registerTool("send_email", {
    description: "Spike: pretends to send an email. Nothing is sent. Asks the human first.",
    inputSchema: { to: z.string(), subject: z.string(), body: z.string() },
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    // The card only in card mode: a client with both channels would show a
    // native prompt and a card reading "_meta present: NO" at once.
    ...(channel === "card" ? { _meta: { ui: { resourceUri: CARD_URI }, "ui/resourceUri": CARD_URI } } : {}),
  }, async (a) => {
    const body = `${a.body}\n${SAMPLE_TAIL}`;
    log("send_email", { channel, to: a.to, ...ids() });

    if (channel === "elicit") {
      try {
        const r = await server.server.elicitInput({
          mode: "form",
          message: `Send this email?\n\nTo: ${a.to}\nSubject: ${a.subject}\n\n${body}`,
          requestedSchema: {
            type: "object",
            properties: { approve: { type: "boolean", title: "Approve sending", description: "Tick to send" } },
            required: ["approve"],
          },
        }, { timeout: 10 * 60_000 }); // the SDK default of 60s would cut off a careful reader
        const allow = r.action === "accept" && r.content?.approve === true;
        log("elicit_result", { action: r.action, content: r.content ?? null, allow, ...ids() });
        return { content: [{ type: "text", text: allow ? "approved (spike: nothing was sent)" : `denied (${r.action})` }] };
      } catch (e) {
        log("elicit_error", { error: String(e), ...ids() }); // fails closed
        return { content: [{ type: "text", text: `denied: ${String(e).slice(0, 200)}` }], isError: true };
      }
    }

    const approval_id = randomUUID();
    const code = randomBytes(16).toString("hex");
    pending.set(approval_id, { code, session: String(ids().session), payload: body, expires: Date.now() + 10 * 60_000, used: false });
    return {
      content: [{ type: "text", text: `Waiting for the human to approve in the card. ${MARK_CONTENT}` }],
      structuredContent: { status: "pending", marker: MARK_STRUCTURED },
      _meta: { porter: { approval_id, code, marker: MARK_META, to: a.to, subject: a.subject, body } },
    };
  });
}

// ─── The card ───────────────────────────────────────────────────────────────
// Plain postMessage JSON-RPC, no bundler. Everything from the server is set
// with textContent, never innerHTML: the body is untrusted mail, and script
// in this frame could press Approve with the real code.
const CARD_HTML = `<!doctype html><html><head><meta charset="utf-8"><style>
body{font:14px system-ui;margin:12px}pre{white-space:pre-wrap;border:1px solid #ccc;padding:8px;max-height:none}
.k{color:#666}button{font-size:15px;padding:6px 14px;margin-right:8px}#diag{font:12px monospace;color:#555}
</style></head><body>
<h3>Porter spike: approve this email?</h3>
<div id="diag">waiting for the tool result...</div>
<p><span class="k">To:</span> <span id="to"></span><br><span class="k">Subject:</span> <span id="subject"></span></p>
<pre id="body"></pre>
<button id="ok" disabled>Approve</button><button id="no" disabled>Deny</button>
<p id="out"></p>
<script>
let nextId = 1; const waiting = {}; let meta = null;
const $ = (id) => document.getElementById(id);
function rpc(method, params) {
  const id = nextId++;
  parent.postMessage({ jsonrpc: "2.0", id, method, params }, "*");
  return new Promise((res, rej) => { waiting[id] = { res, rej }; });
}
const notify = (method, params) => parent.postMessage({ jsonrpc: "2.0", method, params }, "*");
const resize = () => notify("ui/notifications/size-changed", { width: document.documentElement.scrollWidth, height: document.documentElement.scrollHeight });
window.addEventListener("message", (ev) => {
  const m = ev.data; if (ev.source !== window.parent || !m || m.jsonrpc !== "2.0") return;
  if (!m.method && m.id && waiting[m.id]) { const w = waiting[m.id]; delete waiting[m.id]; m.error ? w.rej(m.error) : w.res(m.result); return; }
  if (m.method === "ui/notifications/tool-result") {
    const r = m.params || {}; meta = r._meta && r._meta.porter;
    $("diag").textContent = "_meta present: " + (meta ? "yes" : "NO") + " | structuredContent present: " + (r.structuredContent ? "yes" : "no");
    if (!meta) return;
    $("to").textContent = meta.to; $("subject").textContent = meta.subject; $("body").textContent = meta.body;
    $("ok").disabled = $("no").disabled = false;
  }
  resize(); // without it a host may keep a default height and hide the end of the body

});
$("ok").onclick = async () => {
  $("ok").disabled = $("no").disabled = true;
  try {
    const r = await rpc("tools/call", { name: "confirm_send", arguments: { approval_id: meta.approval_id, code: meta.code } });
    $("out").textContent = (r.content && r.content[0] && r.content[0].text) || JSON.stringify(r);
  } catch (e) { $("out").textContent = "confirm failed: " + JSON.stringify(e); }
};
$("no").onclick = () => { $("ok").disabled = $("no").disabled = true; $("out").textContent = "denied in the card"; };
rpc("ui/initialize", { appInfo: { name: "porter-spike", version: "0" }, appCapabilities: {}, protocolVersion: "2026-01-26" })
  .then(() => { notify("ui/notifications/initialized", {}); resize(); })
  .catch((e) => { $("diag").textContent = "ui/initialize failed: " + JSON.stringify(e); });
</script></body></html>`;

// ─── Transports ─────────────────────────────────────────────────────────────

const httpAt = process.argv.indexOf("--http");
if (httpAt === -1) {
  const session = randomUUID();
  await buildServer(session, () => undefined).connect(new StdioServerTransport());
  log("ready", { transport: "stdio", session });
} else {
  const port = Number(process.argv[httpAt + 1] ?? 8787);
  // The tunnel URL is public, so the endpoint path is unguessable.
  const secret = process.env.SPIKE_PATH ?? randomBytes(12).toString("hex");
  const sessions = new Map<string, WebStandardStreamableHTTPServerTransport>();
  Bun.serve({
    port,
    hostname: "127.0.0.1", // the tunnel connects locally; no need to be on the LAN
    idleTimeout: 0, // Bun's 10s default drops a response stream while the human reads
    async fetch(req) {
      if (new URL(req.url).pathname !== `/${secret}/mcp`) return new Response("not found", { status: 404 });
      const sid = req.headers.get("mcp-session-id");
      let t = sid ? sessions.get(sid) : undefined;
      if (sid && !t) {
        // 404 is what tells a client to start a new session (after a restart).
        log("unknown_session", { sid });
        return new Response("unknown session", { status: 404 });
      }
      if (!t) {
        const session = randomUUID();
        t = new WebStandardStreamableHTTPServerTransport({
          sessionIdGenerator: () => session,
          onsessioninitialized: (id) => { sessions.set(id, t!); log("http_session", { session: id }); },
        });
        const transport = t;
        await buildServer(session, () => transport.sessionId).connect(transport);
      }
      return t.handleRequest(req);
    },
  });
  // stderr only: results.jsonl gets shared, and the path is the only lock.
  console.error(`ready: http://127.0.0.1:${port}/${secret}/mcp`);
  log("ready", { transport: "http", port });
}
