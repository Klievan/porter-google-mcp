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
  test("deny offers nothing, drafts-only and ask offer yellow only (for now)", () => {
    expect(denyApprover.offers!("yellow", client)).toBe(false);
    expect(draftsOnlyApprover.offers!("yellow", client)).toBe(true);
    expect(draftsOnlyApprover.offers!("red", client)).toBe(false);
    expect(askApprover.offers!("red", client)).toBe(false);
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
