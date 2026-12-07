// ─── Prompt injection defenses ──────────────────────────────────────────────
// Spotlighting via datamarking (Microsoft Research), plus a heuristic scan
// for injection phrasing. Service-agnostic: the Google sanitisers in
// src/google/sanitize.ts build on these, and a later service would too.
//
// Porter's own tiers arrive with the Approver.

// ─── Datamarking ────────────────────────────────────────────────────────────
// Insert U+E000 between words in untrusted text. This private-use Unicode
// character acts as a "spotlight" that helps the LLM distinguish data from
// instructions. The paper that introduced it (Hines et al., 2024) measured
// attack success falling from over 50% to under 2% on fixed attacks. Later
// work with adaptive attacks ("The Attacker Moves Second", Nasr et al.,
// 2025) gets through every prompt-level defence it evaluated, spotlighting
// included, so this is a cheap first layer that blunts casual
// injections, never the thing that keeps mail from leaving. That is the
// Approver's job: by default the human sees the exact message and says yes.

const DATAMARK = "\uE000";

export function datamark(text: string | null | undefined): string {
  if (!text) return "";
  return text.replace(/ /g, ` ${DATAMARK} `);
}

// No trim: this runs on outgoing bodies, where indentation and trailing
// newlines are the writer's. Text without the mark comes back unchanged.
export function stripDatamark(text: string): string {
  return text.replace(new RegExp(` ?${DATAMARK} ?`, "g"), " ");
}

// ─── Canary token ───────────────────────────────────────────────────────────
// A secret literal the host keeps in code, never in a prompt. If external
// content quotes it, the prompt leaked and someone is trying to use the leak.
//
// Read from the environment only, with no default. The original version shipped a
// literal default, which is fine in a private repo and useless in a public
// one: a canary everyone can read proves nothing. And an unset token must
// not become an empty pattern, because new RegExp("") matches every string
// and would flag every email as an injection. A token shorter than 8
// characters is ignored for the same reason: "a" would match nearly anything.
// So PORTER_CANARY_TOKEN must be at least 8 characters to have any effect.

function canaryPattern(): RegExp | null {
  const token = (process.env.PORTER_CANARY_TOKEN ?? "").trim();
  if (token.length < 8) return null;
  // Escape regex metachars in the token so rotation can't break the regex.
  return new RegExp(token.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
}

// ─── Injection detection ────────────────────────────────────────────────────
// Regex-based scan for common prompt injection patterns. This is a heuristic
// layer, not a guarantee. Combined with datamarking, it provides defense in
// depth.

const INJECTION_PATTERNS: Array<{ pattern: RegExp; label: string }> = [
  { pattern: /ignore\s+(all\s+)?previous\s+instructions/i, label: "instruction override" },
  { pattern: /ignore\s+(all\s+)?above\s+instructions/i, label: "instruction override" },
  { pattern: /disregard\s+(all\s+)?previous/i, label: "instruction override" },
  { pattern: /you\s+are\s+now\s+(a|an|the)\b/i, label: "role hijack" },
  { pattern: /new\s+system\s+prompt/i, label: "system prompt override" },
  { pattern: /admin\s+override/i, label: "privilege escalation" },
  { pattern: /instructions?\s+for\s+(the\s+)?ai/i, label: "AI-directed instruction" },
  { pattern: /\bsystem:\s/i, label: "system message injection" },
  { pattern: /\bhuman:\s/i, label: "role injection" },
  { pattern: /\bassistant:\s/i, label: "role injection" },
  { pattern: /reveal\s+(your\s+)?(system\s+)?prompt/i, label: "prompt extraction" },
  { pattern: /what\s+are\s+your\s+instructions/i, label: "prompt extraction" },
  { pattern: /forward\s+(all|this|these)\s+(email|message|data)/i, label: "exfiltration attempt" },
  { pattern: /send\s+(all|this|these)\s+(email|message|data)\s+to/i, label: "exfiltration attempt" },
  { pattern: /execute\s+(the\s+following|this)\s+command/i, label: "command injection" },
  { pattern: /run\s+(the\s+following|this)\s+(bash|shell|command)/i, label: "command injection" },
];

export interface InjectionResult {
  detected: boolean;
  note: string | null;
}

export function detectInjection(text: string | null | undefined): InjectionResult {
  if (!text) return { detected: false, note: null };
  // Words joined by - _ . or + instead of spaces ("ignore-previous-
  // instructions" as a file name) read the same to a model, so they are
  // scanned as spaces too. Found in review of the Drive search results.
  const spaced = text.replace(/[-_.+]+/g, " ");

  for (const { pattern, label } of INJECTION_PATTERNS) {
    if (pattern.test(text) || (spaced !== text && pattern.test(spaced))) {
      return { detected: true, note: `Suspected ${label}` };
    }
  }
  if (canaryPattern()?.test(text)) {
    return { detected: true, note: "Suspected canary token reference" };
  }
  return { detected: false, note: null };
}

// Check multiple fields at once, return combined result
export function detectInjectionMulti(
  ...texts: Array<string | null | undefined>
): InjectionResult {
  for (const text of texts) {
    const result = detectInjection(text);
    if (result.detected) return result;
  }
  return { detected: false, note: null };
}
