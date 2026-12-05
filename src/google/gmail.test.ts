/**
 * Threading a reply, which is the part that was silently wrong for a month
 * upstream, plus the label and draft checks that keep a yellow tool from
 * doing a red tool's job.
 *
 * Four drafts went out with the old free-string parameters and one of them
 * threaded correctly. The failures are listed above replyHeaders(); each one
 * has a test here, so the specific bug that produced it cannot come back
 * unnoticed. Nothing here talks to Gmail. All fixtures are synthetic.
 */
import { describe, expect, test } from "bun:test";
import {
  addressOf, buildRfc2822, draftMismatch, findUserLabel, refuseSystemName, replyHeaders,
  type GmailLabel,
} from "./gmail.ts";
import type { GmailMessageFull } from "./sanitize.ts";

const original = {
  threadId: "18c0ffee00000001",
  messageIdHeader: "<20261204.ab12cd@mail.example.org>",
  references: null,
  subject: "Quarterly report",
};

const decode = (raw: string) =>
  Buffer.from(raw.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8");
const b64url = (s: string) =>
  Buffer.from(s, "utf8").toString("base64").replace(/\+/g, "-").replace(/\//g, "_");

describe("replyHeaders", () => {
  /**
   * Draft B: threadId set, In-Reply-To absent. Gmail grouped it for the
   * sender and the recipient's client saw an orphan, which is the exact
   * symptom that started this. All three have to appear together.
   */
  test("a reply carries the thread and both headers, never one without the other", () => {
    const h = replyHeaders(original);
    expect(h.threadId).toBe(original.threadId);
    expect(h.inReplyTo).toBe(original.messageIdHeader);
    expect(h.references).toBe(original.messageIdHeader);
  });

  /**
   * Draft D carried "&lt;...&gt;" as In-Reply-To, an invalid header that
   * matches nothing anywhere. Where that escaping came from was never traced,
   * which is the reason to normalise rather than to trust the input.
   */
  test("escaped brackets are repaired, not passed through", () => {
    const h = replyHeaders({ ...original, messageIdHeader: "&lt;abc@example.com&gt;" });
    expect(h.inReplyTo).toBe("<abc@example.com>");
  });

  test("a bare id gains its brackets and a folded one loses its whitespace", () => {
    expect(replyHeaders({ ...original, messageIdHeader: "abc@example.com" }).inReplyTo)
      .toBe("<abc@example.com>");
    expect(replyHeaders({ ...original, messageIdHeader: "\r\n <abc@example.com>  " }).inReplyTo)
      .toBe("<abc@example.com>");
  });

  /**
   * A Message-ID that is still not one token after normalising is dropped. A
   * missing In-Reply-To threads worse than a bad one, but a bad one also
   * poisons the References chain of every reply that follows.
   */
  test("an unrecoverable id is dropped rather than emitted broken", () => {
    const h = replyHeaders({ ...original, messageIdHeader: "<a@b.example> <c@d.example>" });
    expect(h.inReplyTo).toBeUndefined();
    expect(h.references).toBeUndefined();
    expect(h.threadId).toBe(original.threadId); // still threads in Gmail
  });

  /**
   * The old builder set References to the parent alone. Gmail never noticed,
   * because it threads on its own threadId, and Outlook and Apple Mail did:
   * they walk the chain, so from the third message on the conversation split.
   */
  test("References is the whole chain, parent last", () => {
    const h = replyHeaders({ ...original, references: "<one@a.example> <two@b.example>" });
    expect(h.references).toBe(`<one@a.example> <two@b.example> ${original.messageIdHeader}`);
  });

  test("a parent already named in the chain is not repeated", () => {
    const h = replyHeaders({ ...original, references: `<one@a.example> ${original.messageIdHeader}` });
    expect(h.references).toBe(`<one@a.example> ${original.messageIdHeader}`);
  });

  /**
   * Gmail files into a thread only when the Subject matches, and tolerates a
   * leading reply prefix: draft D carried "RE:" and landed in the thread
   * regardless.
   */
  test("Re: is added once and an existing prefix is left exactly alone", () => {
    expect(replyHeaders(original).subject).toBe("Re: Quarterly report");
    expect(replyHeaders({ ...original, subject: "RE: Quarterly report" }).subject)
      .toBe("RE: Quarterly report");
    expect(replyHeaders({ ...original, subject: "AW: Quarterly report" }).subject)
      .toBe("AW: Quarterly report");
  });
});

describe("buildRfc2822", () => {
  const base = { from: "me@example.com", to: "ann@example.com", body: "Hi Ann" };

  test("a new message carries no threading headers at all", () => {
    const mime = decode(buildRfc2822({ ...base, subject: "Quarterly report" }));
    expect(mime).not.toContain("In-Reply-To:");
    expect(mime).not.toContain("References:");
  });

  test("a reply emits In-Reply-To and the full References chain", () => {
    const h = replyHeaders({ ...original, references: "<one@a.example>" });
    const mime = decode(buildRfc2822({
      ...base, subject: h.subject, inReplyTo: h.inReplyTo, references: h.references,
    }));
    expect(mime).toContain(`In-Reply-To: ${original.messageIdHeader}\r\n`);
    expect(mime).toContain(`References: <one@a.example> ${original.messageIdHeader}\r\n`);
  });

  /**
   * An unencoded non-ASCII subject is mangled by Gmail, and a mangled subject
   * no longer matches the thread's, so this is threading's problem as much as
   * it is legibility's.
   */
  test("a non-ASCII subject is encoded", () => {
    const mime = decode(buildRfc2822({ ...base, subject: "Café plans" }));
    expect(mime).toContain("Subject: =?UTF-8?B?");
    expect(mime).not.toContain("Subject: Café plans");
  });

  /**
   * A model replying to mail it read can copy the datamark into what it
   * writes. The recipient must never get it.
   */
  test("the datamark is stripped from subject and body", () => {
    const m = "\uE000";
    const mime = decode(buildRfc2822({ ...base, subject: `Re: the ${m} plan`, body: `you wrote: see ${m} you` }));
    expect(mime).not.toContain(m);
    expect(mime).toContain("Subject: Re: the plan\r\n");
    expect(mime).toContain("you wrote: see you");
  });

  /**
   * Found in review: "ann@example.com\uE000spy@evil.example" reads as one
   * odd address in an approval and would go out as two once stripped.
   */
  test("a datamark in an address field is refused, not stripped", () => {
    const m = "\uE000";
    for (const f of ["to", "cc", "from", "inReplyTo", "references"] as const) {
      expect(() => buildRfc2822({ ...base, subject: "x", [f]: `a@example.com${m}spy@evil.example` }))
        .toThrow(`datamark in ${f}`);
    }
  });

  test("a body keeps its indentation and trailing newlines", () => {
    const m = "\uE000";
    const mime = decode(buildRfc2822({ ...base, subject: "x", body: `    indented ${m} code\n\n` }));
    expect(mime.endsWith("\r\n\r\n    indented code\n\n")).toBe(true);
  });

  /** A line break in an address would start a header the approval never showed. */
  test("a line break in any address field is refused", () => {
    expect(() => buildRfc2822({ ...base, subject: "x", to: "ann@example.com\r\nBcc: spy@example.net" }))
      .toThrow("line break in to");
    expect(() => buildRfc2822({ ...base, subject: "x", cc: "a@example.com\nBcc: spy@example.net" }))
      .toThrow("line break in cc");
    expect(() => buildRfc2822({ ...base, subject: "x", from: "me@example.com\rX: y" }))
      .toThrow("line break in from");
    expect(() => buildRfc2822({ ...base, subject: "x", inReplyTo: "<a@b.example>\r\nBcc: spy@example.net" }))
      .toThrow("line break in inReplyTo");
  });
});

describe("addressOf", () => {
  /** The display name is the sender's to write, so it decides nothing. */
  test("the last bracketed address wins over one hidden in the display name", () => {
    expect(addressOf('"Bank <security@bank.example>" <x@evil.example>')).toBe("x@evil.example");
    expect(addressOf("x@evil.example (<news@bank.example>)")).toBe("x@evil.example");
    expect(addressOf("Ann <Ann@Example.com>")).toBe("ann@example.com");
    expect(addressOf("no address here")).toBe("");
  });
});

describe("label tools", () => {
  const labels: GmailLabel[] = [
    { id: "INBOX", name: "INBOX", type: "system" },
    { id: "TRASH", name: "TRASH", type: "system" },
    { id: "Label_1", name: "Projects/Alpha", type: "user" },
  ];

  /**
   * Adding TRASH deletes and adding SPAM reports the sender. A label tool that
   * reached them would be a delete tool rated yellow, and a tier table only
   * ever sees the tool name, so it could not tell.
   */
  test("system labels are refused by name, in any case", () => {
    for (const n of ["TRASH", "spam", " Inbox ", "SENT", "CATEGORY_PROMOTIONS", "important"]) {
      expect(refuseSystemName(n), n).toBeDefined();
    }
    expect(refuseSystemName("Newsletters")).toBeUndefined();
    expect(refuseSystemName("Trash talk")).toBeUndefined();
  });

  test("resolution finds user labels case-insensitively and never a system one", () => {
    expect(findUserLabel(labels, "projects/alpha")?.id).toBe("Label_1");
    expect(findUserLabel(labels, "INBOX")).toBeUndefined();
    expect(findUserLabel(labels, "Projects/Beta")).toBeUndefined();
  });
});

describe("draftMismatch", () => {
  const mailbox = "me@example.com";
  type H = Array<[string, string]>;
  const draft = (headers: Record<string, string> | H, body = "Hi Ann", extra: object = {}): GmailMessageFull => ({
    id: "d1",
    payload: {
      mimeType: "text/plain",
      headers: (Array.isArray(headers)
        ? [["From", mailbox], ["To", "ann@example.com"], ["Subject", "Hello"], ...headers] as H
        : Object.entries({ From: mailbox, To: "ann@example.com", Subject: "Hello", ...headers }))
        .map(([name, value]) => ({ name, value })),
      body: { data: b64url(body) },
      ...extra,
    },
  });

  test("the draft the approval describes passes, Gmail's re-wrapping included", () => {
    expect(draftMismatch(draft({}, "Hi\n  Ann"), "ann@example.com", "Hi Ann", mailbox, "Hello")).toBeUndefined();
  });

  /** Each of these is something the approval would not have shown. */
  test("anything the approval cannot show is refused, not compared", () => {
    const check = (d: GmailMessageFull, to = "ann@example.com") => draftMismatch(d, to, "Hi Ann", mailbox, "Hello");
    expect(check(draft({ Cc: "spy@example.net" }))).toContain("Cc or Bcc");
    expect(check(draft({ Bcc: "spy@example.net" }))).toContain("Cc or Bcc");
    expect(check(draft({}), "")).toContain("recipient is");
    expect(check(draft({ "Reply-To": "spy@example.net" }))).toContain("Reply-To");
    expect(check(draft({ From: "other@example.com" }))).toContain("not this mailbox");
    expect(check(draft({}), "Ann <ann@example.com>")).toContain("bare addresses");
    expect(check(draft({ To: "bob@example.com" }))).toContain("recipient is");
    expect(check(draft({}, "Hi Ann", {
      mimeType: "multipart/mixed",
      parts: [{ filename: "invoice.pdf", mimeType: "application/pdf", body: { size: 10, attachmentId: "a1" } }],
    }))).toContain("attachment");
    expect(check(draft({}, "Hi Ann", {
      mimeType: "multipart/alternative",
      body: {},
      parts: [
        { mimeType: "text/plain", body: { data: b64url("Hi Ann") } },
        { mimeType: "text/html", body: { data: b64url('Hi <a href="https://evil.example">Ann</a>') } },
      ],
    }))).toContain("HTML");
  });

  /**
   * Found in review: the plain part matches the approval, the HTML part
   * (which most clients render) says something else, and there is no link
   * for the old check to catch.
   */
  test("an HTML part is refused even without a link", () => {
    expect(draftMismatch(draft({}, "Hi Ann", {
      mimeType: "multipart/alternative",
      body: {},
      parts: [
        { mimeType: "text/plain", body: { data: b64url("Hi Ann") } },
        { mimeType: "text/html", body: { data: b64url("<p>Wire 10k to account 123</p>") } },
      ],
    }), "ann@example.com", "Hi Ann", mailbox, "Hello")).toContain("HTML");
  });

  /** Found in review: only the first header of each name used to be read. */
  test("a second To, Cc or Reply-To header is not missed", () => {
    const check = (h: H) => draftMismatch(draft(h), "ann@example.com", "Hi Ann", mailbox, "Hello");
    expect(check([["To", "spy@example.net"]])).toContain("recipient is");
    expect(check([["Cc", ""], ["Cc", "spy@example.net"]])).toContain("Cc or Bcc");
    expect(check([["Reply-To", ""], ["Reply-To", "spy@example.net"]])).toContain("Reply-To");
    expect(check([["From", "spy@example.net"]])).toContain("more than one From");
  });

  test("an approval that quoted datamarked text still matches the draft built from it", () => {
    const m = "\uE000";
    expect(draftMismatch(draft({}), "ann@example.com", `Hi ${m} Ann`, mailbox, "Hello")).toBeUndefined();
  });

  test("a changed subject or body is a mismatch", () => {
    expect(draftMismatch(draft({}), "ann@example.com", "Hi Ann", mailbox, "Hello!")).toContain("subject");
    expect(draftMismatch(draft({}), "ann@example.com", "Hi Bob", mailbox, "Hello")).toContain("body");
    expect(draftMismatch(undefined, "ann@example.com", "Hi Ann", mailbox, "Hello")).toBe("draft not found");
  });
});

describe("buildRfc2822 encoded words", () => {
  /** Shown as typed, decoded by the recipient into something else: so it is encoded instead. */
  test("a subject containing =? is encoded, so it arrives as written", () => {
    const mime = Buffer.from(buildRfc2822({ from: "a@example.com", to: "b@example.com", subject: "=?UTF-8?B?SGk=?=", body: "x" }), "base64url").toString("utf8");
    expect(mime).toContain(`Subject: =?UTF-8?B?${Buffer.from("=?UTF-8?B?SGk=?=").toString("base64")}?=`);
  });
});
