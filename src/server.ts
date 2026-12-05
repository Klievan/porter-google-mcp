// ─── The MCP server ─────────────────────────────────────────────────────────
// Green tools read a mailbox or a calendar and change nothing. Write tools
// exist only when an Approver is passed in, and every call to one goes
// through it (src/core/approver.ts). Without one, the server is read-only:
// closed by default, because a tool that does not exist cannot be misused.
//
// buildServer() is called once per session. One SDK server instance cannot
// serve two clients at once: with SDK 1.32 the second connect() throws
// "Already connected to a transport".

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import * as auth from "./google/auth.ts";
import { approve, type Approver, type WriteTier } from "./core/approver.ts";
import { datamark, stripDatamark } from "./core/defenses.ts";
import { buildRfc2822, findUserLabel, refuseSystemName, replyHeaders, type GmailLabel } from "./google/gmail.ts";
import {
  sanitizeCalendarEvent, sanitizeEmail,
  type CalendarEventRaw, type GmailMessageFull, type SanitizedEmail,
} from "./google/sanitize.ts";

const VERSION = "0.0.0";

type Result = { content: Array<{ type: "text"; text: string }>; isError?: boolean };
const ok = (data: unknown): Result => ({ content: [{ type: "text", text: JSON.stringify(data, null, 2) }] });
const fail = (message: string): Result => ({ content: [{ type: "text", text: JSON.stringify({ error: message }) }], isError: true });

const READ = { readOnlyHint: true, destructiveHint: false, openWorldHint: true } as const;
const YELLOW = { readOnlyHint: false, destructiveHint: false, openWorldHint: true } as const;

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

export interface ServerOptions {
  /**
   * Without one there are no write tools. See src/core/approver.ts. The
   * write tools are registered from server.server.oninitialized, so a host
   * that sets that handler itself must call the one it replaces.
   */
  approver?: Approver;
}

export function buildServer(opts: ServerOptions = {}): McpServer {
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

  if (opts.approver) {
    const approver = opts.approver;
    // Registered once the client has said what it can do, which is what an
    // Approver's offers() may depend on (red needs a client that can ask).
    // Chained, so a handler set before this one still runs; once only, since
    // a client that sends initialized twice would otherwise register twice.
    let registered = false;
    const previous = server.server.oninitialized;
    server.server.oninitialized = () => {
      previous?.();
      if (registered) return;
      registered = true;
      const caps = server.server.getClientCapabilities() ?? {};
      const client = { canElicit: Boolean(caps.elicitation) };
      // Only an exact true offers, as only an exact "allow" allows.
      const offered = (tier: WriteTier) => {
        if (!approver.offers) return true;
        try {
          return approver.offers(tier, client) === true;
        } catch {
          return false;
        }
      };
      if (offered("yellow")) registerYellow(server, approver);
    };
  }

  return server;
}

// ─── Writes ─────────────────────────────────────────────────────────────────

const G = "https://www.googleapis.com/auth/";

/**
 * A read-only account is refused before Google is called. Google would
 * refuse too, but with a 403 that reads like revoked access, and the model
 * would tell the human to reconnect. Credentials without a scope list
 * (written by hand, or by older code) go through, and the token decides.
 */
async function ensureWritable(email: string, scope: string): Promise<void> {
  const scopes = (await auth.loadCredentials(email)).scopes ?? [];
  if (scopes.length && !scopes.includes(`${G}${scope}`)) {
    throw new Error(`${email} was connected read-only, so it cannot change anything. Connect it again without --read-only to allow this.`);
  }
}

/**
 * Bare addresses only: what the approval shows must be what Gmail sends to.
 * Control and format characters are refused too: a right-to-left override
 * makes an address display as something it is not.
 */
const ADDRESSES = z.string().min(3).max(2000)
  .refine((v) => !/[\p{Cc}\p{Cf}]/u.test(v) && v.split(",").every((a) => /^[^\s<>"',;@]+@[^\s<>"',;@]+\.[^\s<>"',;@]+$/.test(a.trim())),
    "comma-separated bare addresses, like a@example.com, without display names or the \uE000 marks from quoted text");

function registerYellow(server: McpServer, approver: Approver) {
  /**
   * Check the account, ask the Approver, then act. The order matters: the
   * Approver is never asked about something that would fail anyway, and
   * nothing reaches Google without its "allow".
   */
  async function gated(tool: string, email: string, description: string, signal: AbortSignal, act: () => Promise<unknown>) {
    await ensureWritable(email, "gmail.modify");
    if (!(await approve(approver, { tool, tier: "yellow", account: email, description }, { signal }))) {
      throw new Error(`not approved by the ${approver.name} approver; nothing was changed`);
    }
    return act();
  }

  const modify = (tool: string, verb: string, change: { addLabelIds?: string[]; removeLabelIds?: string[] }) =>
    server.registerTool(tool, {
      description: `${verb} one message.`,
      inputSchema: { message_id: ID, account: ACCOUNT },
      annotations: YELLOW,
    }, (a, extra) => run(tool, async () => {
      const email = await account(a.account);
      // ponytail: names the message by id only; fetch its From and Subject
      // here if an approver that shows yellow to a person needs them.
      await gated(tool, email, `${verb} message ${a.message_id} in ${email}.`, extra.signal, () =>
        auth.gmailPost(email, `messages/${a.message_id}/modify`, change));
      return { ok: true, message_id: a.message_id };
    }));

  // The only system labels a tool touches, each under its own name. See
  // refuseSystemName in src/google/gmail.ts for why there is no generic one.
  modify("mark_read", "Mark as read", { removeLabelIds: ["UNREAD"] });
  modify("mark_unread", "Mark as unread", { addLabelIds: ["UNREAD"] });
  modify("archive_email", "Archive (remove from the inbox, keep everything else)", { removeLabelIds: ["INBOX"] });

  const LABEL = z.string().min(1).max(225).describe("A label name, as list_labels shows it.");

  for (const [tool, verb, key] of [["add_label", "Add", "addLabelIds"], ["remove_label", "Remove", "removeLabelIds"]] as const) {
    server.registerTool(tool, {
      description: `${verb} one of the account's own labels ${verb === "Add" ? "to" : "from"} a message. By name; system labels are refused.`,
      inputSchema: { message_id: ID, label: LABEL, account: ACCOUNT },
      annotations: YELLOW,
    }, (a, extra) => run(tool, async () => {
      const refused = refuseSystemName(a.label);
      if (refused) throw new Error(refused);
      const email = await account(a.account);
      const label = findUserLabel(await fetchLabels(email), a.label);
      if (!label) throw new Error(`no label named "${a.label}"; see list_labels, or create_label`);
      await gated(tool, email, `${verb} label "${label.name}" ${verb === "Add" ? "to" : "from"} message ${a.message_id} in ${email}.`, extra.signal, () =>
        auth.gmailPost(email, `messages/${a.message_id}/modify`, { [key]: [label.id] }));
      return { ok: true, message_id: a.message_id, label: label.name };
    }));
  }

  server.registerTool("create_label", {
    description: "Create a label. Use / for nesting, e.g. Projects/Alpha.",
    inputSchema: { name: LABEL, account: ACCOUNT },
    annotations: YELLOW,
  }, (a, extra) => run("create_label", async () => {
    const name = a.name.trim();
    const refused = refuseSystemName(name);
    if (refused) throw new Error(refused);
    const email = await account(a.account);
    const existing = findUserLabel(await fetchLabels(email), name);
    if (existing) return { ok: true, label: existing.name, existed: true };
    await gated("create_label", email, `Create label "${name}" in ${email}.`, extra.signal, () =>
      auth.gmailPost(email, "labels", { name, labelListVisibility: "labelShow", messageListVisibility: "show" }));
    return { ok: true, label: name };
  }));

  server.registerTool("draft_email", {
    description: "Write a draft in the account's Drafts; nothing is sent. To answer a message, pass its id as reply_to and Porter threads the reply itself. Plain text only.",
    inputSchema: {
      to: ADDRESSES,
      subject: z.string().max(998).optional().describe("Optional for a reply: defaults to Re: and the original subject."),
      body: z.string().max(100_000),
      reply_to: ID.optional().describe("Gmail message id this answers."),
      account: ACCOUNT,
    },
    annotations: YELLOW,
  }, (a, extra) => run("draft_email", async () => {
    const email = await account(a.account);
    // Threading is read off the message itself, never taken from the model:
    // see replyHeaders in src/google/gmail.ts for the drafts that taught this.
    let thread: ReturnType<typeof replyHeaders> | undefined;
    if (a.reply_to) {
      const parent = (await auth.gmailFetch(email, `messages/${a.reply_to}`, {
        format: "metadata", metadataHeaders: ["Message-ID", "References", "Subject"],
      })) as GmailMessageFull;
      const h = (n: string) => parent.payload?.headers?.find((x) => x.name.toLowerCase() === n)?.value ?? null;
      thread = replyHeaders({
        threadId: parent.threadId ?? null,
        messageIdHeader: h("message-id"),
        references: h("references"),
        subject: h("subject"),
      });
    }
    // Cleaned once, and the same values go to the approval and the MIME:
    // a model quoting mail it read copies the datamark, and buildRfc2822
    // strips it, so describing the raw text would show one thing and draft
    // another. Found in review.
    const subject = stripDatamark(a.subject ?? thread?.subject ?? "");
    const body = stripDatamark(a.body);
    const raw = buildRfc2822({
      from: email, to: a.to, subject, body,
      ...(thread?.inReplyTo ? { inReplyTo: thread.inReplyTo } : {}),
      ...(thread?.references ? { references: thread.references } : {}),
    });
    const description = [
      `Create a draft in ${email} (not sent).`,
      `From: ${email}`, `To: ${a.to}`, `Subject: ${subject}`,
      ...(a.reply_to ? [`In reply to message ${a.reply_to} (thread ${thread?.threadId ?? "unknown"})`] : []),
      ...(thread?.inReplyTo ? [`In-Reply-To: ${thread.inReplyTo}`] : []),
      ...(thread?.references ? [`References: ${thread.references}`] : []),
      "", body,
    ].join("\n");
    const res = (await gated("draft_email", email, description, extra.signal, () =>
      auth.gmailPost(email, "drafts", { message: { raw, ...(thread?.threadId ? { threadId: thread.threadId } : {}) } }))) as { id?: string };
    return { ok: true, draft_id: res.id ?? null, thread_id: thread?.threadId ?? null };
  }));
}
