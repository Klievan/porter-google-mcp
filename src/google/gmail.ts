// ─── Gmail helpers that never touch the network ─────────────────────────────
// Threading, MIME building, label safety and the draft check that keeps an
// approval honest. Pure functions, so every bug that produced one of them has
// a test in gmail.test.ts.
//
// The tools that use them are in src/server.ts; these live apart so the tests need no server and no Google.

import { Buffer } from "node:buffer";
import { stripDatamark } from "../core/defenses.ts";
import { extractAttachments, extractEmailBody, type GmailMessageFull } from "./sanitize.ts";

const toBase64Url = (s: string) =>
  Buffer.from(s, "utf8").toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

// ─── Addresses ──────────────────────────────────────────────────────────────

/**
 * "Name <a@b.c>" or "a@b.c", lower-cased. The display name is never trusted.
 *
 * Quoted display names and comments are removed before looking, and the LAST
 * bracketed address wins, because a sender can write
 * '"Bank <security@bank.example>" <x@evil.example>' and the first match would
 * be the bank. Whatever decides on that address (a rule, an allowlist, the
 * approval prompt) would otherwise let a stranger borrow a correspondent's
 * standing.
 */
export function addressOf(from: string): string {
  let unquoted = from.replace(/"(?:[^"\\]|\\.)*"/g, " ");
  // RFC 5322 comments, which nest: 'x@evil.example (<news@bank.example>)' is
  // from evil. Innermost first, until none are left.
  for (let prev = ""; prev !== unquoted;) {
    prev = unquoted;
    unquoted = unquoted.replace(/\([^()]*\)/g, " ");
  }
  const angled = [...unquoted.matchAll(/<([^<>\s]+@[^<>\s]+)>/g)].at(-1);
  if (angled) return angled[1]!.toLowerCase();
  const bare = unquoted.match(/[^\s<>"',;]+@[^\s<>"',;]+/);
  return bare ? bare[0].toLowerCase() : "";
}

// ─── What an approval can show ──────────────────────────────────────────────
/**
 * Why this subject and body cannot be shown honestly in an approval, or
 * undefined when they can. The model writes both, and the human reads them
 * in a prompt that also lists the recipients, so text that can fake or hide
 * part of that prompt is refused rather than cleaned (cleaning would send
 * something other than what was written):
 *
 * - a line break in the subject starts what looks like the body, or a
 *   second To: line;
 * - control characters (ESC sequences in a terminal client can move the
 *   cursor and overwrite the To: line), direction overrides and invisible
 *   characters;
 * - characters that render as blank, and runs of blank lines, which push
 *   the real text below what the prompt shows.
 *
 * Found in review. Sends are also capped in length until the spike confirms
 * that clients show a long body whole (docs/plan.md, step 3).
 */
export const MAX_SEND_BODY_CHARS = 20_000;
// Characters that draw nothing: format characters, variation selectors,
// fillers and the like (Default_Ignorable_Code_Point), plus the braille
// blank, which draws an empty cell. Spared, because ordinary text needs
// them: the zero-width joiner and the emoji variation selector (as in a
// red heart), and the non-joiner that Persian and some Indic scripts use.
// The blank-line rule counts them as blank, so they cannot pad either.
const INVISIBLE = /(?![\u200C\u200D\uFE0F])[\p{Default_Ignorable_Code_Point}\p{Cf}\u2800]/u;
// A run of spaces long enough to wrap into empty screen rows.
const LONG_SPACE = /[^\S\n]{41,}/;

/**
 * One line of an approval, such as a header the description shows: nothing
 * that breaks, hides or overwrites a line. Found in review: the draft's own
 * From, To and References were shown unchecked.
 */
export function unshowableLine(text: string): boolean {
  return /[\p{Cc}\u2028\u2029]/u.test(text) || INVISIBLE.test(text) || LONG_SPACE.test(text);
}

export function unshowable(subject: string, body: string, opts: { send?: boolean } = {}): string | undefined {
  if (unshowableLine(subject)) return "the subject has a line break, a control or invisible character, or a long run of spaces";
  const b = body.replace(/\r\n/g, "\n");
  if (/[\u0000-\u0008\u000B-\u001F\u007F-\u009F\u2028\u2029]/.test(b)) return "the body has control characters (other than line breaks and tabs)";
  if (INVISIBLE.test(b)) return "the body has invisible or direction-changing characters";
  // Blank means any whitespace, Unicode spaces included, or a lone joiner.
  if (/\n(?:(?:[^\S\n]|[\u200C\u200D\uFE0F])*\n){4,}/.test(b)) return "the body has more than three blank lines in a row";
  if (LONG_SPACE.test(b)) return "the body has a run of more than 40 spaces";
  if (opts.send && b.length > MAX_SEND_BODY_CHARS) return `the body is longer than ${MAX_SEND_BODY_CHARS} characters`;
  return undefined;
}

/** Printable ASCII and nothing else: no lookalike letters from other scripts. */
export const isPlainAddress = (a: string) => /^[\x21-\x7E]+@[\x21-\x7E]+$/.test(a) && !/[<>"',;()]/.test(a);

// Headers a draft may carry. Anything else (Disposition-Notification-To,
// Mail-Followup-To, Sender and so on) can send mail or redirect replies to
// someone the approval never named. X- headers do neither.
const DRAFT_HEADERS = new Set([
  "from", "to", "subject", "date", "message-id", "mime-version", "content-type",
  "content-transfer-encoding", "in-reply-to", "references",
]);

// ─── The draft the approval shows ───────────────────────────────────────────

const squash = (s: string) => s.replace(/\s+/g, " ").trim();

/**
 * Why the draft is not what the approval will show, or undefined when it is.
 *
 * The approval shows recipient, subject and body, so each must equal the
 * draft, and anything the approval cannot show is refused outright rather
 * than compared: Cc, Bcc, Reply-To, a From other than the mailbox, an
 * attachment, or any HTML part. The original refused only HTML carrying a link (the
 * visible text can match while the href goes elsewhere); a review then showed
 * that HTML without a link is just as bad: the plain part can match the
 * approval while the HTML part, which most clients render, says something
 * else. Porter only ever builds text/plain, so refusing HTML costs nothing.
 *
 * Every header of a name is checked, not the first: a draft carrying a second
 * To or a second, non-empty Cc would otherwise pass. Recipients must be
 * passed bare, so the prompt shows the real address and not a display name
 * dressed up as one. Whitespace in the body is normalised, since Gmail
 * re-wraps plain text; any other difference is a mismatch.
 *
 * The refusals shrink as the approval learns to show more (attachments in
 * step 8 of docs/plan.md), never before.
 */
export function draftMismatch(
  msg: GmailMessageFull | undefined, to: string, body: string, mailbox: string, subject: string,
): string | undefined {
  if (!msg) return "draft not found";
  const headers = msg.payload?.headers ?? [];
  const hdr = (n: string) => (msg.payload?.headers ?? [])
    .filter((h) => h.name.toLowerCase() === n).map((h) => h.value).join(",");
  if (/[<>"]/.test(to)) return "pass recipients as bare addresses, without display names";
  // One plain text part and nothing else, as draft_email builds it. A second
  // text part, an AMP or calendar part, or a body held as an attachment
  // would go out without being shown. Found in review.
  const p = msg.payload;
  if ((p?.mimeType ?? "").toLowerCase() !== "text/plain" || p?.parts?.length || p?.body?.attachmentId) {
    if (extractAttachments(msg.payload).length) return "the draft has an attachment, which the approval would not show";
    if (hasHtml(msg.payload)) return "the draft has an HTML part, which the approval would not show";
    return "the draft is not a single plain text part, so the approval could not show all of it";
  }
  const charset = /charset="?([^";\s]+)/i.exec(hdr("content-type"))?.[1]?.toLowerCase();
  if (charset && charset !== "utf-8" && charset !== "us-ascii") return `the draft is in ${charset}, which the approval may not show faithfully`;
  const rawTo = hdr("to");
  // Recipients the parser below would miss: "a@x.example; b@y.example" or
  // two addresses with only a space between them.
  const parsed = rawTo.split(",").map((a) => addressOf(a)).filter(Boolean);
  if (/;/.test(rawTo) || (rawTo.match(/@/g) ?? []).length !== parsed.length) return "the draft's To line could not be read as a plain list of addresses";
  if (!parsed.every(isPlainAddress)) return "a recipient has characters outside plain ASCII, which can imitate another address";
  const want = to.split(",").map((a) => addressOf(a)).filter(Boolean).sort().join(",");
  const have = hdr("to").split(",").map((a) => addressOf(a)).filter(Boolean).sort().join(",");
  if (!want || want !== have) return `recipient is ${have || "empty"}, not ${want || "empty"}`;
  if (hdr("cc").trim() || hdr("bcc").trim()) return "the draft has Cc or Bcc recipients, which the approval would not show";
  if (hdr("reply-to").trim()) return "the draft sets Reply-To, which the approval would not show";
  // Joined, two From headers would read as the first address alone.
  if ((msg.payload?.headers ?? []).filter((h) => h.name.toLowerCase() === "from").length > 1) {
    return "the draft has more than one From header";
  }
  const from = addressOf(hdr("from"));
  if (from && from !== mailbox.toLowerCase()) return `the draft is from ${from}, not this mailbox`;
  const names = headers.map((h) => h.name.toLowerCase());
  const extra = names.filter((n) => !DRAFT_HEADERS.has(n) && !n.startsWith("x-"));
  if (extra.length) return `the draft sets ${[...new Set(extra)].join(", ")}, which the approval would not show`;
  // The approval shows one of each; a second would go out unseen.
  const twice = ["to", "subject", "in-reply-to", "references"].find((n) => names.filter((x) => x === n).length > 1);
  if (twice) return `the draft has more than one ${twice} header`;
  const shownHeader = headers.find((h) => ["from", "to", "subject", "in-reply-to", "references"].includes(h.name.toLowerCase()) && unshowableLine(h.value));
  if (shownHeader) return `the draft's ${shownHeader.name} line has control, invisible or padding characters`;
  // Compared without the datamark, the way buildRfc2822 writes them.
  body = stripDatamark(body);
  subject = stripDatamark(subject);
  if (squash(hdr("subject")) !== squash(subject)) return "subject differs from the draft";
  if (squash(extractEmailBody(msg.payload)) !== squash(body)) return "body differs from the draft";
  return undefined;
}

function hasHtml(p: GmailMessageFull["payload"]): boolean {
  if (!p) return false;
  const walk = (part: NonNullable<GmailMessageFull["payload"]>): boolean =>
    (part.mimeType ?? "").toLowerCase() === "text/html" || (part.parts ?? []).some(walk);
  return walk(p);
}

// ─── Labels ─────────────────────────────────────────────────────────────────

export type GmailLabel = { id: string; name: string; type: "system" | "user" };

/**
 * The label tools reach user labels only, and resolve them by name, never by
 * an id the model supplies.
 *
 * The reason is what the system labels do. Adding TRASH deletes, adding SPAM
 * reports the sender, removing SENT or DRAFT rewrites history. A generic "add
 * this label id" tool is therefore a delete tool, a spam tool and an archive
 * tool wearing one yellow rating, and a tier table cannot tell them apart
 * because it only ever sees the tool name. The actions that are legitimate
 * already have their own tools and their own ratings (archive_email,
 * mark_read), so nothing is lost by refusing the rest.
 *
 * Gmail also accepts a system label's id as a name in some calls, so the check
 * is on the name as well as the type: a user label called "TRASH" is refused
 * at creation so that "add_label TRASH" can never mean two things.
 */
const SYSTEM_NAMES = /^(INBOX|SPAM|TRASH|UNREAD|STARRED|IMPORTANT|SENT|DRAFT|CHAT|CATEGORY_\w+)$/i;

export function refuseSystemName(name: string): string | undefined {
  return SYSTEM_NAMES.test(name.trim())
    ? `"${name}" is a Gmail system label. Use archive_email or mark_read/mark_unread for what those tools cover; the rest is not available.`
    : undefined;
}

/** Case-insensitive, because Gmail treats label names that way. User labels only. */
export function findUserLabel(labels: GmailLabel[], name: string): GmailLabel | undefined {
  const want = name.trim().toLowerCase();
  return labels.find((l) => l.type === "user" && l.name.toLowerCase() === want);
}

// ─── Threading a reply ──────────────────────────────────────────────────────
/**
 * Gmail files a message into an existing thread only when three things hold
 * together: threadId is set on the message resource, In-Reply-To and
 * References are RFC 2822 compliant, and the Subject matches. They serve two
 * different audiences. threadId groups the message in the sender's own Gmail;
 * the headers are the only thing the recipient's client sees, so getting one
 * and not the other produces a reply that looks threaded on exactly one side.
 *
 * This used to be the model's job. In the code this came from, draft_email took thread_id and
 * in_reply_to as free strings and the assistant filled them in from what it
 * had read. Four drafts went out that way and one was correct:
 *
 *   draft A  threadId + proper <...>      correct
 *   draft B  threadId, no In-Reply-To     threaded for the sender, orphan for the recipient
 *   draft C  neither                      a new thread everywhere
 *   draft D  In-Reply-To "&lt;...&gt;"    escaped brackets, matches nothing
 *
 * Three failures, three different shapes, which is what asking a model to copy
 * an opaque header by hand buys. So the model no longer sees an RFC header at
 * all: it passes the Gmail message id it already handles fluently and the
 * server reads the rest off that message. Do not add a raw in_reply_to
 * parameter back. It is the same mistake with a comment on top.
 */
export type ReplyTarget = {
  threadId?: string | null;
  messageIdHeader?: string | null;
  references?: string | null;
  subject?: string | null;
};

export type ReplyHeaders = {
  threadId?: string;
  subject: string;
  inReplyTo?: string;
  references?: string;
};

export function replyHeaders(t: ReplyTarget): ReplyHeaders {
  const parent = normalizeMessageId(t.messageIdHeader);

  // References carries the whole chain, not just the parent. Gmail would not
  // notice the difference because it threads on its own threadId, but Outlook
  // and Apple Mail walk the chain, and a reply naming only its parent starts a
  // fresh conversation there from the third message on. Mail clients written
  // by people carry full chains; the original builder carried one id.
  const chain: string[] = [];
  for (const id of (t.references ?? "").split(/\s+/)) {
    const norm = normalizeMessageId(id);
    if (norm && !chain.includes(norm)) chain.push(norm);
  }
  if (parent && !chain.includes(parent)) chain.push(parent);

  return {
    ...(t.threadId ? { threadId: t.threadId } : {}),
    subject: replySubject(t.subject ?? ""),
    ...(parent ? { inReplyTo: parent } : {}),
    ...(chain.length ? { references: chain.join(" ") } : {}),
  };
}

/**
 * A Message-ID as RFC 2822 wants it: one token, angle brackets, nothing else.
 *
 * The escaped-bracket draft above is why this is defensive rather than a
 * passthrough. Gmail returns the header verbatim, so folding whitespace and
 * the occasional entity both arrive here, and either one makes the header
 * match nothing anywhere. An id that still looks wrong after normalising is
 * dropped: no In-Reply-To threads worse than a bad one, but a bad one also
 * poisons the References chain for every later reply.
 */
function normalizeMessageId(raw: string | null | undefined): string {
  if (!raw) return "";
  const bare = raw
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .trim()
    .replace(/^<+/, "")
    .replace(/>+$/, "")
    .trim();
  if (!bare || /[\s<>]/.test(bare)) return "";
  return `<${bare}>`;
}

/**
 * Gmail's "the Subject headers must match" tolerates a leading reply prefix,
 * which is the empirical part: draft D above carried an uppercase "RE:" on
 * the original subject and still landed in the original thread. An
 * already-prefixed subject is left exactly as it is, including the forms
 * other languages use (AW:, SV:, ANTW:), because an untouched subject always
 * matches and a second prefix might not.
 */
function replySubject(original: string): string {
  const s = original.trim();
  if (!s) return "Re:";
  return /^(re|aw|antw|sv)\s*:/i.test(s) ? s : `Re: ${s}`;
}

// ─── MIME ───────────────────────────────────────────────────────────────────

export type Rfc2822 = {
  from: string; to: string; cc?: string; subject: string; body: string;
  inReplyTo?: string; references?: string;
};

/**
 * Base64url MIME, which is what the Gmail API takes for raw messages.
 *
 * Header fields are written raw, so a line break in one would start a new
 * header: to = "ann@example.com\r\nBcc: spy@example.net" adds a Bcc the
 * approval never showed. Refused here, where every message is built. (The
 * subject is safe: anything outside printable ASCII is encoded.)
 */
export function buildRfc2822(raw: Rfc2822): string {
  // A model that quotes mail it read copies the U+E000 datamark with it. The
  // mark is for the model, not the recipient, and most clients render it as
  // nothing. In subject and body that is junk, so it is stripped. In an
  // address field stripping would change who receives the mail after the
  // approval: "ann@example.com\uE000spy@evil.example" reads as one odd
  // address and goes out as two. So there it is refused. The send tools (step 3)
  // must clean reply-all lists, subject and body before the approval sees them.
  const p = { ...raw, subject: stripDatamark(raw.subject), body: stripDatamark(raw.body) };
  const fields = [
    ["from", p.from], ["to", p.to], ["cc", p.cc ?? ""],
    ["inReplyTo", p.inReplyTo ?? ""], ["references", p.references ?? ""],
  ] as const;
  for (const [field, value] of fields) {
    if (/[\r\n]/.test(value)) throw new Error(`line break in ${field}: refused, it would add a header`);
    if (value.includes("\uE000")) throw new Error(`datamark in ${field}: refused, clean it before the approval`);
  }
  // Non-ASCII subjects have to be encoded or Gmail mangles them, and a
  // mangled subject no longer matches its thread's.
  // "=?" too: a subject written as an encoded word would be shown as typed
  // and decoded into something else by the recipient's client.
  const subject = /^[\x20-\x7E]*$/.test(p.subject) && !p.subject.includes("=?")
    ? p.subject
    : `=?UTF-8?B?${Buffer.from(p.subject, "utf8").toString("base64")}?=`;

  const headers = [
    `From: ${p.from}`,
    `To: ${p.to}`,
    ...(p.cc ? [`Cc: ${p.cc}`] : []),
    `Subject: ${subject}`,
    ...(p.inReplyTo ? [`In-Reply-To: ${p.inReplyTo}`] : []),
    ...(p.references ?? p.inReplyTo ? [`References: ${p.references ?? p.inReplyTo}`] : []),
    "MIME-Version: 1.0",
    'Content-Type: text/plain; charset="UTF-8"',
    "Content-Transfer-Encoding: 8bit",
  ];
  return toBase64Url(`${headers.join("\r\n")}\r\n\r\n${p.body}`);
}
