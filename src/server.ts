// ─── The MCP server ─────────────────────────────────────────────────────────
// Reads only, for now. Every tool here is green: it reads a mailbox or a
// calendar and changes nothing. Drafting, labels and sending come with the
// Approver (step 3 in docs/plan.md), because yellow and red calls go through
// it and there is nothing yet to go through. Closed by default starts here:
// a tool that does not exist cannot be misused.
//
// buildServer() is called once per session. One SDK server instance cannot
// serve two clients at once: with SDK 1.32 the second connect() throws
// "Already connected to a transport".

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import * as auth from "./google/auth.ts";
import { datamark } from "./core/defenses.ts";
import type { GmailLabel } from "./google/gmail.ts";
import {
  sanitizeCalendarEvent, sanitizeEmail,
  type CalendarEventRaw, type GmailMessageFull, type SanitizedEmail,
} from "./google/sanitize.ts";

const VERSION = "0.0.0";

type Result = { content: Array<{ type: "text"; text: string }>; isError?: boolean };
const ok = (data: unknown): Result => ({ content: [{ type: "text", text: JSON.stringify(data, null, 2) }] });
const fail = (message: string): Result => ({ content: [{ type: "text", text: JSON.stringify({ error: message }) }], isError: true });

const READ = { readOnlyHint: true, destructiveHint: false, openWorldHint: true } as const;

/**
 * Which mailbox to act on. With one account connected it is that one; with
 * several, the caller has to say. Guessing would read the wrong inbox, and
 * with writes later, act in it.
 */
async function account(requested?: string): Promise<string> {
  const accounts = await auth.listAccounts().catch(() => [] as string[]);
  if (!accounts.length) throw new Error("No Google account is connected to Porter.");
  if (!requested) {
    if (accounts.length === 1) return accounts[0]!;
    throw new Error(`Several accounts are connected; pass account. Connected: ${accounts.join(", ")}`);
  }
  const match = accounts.find((a) => a.toLowerCase() === requested.toLowerCase());
  if (!match) throw new Error(`${requested} is not connected. Connected: ${accounts.join(", ")}`);
  return match;
}

/**
 * Auth failures are named precisely: they need the account reconnected, not
 * a retry. Local paths are cut out, since they carry the OS user name and
 * this text ends up in a chat transcript.
 */
function explain(e: unknown): string {
  const s = String(e).replace(/(['"])\/[^'"]*\1/g, "<path>");
  if (/ENOENT|no such file/i.test(s)) return "No stored credentials for this account; connect it again.";
  if (auth.isAuthError(e)) {
    return `Google access for this account has expired or was revoked; reconnect it. (${s.slice(0, 160)})`;
  }
  return s.slice(0, 300);
}

function run(name: string, fn: () => Promise<unknown>): Promise<Result> {
  return fn().then(ok, (e) => fail(`${name} failed: ${explain(e)}`));
}

/**
 * Ids go into URL paths, and new URL() resolves "..", so an id of
 * "../../drafts" would reach a different endpoint than the tool names.
 * Gmail and Calendar ids are letters, digits, "_" and "-".
 */
const ID = z.string().regex(/^[A-Za-z0-9_-]{1,1024}$/, "not a Gmail or Calendar id");
const ACCOUNT = z.string().optional().describe("Which connected account. Required when more than one is connected; see list_accounts.");
// Calendar ids hold "@", "." and "#", so ID is too strict; encodeURIComponent
// covers "/" and "?", and leaves "." and ".." alone, which new URL() would
// then resolve as path segments. Found in review: ".." reached /events.
const CALENDAR = z.string().min(1).max(1024)
  .refine((v) => !/^\.{1,2}$/.test(v), "not a calendar id")
  .default("primary").describe("Calendar id from list_calendars, or primary.");
const TIME = z.string().describe("ISO 8601 with offset, e.g. 2026-07-28T00:00:00Z");

async function fetchLabels(email: string): Promise<GmailLabel[]> {
  return ((await auth.gmailFetch(email, "labels")) as { labels?: GmailLabel[] }).labels ?? [];
}

/**
 * Label names instead of ids, so the model reads "Projects/Alpha", not
 * "Label_12". Names are unmarked: the account owner wrote them, never a
 * sender.
 */
async function presenter(email: string) {
  let names = new Map<string, string>();
  try {
    names = new Map((await fetchLabels(email)).map((l) => [l.id, l.name]));
  } catch {
    // Ids are still true, just less readable. Not worth failing a read over.
  }
  return (m: SanitizedEmail) => ({ ...m, labels: m.labels.map((id) => names.get(id) ?? id) });
}

export function buildServer(): McpServer {
  const server = new McpServer({ name: "porter-google-mcp", version: VERSION });

  server.registerTool("list_accounts", {
    description: "The Google accounts connected to Porter. Pass one as `account` to any other tool.",
    annotations: { ...READ, openWorldHint: false },
  }, () => run("list_accounts", async () => ({
    accounts: await auth.listAccounts().catch(() => [] as string[]),
  })));

  // ── Gmail ─────────────────────────────────────────────────────────────────

  server.registerTool("list_emails", {
    description: "Search one account's mail with a Gmail query, e.g. 'is:unread', 'from:a@example.com newer_than:7d'. Returns headers, snippet and labels; bodies only if asked. Newest first, at most max_results.",
    inputSchema: {
      query: z.string().default("is:unread"),
      max_results: z.number().int().min(1).max(50).default(15),
      include_bodies: z.boolean().default(false),
      account: ACCOUNT,
    },
    annotations: READ,
  }, (a) => run("list_emails", async () => {
    const email = await account(a.account);
    const res = (await auth.gmailFetch(email, "messages", {
      q: a.query, maxResults: String(a.max_results),
    })) as { messages?: Array<{ id: string }> };
    const show = await presenter(email);
    const messages = [];
    // Sequential on purpose: a parallel burst over a large inbox trips
    // Gmail's per-user rate limit.
    for (const { id } of res.messages ?? []) {
      if (!/^[A-Za-z0-9_-]+$/.test(id)) continue;
      const msg = (await auth.gmailFetch(email, `messages/${id}`, {
        format: a.include_bodies ? "full" : "metadata",
      })) as GmailMessageFull;
      messages.push(show(sanitizeEmail(msg, email, { includeBody: a.include_bodies })));
    }
    return { account: email, query: a.query, count: messages.length, messages };
  }));

  server.registerTool("get_email", {
    description: "One message in full: headers, body and attachment list.",
    inputSchema: { message_id: ID, account: ACCOUNT },
    annotations: READ,
  }, (a) => run("get_email", async () => {
    const email = await account(a.account);
    const msg = (await auth.gmailFetch(email, `messages/${a.message_id}`, { format: "full" })) as GmailMessageFull;
    return (await presenter(email))(sanitizeEmail(msg, email, { includeBody: true }));
  }));

  server.registerTool("get_thread", {
    description: "A whole conversation. Read it before answering, to see whether it was already answered.",
    inputSchema: { thread_id: ID, account: ACCOUNT },
    annotations: READ,
  }, (a) => run("get_thread", async () => {
    const email = await account(a.account);
    const t = (await auth.gmailFetch(email, `threads/${a.thread_id}`, { format: "full" })) as { messages?: GmailMessageFull[] };
    const show = await presenter(email);
    return {
      thread_id: a.thread_id,
      messages: (t.messages ?? []).map((m) => show(sanitizeEmail(m, email, { includeBody: true }))),
    };
  }));

  server.registerTool("list_labels", {
    description: "The account's own Gmail labels by name. System labels (INBOX, UNREAD and so on) are not listed.",
    inputSchema: { account: ACCOUNT },
    annotations: READ,
  }, (a) => run("list_labels", async () => {
    const email = await account(a.account);
    const labels = (await fetchLabels(email)).filter((l) => l.type === "user");
    return { account: email, labels: labels.map((l) => l.name).sort() };
  }));

  // ── Calendar ──────────────────────────────────────────────────────────────

  const calendarPath = (id: string) => `calendars/${encodeURIComponent(id)}`;

  server.registerTool("list_events", {
    description: "Events in a time range, in start order, at most 50. A full page means there may be more: narrow the range.",
    inputSchema: { time_min: TIME, time_max: TIME, calendar_id: CALENDAR, account: ACCOUNT },
    annotations: READ,
  }, (a) => run("list_events", async () => {
    const email = await account(a.account);
    const res = (await auth.calendarFetch(email, `${calendarPath(a.calendar_id)}/events`, {
      timeMin: a.time_min, timeMax: a.time_max, singleEvents: "true", orderBy: "startTime", maxResults: "50",
    })) as { items?: CalendarEventRaw[] };
    const events = (res.items ?? []).map((e) => ({ id: e.id, ...sanitizeCalendarEvent(e, a.calendar_id) }));
    return { account: email, count: events.length, events };
  }));

  server.registerTool("get_event", {
    description: "One event.",
    inputSchema: { event_id: ID, calendar_id: CALENDAR, account: ACCOUNT },
    annotations: READ,
  }, (a) => run("get_event", async () => {
    const email = await account(a.account);
    const e = (await auth.calendarFetch(email, `${calendarPath(a.calendar_id)}/events/${a.event_id}`)) as CalendarEventRaw;
    return { id: e.id, ...sanitizeCalendarEvent(e, a.calendar_id) };
  }));

  server.registerTool("list_calendars", {
    description: "Every calendar the account can see, with the ids other calendar tools take.",
    inputSchema: { account: ACCOUNT },
    annotations: READ,
  }, (a) => run("list_calendars", async () => {
    const email = await account(a.account);
    const res = (await auth.calendarFetch(email, "users/me/calendarList")) as {
      items?: Array<{ id: string; summary?: string; primary?: boolean }>;
    };
    // A shared calendar's name is written by whoever shared it.
    return (res.items ?? []).map((c) => ({ id: c.id, name: datamark(c.summary ?? ""), primary: Boolean(c.primary) }));
  }));

  server.registerTool("freebusy", {
    description: "Busy intervals in a range. Use it for 'when am I free' rather than reading every event.",
    inputSchema: {
      time_min: TIME, time_max: TIME,
      calendar_ids: z.array(z.string()).min(1).max(20).default(["primary"]),
      account: ACCOUNT,
    },
    annotations: READ,
  }, (a) => run("freebusy", async () => {
    const email = await account(a.account);
    const res = (await auth.calendarPost(email, "freeBusy", {
      timeMin: a.time_min, timeMax: a.time_max, items: a.calendar_ids.map((id) => ({ id })),
    })) as { calendars?: Record<string, { busy?: Array<{ start: string; end: string }> }> };
    return { account: email, busy: res.calendars ?? {} };
  }));

  return server;
}
