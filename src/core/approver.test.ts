import { describe, expect, test } from "bun:test";
import { approve, approverFromEnv, askApprover, denyApprover, draftsOnlyApprover, type Action, type Approver } from "./approver.ts";

const action: Action = { tool: "draft_email", tier: "yellow", account: "ann@example.com", description: "x" };
const with_ = (decide: Approver["decide"]): Approver => ({ name: "t", decide });

describe("approve", () => {
  /** The original sent a denied email because a throwing hook read as "no objection". */
  test("only an exact allow allows; everything else denies", async () => {
    expect(await approve(with_(() => "allow"), action)).toBe(true);
    expect(await approve(with_(async () => "allow"), action)).toBe(true);
    for (const answer of [undefined, null, "yes", "ALLOW", true, { allow: true }, ["allow"]]) {
      expect(await approve(with_(() => answer), action), String(answer)).toBe(false);
    }
  });

  test("a throw, sync or async, denies", async () => {
    expect(await approve(with_(() => { throw new Error("boom"); }), action)).toBe(false);
    expect(await approve(with_(async () => { throw new Error("boom"); }), action)).toBe(false);
  });

  test("no answer in time denies", async () => {
    expect(await approve(with_(() => new Promise(() => {})), action, { timeoutMs: 20 })).toBe(false);
  });

  /** The model was already told the call failed; acting now would surprise it and a retry would repeat it. */
  test("a client that gave up denies, even if the approver then allows", async () => {
    const ctl = new AbortController();
    const slow = with_(() => new Promise((r) => setTimeout(() => r("allow"), 30)));
    const p = approve(slow, action, { signal: ctl.signal });
    ctl.abort();
    expect(await p).toBe(false);
    expect(await approve(with_(() => "allow"), action, { signal: AbortSignal.abort() })).toBe(false);
  });

  test("the approver cannot change what it was asked about", async () => {
    const original = { ...action };
    await approve(with_((a) => { try { (a as Action).description = "changed"; } catch {} return "deny"; }), original);
    expect(original.description).toBe("x");
  });
});

describe("built-in approvers", () => {
  const client = { canElicit: true };
  test("deny offers nothing, drafts-only yellow only, ask red only where it can ask", () => {
    expect(denyApprover.offers!("yellow", client)).toBe(false);
    expect(draftsOnlyApprover.offers!("yellow", client)).toBe(true);
    expect(draftsOnlyApprover.offers!("red", client)).toBe(false);
    expect(askApprover.offers!("red", client)).toBe(true);
    expect(askApprover.offers!("red", { canElicit: false })).toBe(false);
  });

  const red: Action = { ...action, tier: "red", tool: "send_email" };
  const answering = (answer: unknown) => ({ canElicit: true, elicit: async () => answer as any });

  test("ask sends only on accept with approve exactly true", async () => {
    expect(await approve(askApprover, red, { session: answering({ action: "accept", content: { approve: true } }) })).toBe(true);
    for (const answer of [
      { action: "decline" }, { action: "cancel" }, { action: "accept" }, { action: "accept", content: {} },
      { action: "accept", content: { approve: false } }, { action: "accept", content: { approve: "true" } },
      { action: "accept", content: { approve: 1 } }, undefined,
    ]) {
      expect(await approve(askApprover, red, { session: answering(answer) }), JSON.stringify(answer)).toBe(false);
    }
  });

  test("ask denies red when the session cannot ask, or the asking throws", async () => {
    expect(await approve(askApprover, red, { session: { canElicit: false } })).toBe(false);
    expect(await approve(askApprover, red)).toBe(false);
    expect(await approve(askApprover, red, { session: { canElicit: true, elicit: async () => { throw new Error("x"); } } })).toBe(false);
  });

  test("ask shows the human the whole description", async () => {
    let shown = "";
    await approve(askApprover, { ...red, description: "To: b@example.com\n\nevery\nline" }, {
      session: { canElicit: true, elicit: async (m) => { shown = m; return { action: "decline" }; } },
    });
    expect(shown).toBe("To: b@example.com\n\nevery\nline");
  });
});

describe("approverFromEnv", () => {
  test("writes are off unless turned on, and ask is the default once they are", () => {
    expect(approverFromEnv({})).toBeUndefined();
    expect(approverFromEnv({ PORTER_WRITES: "off", PORTER_APPROVER: "allow" })).toBeUndefined();
    expect(approverFromEnv({ PORTER_WRITES: "on" })?.name).toBe("ask");
  });

  /** A typo must stop the server, never fall back to something more permissive. */
  test("an unknown value throws", () => {
    expect(() => approverFromEnv({ PORTER_WRITES: "yes" })).toThrow(/on or off/);
    expect(() => approverFromEnv({ PORTER_WRITES: "on", PORTER_APPROVER: "alow" })).toThrow(/must be/);
  });
});
