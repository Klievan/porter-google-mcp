// ─── The Approver ───────────────────────────────────────────────────────────
// Every tool that changes something asks an Approver first. docs/plan.md
// ("Approver") has the design; the short version:
//
// - green reads run. yellow (reversible, stays in the mailbox) and red (goes
//   out the door, or cannot be taken back) call decide() with a complete
//   description of the effect, and run only on an exact "allow".
// - The gate cannot fail open. A throw, a timeout, undefined, "yes",
//   {allow: true}: all deny. The code this came from once sent an email it
//   had been told to deny, because a hook threw and the throw was read as
//   "no objection".
// - Closed by default. Without an Approver there are no write tools at all,
//   and an Approver can also keep tools from being registered: a model uses
//   the nearest tool that looks close enough, so a missing tool is safer
//   than one that always refuses.
//
// A host app passes its own Approver to buildServer(); the built-ins below
// cover the rest. yellow reaches a custom Approver too, so it can escalate
// (for example, treat yellow as red when the request came from external
// content).

export type Tier = "green" | "yellow" | "red";
export type WriteTier = Exclude<Tier, "green">;

export interface Action {
  /** The tool's name, e.g. "draft_email". */
  tool: string;
  tier: WriteTier;
  /** The mailbox it acts in. */
  account: string;
  /** Everything the effect touches, written for a person: no summaries. */
  description: string;
}

/** What the session knows about the client, for deciding what to offer. */
export interface ClientContext {
  /** The client declared MCP elicitation, so it can ask its human. */
  canElicit: boolean;
}

/** The human's answer to an elicitation, as the client returned it. */
export interface ElicitAnswer {
  action: string;
  content?: Record<string, unknown>;
}

/**
 * What decide() gets besides the action: the client, and a way to ask its
 * human when it can. elicit is bound to this session and this call, so an
 * Approver shared across sessions never asks the wrong person.
 */
export interface Session extends ClientContext {
  elicit?: (message: string) => Promise<ElicitAnswer>;
}

export interface Approver {
  readonly name: string;
  /**
   * Whether tools of this tier are registered at all in a session. Only an
   * exact true registers them; a method that is absent means yes. Asked
   * once per session, after the client said what it can do.
   */
  offers?(tier: WriteTier, client: ClientContext): boolean;
  /** "allow" runs the action. Anything else, including a throw, denies. */
  decide(action: Readonly<Action>, session: Session): unknown;
}

const TEN_MINUTES = 10 * 60_000;

/**
 * The only way a write gets permission. True on an exact "allow" within the
 * time limit, false on everything else. The Approver gets a frozen copy, so
 * it cannot change what it was asked about after the fact.
 */
export async function approve(
  approver: Approver, action: Action,
  opts: { timeoutMs?: number; signal?: AbortSignal; session?: Session } = {},
): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  try {
    // The client gave up (cancelled, or its own timeout ran out): the model
    // has been told the call failed, so acting now would surprise everyone
    // and a retry would do it twice.
    if (opts.signal?.aborted) return false;
    const decision = await Promise.race([
      Promise.resolve().then(() => approver.decide(Object.freeze({ ...action }), opts.session ?? { canElicit: false })),
      new Promise((resolve) => { timer = setTimeout(() => resolve("timeout"), opts.timeoutMs ?? TEN_MINUTES); }),
      new Promise((resolve) => { onAbort = () => resolve("aborted"); opts.signal?.addEventListener("abort", onAbort); }),
    ]);
    return decision === "allow" && !opts.signal?.aborted;
  } catch (e) {
    // Still a deny; logged so an operator can see why every write fails.
    console.error(`porter: the ${approver.name} approver threw, so ${action.tool} was denied: ${String(e).slice(0, 200)}`);
    return false;
  } finally {
    clearTimeout(timer);
    if (onAbort) opts.signal?.removeEventListener("abort", onAbort);
  }
}

// ─── Built in ───────────────────────────────────────────────────────────────

/** Nothing changes. No write tool is registered. */
export const denyApprover: Approver = {
  name: "deny",
  offers: () => false,
  decide: () => "deny",
};

/**
 * Drafts, labels and the like run; nothing that leaves is even offered. The
 * human presses Send in Gmail.
 */
export const draftsOnlyApprover: Approver = {
  name: "drafts-only",
  offers: (tier) => tier === "yellow",
  decide: (a) => (a.tier === "yellow" ? "allow" : "deny"),
};

/** Everything runs. Explicit opt-in only, for a host that gates elsewhere. */
export const allowApprover: Approver = {
  name: "allow",
  decide: () => "allow",
};

/**
 * The default once writes are on: yellow runs, red asks the human in the
 * client. Red is offered only where the client can ask, which today means
 * elicitation; the MCP Apps approval card follows the spike. Elsewhere the
 * send tools are not registered and the model can only draft.
 *
 * Allow only on accept with approve exactly true. Decline, cancel, an
 * accept without the box ticked, or a string "true" all deny.
 */
export const askApprover: Approver = {
  name: "ask",
  offers: (tier, client) => tier === "yellow" || client.canElicit,
  async decide(a, session) {
    if (a.tier === "yellow") return "allow";
    if (!session.elicit) return "deny"; // checked again here, not only at registration
    const answer = await session.elicit(a.description);
    return answer.action === "accept" && answer.content?.approve === true ? "allow" : "deny";
  },
};

/**
 * The bin's choice, from the environment. Writes stay off unless
 * PORTER_WRITES=on; PORTER_APPROVER then picks the Approver, ask by default.
 * An unknown value stops the server rather than fall back to anything.
 */
export function approverFromEnv(env: Record<string, string | undefined> = process.env): Approver | undefined {
  const writes = (env.PORTER_WRITES ?? "").trim().toLowerCase();
  if (!writes || writes === "off") return undefined;
  if (writes !== "on") throw new Error(`PORTER_WRITES must be on or off, not "${env.PORTER_WRITES}"`);
  const name = (env.PORTER_APPROVER ?? "ask").trim().toLowerCase();
  const found = [askApprover, draftsOnlyApprover, denyApprover, allowApprover].find((a) => a.name === name);
  if (!found) throw new Error(`PORTER_APPROVER must be ask, drafts-only, deny or allow, not "${env.PORTER_APPROVER}"`);
  return found;
}
