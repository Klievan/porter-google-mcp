/**
 * The consent flow with Google faked. Accounts land in a temp dir; every
 * address and secret is synthetic.
 */
import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listAccounts, loadCredentials } from "./auth.ts";
import { codeFromRedirect, finishConsent, parseClientJson, scopesFor, startConsent } from "./consent.ts";

const dir = mkdtempSync(join(tmpdir(), "porter-consent-"));
beforeEach(() => {
  process.env.PORTER_CREDENTIALS_DIR = join(dir, "credentials");
  process.env.PORTER_ACCOUNTS_FILE = join(dir, "accounts.json");
  rmSync(join(dir, "accounts.json"), { force: true });
});
const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const client = { clientId: "id.apps.example", clientSecret: "secret" };
const REDIRECT = "http://127.0.0.1:5555/callback";

let tokenRequest: URLSearchParams | null = null;
function fakeGoogle(token: Record<string, unknown>, userinfo: Record<string, unknown> | number) {
  tokenRequest = null;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.startsWith("https://oauth2.googleapis.com/token")) {
      tokenRequest = new URLSearchParams(String(init?.body));
      return new Response(JSON.stringify(token), { status: "error" in token ? 400 : 200 });
    }
    if (url.startsWith("https://openidconnect.googleapis.com/v1/userinfo")) {
      return typeof userinfo === "number"
        ? new Response("{}", { status: userinfo })
        : new Response(JSON.stringify(userinfo), { status: 200 });
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
}
const granted = (readOnly = false) => scopesFor(readOnly).join(" ");

describe("parseClientJson", () => {
  test("takes a Desktop client and refuses a Web one with a pointer", () => {
    expect(parseClientJson(JSON.stringify({ installed: { client_id: "a", client_secret: "b" } }))).toEqual({ clientId: "a", clientSecret: "b" });
    expect(() => parseClientJson(JSON.stringify({ web: { client_id: "a", client_secret: "b" } }))).toThrow(/Desktop app/);
    expect(() => parseClientJson("not json")).toThrow(/not JSON/);
  });
});

describe("startConsent", () => {
  test("asks for offline access with PKCE, and only the read scopes when read-only", () => {
    const req = startConsent(client, REDIRECT, { readOnly: true });
    const p = new URL(req.url).searchParams;
    expect(p.get("access_type")).toBe("offline");
    expect(p.get("code_challenge_method")).toBe("S256");
    expect(p.get("code_challenge")).toBe(createHash("sha256").update(req.verifier).digest("base64url"));
    expect(p.get("state")).toBe(req.state);
    expect(p.get("scope")).toContain("gmail.readonly");
    expect(p.get("scope")).not.toContain("gmail.modify");
  });
});

describe("codeFromRedirect", () => {
  /** A stale tab, or another local process, must not complete this request. */
  test("refuses a redirect whose state is not this request's", () => {
    const url = new URL(`${REDIRECT}?code=c&state=other`);
    expect(() => codeFromRedirect(url, "mine")).toThrow(/state/);
    expect(codeFromRedirect(new URL(`${REDIRECT}?code=c&state=mine`), "mine")).toBe("c");
    expect(() => codeFromRedirect(new URL(`${REDIRECT}?error=access_denied&state=mine`), "mine")).toThrow(/not granted/);
  });
});

describe("finishConsent", () => {
  test("stores the account Google names, with the verifier sent along", async () => {
    const req = startConsent(client, REDIRECT);
    fakeGoogle({ access_token: "a", refresh_token: "r", scope: granted() }, { email: "ann@example.com", email_verified: true });
    expect((await finishConsent(client, req, "code")).email).toBe("ann@example.com");
    expect(tokenRequest?.get("code_verifier")).toBe(req.verifier);
    expect(await listAccounts()).toEqual(["ann@example.com"]);
    expect((await loadCredentials("ann@example.com")).refresh_token).toBe("r");
  });

  /** The original fell back to the login hint here and could file a token under the wrong address. */
  test("saves nothing when it cannot tell who granted access", async () => {
    const req = startConsent(client, REDIRECT, { loginHint: "ann@example.com" });
    fakeGoogle({ access_token: "a", refresh_token: "r", scope: granted() }, 500);
    await expect(finishConsent(client, req, "code")).rejects.toThrow(/which account/);
    expect(await listAccounts().catch(() => [])).toEqual([]);
  });

  /** It would save fine and then fail on first use. */
  test("refuses a grant with a scope unticked, and names it", async () => {
    const req = startConsent(client, REDIRECT);
    fakeGoogle({ access_token: "a", refresh_token: "r", scope: granted().replace(/\S*calendar\S*/, "") }, { email: "ann@example.com" });
    await expect(finishConsent(client, req, "code")).rejects.toThrow(/Missing: calendar/);
    expect(await listAccounts().catch(() => [])).toEqual([]);
  });

  test("refuses a grant without a refresh token", async () => {
    fakeGoogle({ access_token: "a", scope: granted() }, { email: "ann@example.com" });
    await expect(finishConsent(client, startConsent(client, REDIRECT), "code")).rejects.toThrow(/no refresh token/);
  });

  test("passes Google's own error through", async () => {
    fakeGoogle({ error: "invalid_grant", error_description: "Bad Request" }, { email: "ann@example.com" });
    await expect(finishConsent(client, startConsent(client, REDIRECT), "code")).rejects.toThrow(/Bad Request/);
  });
});
