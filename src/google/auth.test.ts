import { afterAll, afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Point auth.ts at an empty temp dir before anything runs, so no test can
// ever read real credentials or reach Google with them.
const dir = mkdtempSync(join(tmpdir(), "porter-auth-"));
process.env.PORTER_CREDENTIALS_DIR = join(dir, "credentials");
process.env.PORTER_ACCOUNTS_FILE = join(dir, "accounts.json");
const auth = await import("./auth.ts");

const realFetch = globalThis.fetch;
beforeEach(() => {
  // auth.ts reads the paths per call, and another test file may have
  // pointed them elsewhere since this one loaded.
  process.env.PORTER_CREDENTIALS_DIR = join(dir, "credentials");
  process.env.PORTER_ACCOUNTS_FILE = join(dir, "accounts.json");
  delete process.env.PORTER_ALLOWED_ACCOUNTS;
});
afterEach(() => {
  delete process.env.PORTER_ALLOWED_ACCOUNTS;
  globalThis.fetch = realFetch;
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("credentialsFileName", () => {
  /** The address comes from a grant or a tool argument, so it must not name a path. */
  test("encodes the address and cannot leave the credentials directory", () => {
    expect(auth.credentialsFileName("you.name@example.com")).toBe("you_dot_name_at_example_dot_com.json");
    expect(auth.credentialsFileName("../../etc/passwd@x.example")).not.toContain("/");
    expect(auth.credentialsFileName("..\\..\\x@y.example")).not.toContain("\\");
  });
});

describe("account allowlist", () => {
  test("unset allows any account; set, only the listed ones, case-insensitively", () => {
    expect(auth.isAccountAllowed("anyone@example.com")).toBe(true);
    process.env.PORTER_ALLOWED_ACCOUNTS = "Work@Example.com, team@example.com";
    expect(auth.isAccountAllowed("work@example.com")).toBe(true);
    expect(auth.isAccountAllowed("personal@example.org")).toBe(false);
  });

  /** Refused before any file is read: the refresh token itself is at stake. */
  test("tokens and credential files for an account outside the list are refused", async () => {
    process.env.PORTER_ALLOWED_ACCOUNTS = "work@example.com";
    const outside = "personal@example.org";
    await expect(auth.getAccessToken(outside)).rejects.toThrow("not in PORTER_ALLOWED_ACCOUNTS");
    await expect(auth.loadCredentials(outside)).rejects.toThrow("not in PORTER_ALLOWED_ACCOUNTS");
    await expect(auth.saveCredentials({
      email: outside, clientId: "c", clientSecret: "s", refreshToken: "r", scopes: [],
    })).rejects.toThrow("not in PORTER_ALLOWED_ACCOUNTS");
  });
});

describe("API helpers", () => {
  const email = "me@example.com";
  type Seen = { url: string; method: string; headers: Record<string, string>; body?: string };
  let seen: Seen[] = [];

  /** Google answers the token refresh, then every API call with `status`. */
  function fakeGoogle(status: number, json: unknown = {}) {
    seen = [];
    globalThis.fetch = mock(async (url: string | URL | Request, init?: RequestInit) => {
      const u = String(url);
      if (u.includes("oauth2.googleapis.com")) {
        return new Response(JSON.stringify({ access_token: "tok", expires_in: 3600, token_type: "Bearer" }));
      }
      seen.push({
        url: u, method: init?.method ?? "GET",
        headers: (init?.headers ?? {}) as Record<string, string>, body: init?.body as string | undefined,
      });
      return new Response(status === 204 ? null : JSON.stringify(json), { status });
    }) as unknown as typeof fetch;
  }

  beforeEach(async () => {
    fakeGoogle(200);
    await auth.saveCredentials({ email, clientId: "c", clientSecret: "s", refreshToken: "r", scopes: [] });
  });

  test("GET sends the token, encodes params, and has no body or Content-Type", async () => {
    fakeGoogle(200, { messages: [] });
    expect(await auth.gmailFetch(email, "messages", { q: "from:a@b.example is:unread" })).toEqual({ messages: [] });
    expect(seen[0]!.url).toBe("https://gmail.googleapis.com/gmail/v1/users/me/messages?q=from%3Aa%40b.example+is%3Aunread");
    expect(seen[0]!.headers.Authorization).toBe("Bearer tok");
    expect(seen[0]!.headers["Content-Type"]).toBeUndefined();
    expect(seen[0]!.body).toBeUndefined();
  });

  test("writes send JSON with a Content-Type", async () => {
    await auth.calendarPatch(email, "calendars/primary/events/e1", { summary: "x" });
    expect(seen[0]!.method).toBe("PATCH");
    expect(seen[0]!.headers["Content-Type"]).toBe("application/json");
    expect(seen[0]!.body).toBe('{"summary":"x"}');
  });

  /** "Already gone" is success for a delete, but only the service's own code for it. */
  test("DELETE accepts already-gone per service and nothing else", async () => {
    for (const s of [204, 404]) { fakeGoogle(s); await auth.gmailDelete(email, "drafts/d1"); }
    for (const s of [204, 410]) { fakeGoogle(s); await auth.calendarDelete(email, "calendars/primary/events/e1"); }
    fakeGoogle(410);
    await expect(auth.gmailDelete(email, "drafts/d1")).rejects.toThrow("Gmail API DELETE error (drafts/d1): 410");
    fakeGoogle(404);
    await expect(auth.calendarDelete(email, "x")).rejects.toThrow("Calendar API DELETE error (x): 404");
  });

  /** isAuthError matches on this text, so its shape is part of the contract. */
  test("errors carry status and body, and auth failures are recognised", async () => {
    fakeGoogle(401, { error: "unauthorized" });
    const err = await auth.gmailFetch(email, "labels").catch((e) => e);
    expect(String(err)).toContain("Gmail API error (labels): 401");
    expect(auth.isAuthError(err)).toBe(true);
    expect(auth.isAuthError(new Error("Token refresh failed for x: 400 invalid_grant"))).toBe(true);
    expect(auth.isAuthError(new Error("ENOENT: no such file"))).toBe(true);
    expect(auth.isAuthError(new Error("Gmail API error (x): 500 backend"))).toBe(false);
  });
});

describe("tokens at rest", () => {
  test("a saved token is not readable in the file, and loads back", async () => {
    const { readFileSync } = await import("node:fs");
    await auth.saveCredentials({ email: "enc@example.com", clientId: "c", clientSecret: "s", refreshToken: "rt-secret-value", scopes: [] });
    const onDisk = readFileSync(join(dir, "credentials", auth.credentialsFileName("enc@example.com")), "utf8");
    expect(onDisk).not.toContain("rt-secret-value");
    expect(onDisk).not.toContain("\"s\"");
    expect((await auth.loadCredentials("enc@example.com")).refresh_token).toBe("rt-secret-value");
  });

  /** Older code wrote plain JSON; it stays in the clear only until first use. */
  test("a plain token file from before is sealed the first time it is read", async () => {
    const { mkdirSync, readFileSync, writeFileSync } = await import("node:fs");
    const file = join(dir, "credentials", auth.credentialsFileName("old@example.com"));
    mkdirSync(join(dir, "credentials"), { recursive: true });
    writeFileSync(file, JSON.stringify({ type: "authorized_user", client_id: "c", client_secret: "s", refresh_token: "rt-old" }));
    expect((await auth.loadCredentials("old@example.com")).refresh_token).toBe("rt-old");
    expect(readFileSync(file, "utf8")).not.toContain("rt-old");
    expect((await auth.loadCredentials("old@example.com")).refresh_token).toBe("rt-old");
  });

  test("one account's file renamed to another's does not load", async () => {
    const { copyFileSync } = await import("node:fs");
    await auth.saveCredentials({ email: "a1@example.com", clientId: "c", clientSecret: "s", refreshToken: "rt-a1", scopes: [] });
    const cdir = join(dir, "credentials");
    copyFileSync(join(cdir, auth.credentialsFileName("a1@example.com")), join(cdir, auth.credentialsFileName("a2@example.com")));
    await expect(auth.loadCredentials("a2@example.com")).rejects.toThrow(/could not be decrypted/);
  });
});

describe("migration when the key cannot be had", () => {
  /** A failed key fetch must leave the plain file exactly as it was, not lose it. */
  test("the plain file is left byte for byte, and the error says why", async () => {
    const { mkdirSync, readFileSync, writeFileSync } = await import("node:fs");
    const file = join(dir, "credentials", auth.credentialsFileName("keep@example.com"));
    mkdirSync(join(dir, "credentials"), { recursive: true });
    const original = JSON.stringify({ type: "authorized_user", client_id: "c", client_secret: "s", refresh_token: "rt-keep" });
    writeFileSync(file, original);
    const saved = process.env.PORTER_KEY_FILE;
    const bad = join(dir, "bad.key");
    writeFileSync(bad, "c2hvcnQ=");
    process.env.PORTER_KEY_FILE = bad;
    try {
      await expect(auth.loadCredentials("keep@example.com")).rejects.toThrow(/damaged/);
      expect(readFileSync(file, "utf8")).toBe(original);
    } finally {
      process.env.PORTER_KEY_FILE = saved!;
    }
  });
});

describe("the key that sealed existing tokens", () => {
  /** The guard against losing every token: a lost key is an error, not a fresh start. */
  test("with tokens sealed and the key gone, saving another account is refused", async () => {
    const { rmSync: rm, mkdtempSync: mk } = await import("node:fs");
    const { forgetTokenKey } = await import("../core/secrets.ts");
    const saved = process.env.PORTER_KEY_FILE;
    const fresh = mk(join(tmpdir(), "porter-lost-"));
    const keyFile = join(fresh, "token.key");
    process.env.PORTER_KEY_FILE = keyFile;
    process.env.PORTER_CREDENTIALS_DIR = join(fresh, "credentials"); // beforeEach restores it
    forgetTokenKey();
    try {
      await auth.saveCredentials({ email: "first@example.com", clientId: "c", clientSecret: "s", refreshToken: "r1", scopes: [] });
      rm(keyFile);
      forgetTokenKey();
      await expect(auth.saveCredentials({ email: "second@example.com", clientId: "c", clientSecret: "s", refreshToken: "r2", scopes: [] }))
        .rejects.toThrow(/sealed tokens exist/);
    } finally {
      process.env.PORTER_KEY_FILE = saved!;
      forgetTokenKey();
    }
  });
});
