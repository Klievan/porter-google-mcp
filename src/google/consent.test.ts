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
let revoked: string | null = null;
function fakeGoogle(token: Record<string, unknown>, userinfo: Record<string, unknown> | number) {
  tokenRequest = null;
  revoked = null;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.startsWith("https://oauth2.googleapis.com/token")) {
      tokenRequest = new URLSearchParams(String(init?.body));
      return new Response(JSON.stringify(token), { status: "error" in token ? 400 : 200 });
    }
    if (url.startsWith("https://oauth2.googleapis.com/revoke")) {
      revoked = new URLSearchParams(String(init?.body)).get("token");
      return new Response("", { status: 200 });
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
    expect(p.get("redirect_uri")).toBe(REDIRECT);
    expect(p.get("prompt")).toBe("consent select_account");
    expect(new URL(startConsent(client, REDIRECT).url).searchParams.get("scope")).toContain("gmail.modify");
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

  /** Anything local can call the port; raw text could repaint the terminal. */
  test("does not echo an error that is not an OAuth error code", () => {
    const url = new URL(REDIRECT);
    url.searchParams.set("error", "\u001b[2J Connected ann@example.com");
    expect(() => codeFromRedirect(url, "x")).toThrow(/^Google returned: an error$/);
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
    expect(revoked).toBeNull();
  });

  /**
   * Found in review: revoking a refused grant ends the whole grant for the
   * account and client, so a refused reconnect would kill the working one.
   */
  test("a refused reconnect leaves the working connection alone", async () => {
    fakeGoogle({ access_token: "a", refresh_token: "old", scope: granted() }, { email: "ann@example.com" });
    await finishConsent(client, startConsent(client, REDIRECT), "code");
    fakeGoogle({ access_token: "a", refresh_token: "new", scope: granted().replace(/\S*calendar\S*/, "") }, { email: "ann@example.com" });
    await expect(finishConsent(client, startConsent(client, REDIRECT), "code")).rejects.toThrow(/Missing/);
    expect(revoked).toBeNull();
    expect((await loadCredentials("ann@example.com")).refresh_token).toBe("old");
  });

  /** A read-only label on a token that can write would be worse than no label. */
  test("refuses a read-only request that came back with write scopes", async () => {
    const req = startConsent(client, REDIRECT, { readOnly: true });
    fakeGoogle({ access_token: "a", refresh_token: "r", scope: `${granted(true)} https://www.googleapis.com/auth/gmail.modify` }, { email: "ann@example.com" });
    await expect(finishConsent(client, req, "code")).rejects.toThrow(/may allow writing/);
    expect(await listAccounts().catch(() => [])).toEqual([]);
  });

  /** Unticking Drive should not cost the account its mail. */
  test("a grant without Drive is accepted", async () => {
    const req = startConsent(client, REDIRECT);
    fakeGoogle({ access_token: "a", refresh_token: "r", scope: granted().replace(/\S*drive\S*/, "") }, { email: "ann@example.com" });
    expect((await finishConsent(client, req, "code")).scopes.some((s) => s.includes("drive"))).toBe(false);
  });

  test("a read-only grant with Drive read is accepted, one with any other write scope is not", async () => {
    fakeGoogle({ access_token: "a", refresh_token: "r", scope: granted(true) }, { email: "ann@example.com" });
    await finishConsent(client, startConsent(client, REDIRECT, { readOnly: true }), "code");
    fakeGoogle({ access_token: "a", refresh_token: "r", scope: `${granted(true)} https://www.googleapis.com/auth/gmail.send` }, { email: "bob@example.com" });
    await expect(finishConsent(client, startConsent(client, REDIRECT, { readOnly: true }), "code")).rejects.toThrow(/gmail.send/);
  });

  test("refuses an unverified address", async () => {
    fakeGoogle({ access_token: "a", refresh_token: "r", scope: granted() }, { email: "ann@example.com", email_verified: false });
    await expect(finishConsent(client, startConsent(client, REDIRECT), "code")).rejects.toThrow(/not a verified/);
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
