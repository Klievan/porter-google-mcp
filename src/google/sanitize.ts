// ─── Sanitising what comes back from Google ─────────────────────────────────
// Everything Gmail and Calendar return is passed through here before a model
// sees it: datamarked so it reads as data, and flagged when it looks like an
// injection attempt. A mailbox is the most hostile input an agent takes,
// since anyone can write to it.
//
// The email shape carries no bucket, bucket_reason or suggested_action.
// Upstream those were a placeholder ("low" on every message, pointing at a
// rules file that never existed) and the model was told to trust them. A
// field that always says the same thing is worse than no field.

import { Buffer } from "node:buffer";
import { datamark, detectInjectionMulti } from "../core/defenses.ts";

// ─── Gmail ──────────────────────────────────────────────────────────────────

export interface GmailMessageRaw {
  id: string;
  threadId?: string;
  snippet?: string;
  payload?: {
    headers?: Array<{ name: string; value: string }>;
  };
  internalDate?: string;
  labelIds?: string[];
}

export interface GmailPayloadPart {
  mimeType?: string;
  filename?: string;
  headers?: Array<{ name: string; value: string }>;
  body?: { data?: string; size?: number; attachmentId?: string };
  parts?: GmailPayloadPart[];
}

export interface GmailMessageFull extends GmailMessageRaw {
  threadId?: string;
  payload?: GmailPayloadPart;
}

export interface EmailAttachment {
  index: number;            // stable position, used to fetch via read_attachment
  filename: string;         // datamarked (untrusted, sender-controlled)
  mime_type: string;
  size: number;             // bytes
  attachment_id: string | null; // Gmail attachmentId; null for tiny inline parts
}

export interface SanitizedEmail {
  id: string;
  thread_id: string | null;
  account: string;
  from: string;
  to: string;
  subject: string;
  date: string;
  snippet: string;
  body: string | null; // populated only when includeBody is true
  attachments: EmailAttachment[]; // populated only on a full fetch (has payload parts)
  labels: string[];    // raw Gmail label IDs: UNREAD, INBOX, STARRED, custom label IDs
  injection_detected: boolean;
  injection_note: string | null;
}

/** Gmail's base64url, decoded as UTF-8. */
export function decodeBase64Url(data: string): string {
  return Buffer.from(data.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf-8");
}

/**
 * Walk a Gmail MIME payload tree and collect attachment parts (any part with a
 * non-empty filename). Returns RAW, un-datamarked data: callers datamark the
 * filename for display. Index is DFS order and is the stable handle passed to
 * read_attachment. Only populated when the message was fetched with format=full.
 */
export function extractAttachments(payload: GmailPayloadPart | undefined): EmailAttachment[] {
  const out: EmailAttachment[] = [];
  const walk = (part: GmailPayloadPart | undefined): void => {
    if (!part) return;
    if ((part.filename ?? "").trim()) {
      out.push({
        index: out.length,
        filename: part.filename ?? "",
        mime_type: part.mimeType ?? "application/octet-stream",
        size: part.body?.size ?? 0,
        attachment_id: part.body?.attachmentId ?? null,
      });
    }
    for (const sub of part.parts ?? []) walk(sub);
  };
  walk(payload);
  return out;
}

function getHeader(msg: GmailMessageRaw, name: string): string {
  return msg.payload?.headers?.find(
    (h) => h.name.toLowerCase() === name.toLowerCase()
  )?.value ?? "";
}

// Maximum body length returned after sanitization. Bounds context pressure
// and protects against megabyte-sized HTML emails.
export const MAX_EMAIL_BODY_CHARS = 4000;

/**
 * Walk a Gmail MIME payload tree and extract the best plain-text body.
 * Falls back to HTML-stripped text if no text/plain part is present.
 */
export function extractEmailBody(payload: GmailPayloadPart | undefined): string {
  if (!payload) return "";

  const decoded = (data: string | undefined): string => {
    if (!data) return "";
    try {
      return decodeBase64Url(data);
    } catch {
      return "";
    }
  };

  const stripHtml = (html: string): string =>
    html
      .replace(/<style[\s\S]*?<\/style>/gi, "")
      .replace(/<script[\s\S]*?<\/script>/gi, "")
      .replace(/<[^>]+>/g, " ")
      .replace(/&nbsp;/gi, " ")
      .replace(/&amp;/gi, "&")
      .replace(/&lt;/gi, "<")
      .replace(/&gt;/gi, ">")
      .replace(/&quot;/gi, '"')
      .replace(/&#39;/gi, "'")
      .replace(/\s+/g, " ")
      .trim();

  // Recursive DFS: prefer text/plain, fall back to text/html
  const search = (
    part: GmailPayloadPart,
    wanted: "text/plain" | "text/html",
  ): string => {
    if (part.mimeType === wanted && part.body?.data) {
      return decoded(part.body.data);
    }
    for (const sub of part.parts ?? []) {
      const found = search(sub, wanted);
      if (found) return found;
    }
    return "";
  };

  const plain = search(payload, "text/plain");
  if (plain) return plain;

  const html = search(payload, "text/html");
  if (html) return stripHtml(html);

  // Simple messages: body on the root payload
  if (payload.body?.data) {
    const decodedRoot = decoded(payload.body.data);
    if (payload.mimeType === "text/html") return stripHtml(decodedRoot);
    return decodedRoot;
  }

  return "";
}

export interface SanitizeEmailOptions {
  /** If true, include full body (datamarked, truncated). */
  includeBody?: boolean;
}

export function sanitizeEmail(
  msg: GmailMessageFull,
  account: string,
  opts: SanitizeEmailOptions = {},
): SanitizedEmail {
  const rawFrom = getHeader(msg, "From");
  const rawTo = getHeader(msg, "To");
  const rawSubject = getHeader(msg, "Subject");
  const rawSnippet = msg.snippet ?? "";
  const rawDate = getHeader(msg, "Date");

  let rawBody = "";
  if (opts.includeBody) {
    rawBody = extractEmailBody(msg.payload).substring(0, MAX_EMAIL_BODY_CHARS);
  }

  // Detect injection in raw content (before datamarking). Scan the body too,
  // since that's where real attacks hide.
  const attachments = extractAttachments(msg.payload);
  const injection = detectInjectionMulti(
    rawFrom,
    rawTo,
    rawSubject,
    rawSnippet,
    rawBody,
    ...attachments.map((a) => a.filename),
  );

  return {
    id: msg.id,
    thread_id: msg.threadId ?? null,
    account,
    from: datamark(rawFrom),
    to: datamark(rawTo),
    subject: datamark(rawSubject),
    // The sender writes the Date header like any other, so it is marked too.
    date: datamark(rawDate),
    snippet: datamark(rawSnippet.substring(0, 200)),
    body: opts.includeBody ? datamark(rawBody) : null,
    attachments: attachments.map((a) => ({
      ...a,
      filename: datamark(a.filename), // untrusted, sender-controlled
      mime_type: datamark(a.mime_type), // from the sender's Content-Type
    })),
    labels: msg.labelIds ?? [],
    // No Message-ID, In-Reply-To or References. They are sender-written and
    // the model has no use for them: a reply names the Gmail id it answers,
    // and Porter reads the threading headers from Gmail itself (replyHeaders
    // in gmail.ts), so nothing a sender wrote there passes through the model.
    injection_detected: injection.detected,
    injection_note: injection.note,
  };
}

// ─── Calendar ───────────────────────────────────────────────────────────────

export interface CalendarEventRaw {
  id: string;
  summary?: string;
  start?: { dateTime?: string; date?: string; timeZone?: string };
  end?: { dateTime?: string; date?: string; timeZone?: string };
  location?: string;
  description?: string;
  hangoutLink?: string;
  conferenceData?: {
    entryPoints?: Array<{ uri?: string; entryPointType?: string }>;
  };
  organizer?: { email?: string; displayName?: string };
}

export interface SanitizedCalendarEvent {
  title: string;
  start: string;
  end: string;
  location: string | null;
  is_virtual: boolean;
  meeting_link: string | null;
  calendar: string;
  description_summary: string | null;
  injection_detected: boolean;
  injection_note: string | null;
}

export function sanitizeCalendarEvent(
  event: CalendarEventRaw,
  calendar: string,
): SanitizedCalendarEvent {
  const rawTitle = event.summary ?? "(no title)";
  const rawDescription = event.description ?? "";
  const rawLocation = event.location ?? null;

  const startStr = event.start?.dateTime ?? event.start?.date ?? "";
  const endStr = event.end?.dateTime ?? event.end?.date ?? "";

  // Meeting links are left unmarked so they stay clickable, which is only
  // safe for something that is a URL and nothing else: an outside organizer
  // writes conferenceData, and a "link" with spaces in it is a sentence.
  const candidate =
    event.hangoutLink ??
    event.conferenceData?.entryPoints?.find(
      (e) => e.entryPointType === "video",
    )?.uri ??
    null;
  // Printable ASCII only: \S would let a zero-width space through.
  const meetingLink = candidate && /^https:\/\/[\x21-\x7E]+$/.test(candidate) ? candidate : null;

  const isVirtual = !!meetingLink || /zoom|meet|teams/i.test(rawLocation ?? "");

  // Detect injection in raw content
  const injection = detectInjectionMulti(rawTitle, rawDescription, rawLocation, meetingLink);

  // Truncate description to 100 chars: never return full descriptions
  const descSnippet = rawDescription.length > 100
    ? rawDescription.substring(0, 100) + "..."
    : rawDescription || null;

  return {
    title: datamark(rawTitle),
    start: startStr,
    end: endStr,
    location: rawLocation ? datamark(rawLocation) : null,
    is_virtual: isVirtual,
    meeting_link: meetingLink, // URLs are not datamarked: they need to be clickable
    calendar,
    description_summary: descSnippet ? datamark(descSnippet) : null,
    injection_detected: injection.detected,
    injection_note: injection.note,
  };
}
