// ─── Connecting an account ──────────────────────────────────────────────────
// The OAuth consent flow behind `porter-google-mcp add`, for a Desktop OAuth
// client: a loopback redirect to 127.0.0.1 on a free port, with PKCE, which
// is what Google prescribes for installed apps. Ported from the original,
// with three changes:
//
// - The account is whoever Google says granted access, never the login
//   hint. The original fell back to the hint when the userinfo call failed,
//   which would store one person's token under another address.
// - Google's consent screen lets the person untick scopes. A grant without
//   the scopes Porter needs would save fine and then fail on first use, so
//   it is refused here, naming what is missing.
// - PKCE: the redirect lands on a port any local process could also bind
//   or watch, and the verifier makes an intercepted code useless.

import { createHash, randomBytes } from "node:crypto";
import { saveCredentials } from "./auth.ts";

const AUTH_ENDPOINT = "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN_ENDPOINT = "https://oauth2.googleapis.com/token";
const USERINFO = "https://openidconnect.googleapis.com/v1/userinfo";

const G = "https://www.googleapis.com/auth/";
// Only what the tools use. Drive is added with the Drive tools (step 7),
// with a fresh consent per account.
export const SCOPES = {
  full: [`${G}gmail.modify`, `${G}calendar`],
  readOnly: [`${G}gmail.readonly`, `${G}calendar.readonly`],
  identity: ["openid", `${G}userinfo.email`],
};

export function scopesFor(readOnly: boolean): string[] {
  return [...(readOnly ? SCOPES.readOnly : SCOPES.full), ...SCOPES.identity];
}

export interface OAuthClient {
  clientId: string;
  clientSecret: string;
}

/**
 * The JSON the Cloud Console downloads for a Desktop client is
 * {"installed": {...}}. A Web client ({"web": {...}}) needs registered
 * redirect URIs and cannot use an arbitrary loopback port, so it is refused
 * with a pointer instead of failing later at Google.
 */
export function parseClientJson(text: string): OAuthClient {
  let data: { installed?: { client_id?: string; client_secret?: string }; web?: unknown };
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error("The client file is not JSON. Download it again from the Cloud Console (Credentials, your OAuth client, Download JSON).");
  }
  if (data.web && !data.installed) {
    throw new Error("This is a Web application client. Porter needs a Desktop app client: create one under Credentials, Create credentials, OAuth client ID, Desktop app.");
  }
  const c = data.installed;
  if (!c?.client_id || !c.client_secret) throw new Error("The client file has no installed.client_id and client_secret.");
  return { clientId: c.client_id, clientSecret: c.client_secret };
}

export interface ConsentRequest {
  url: string;
  state: string;
  verifier: string;
  redirectUri: string;
  scopes: string[];
}

const b64url = (b: Buffer) => b.toString("base64url");

export function startConsent(client: OAuthClient, redirectUri: string, opts: { readOnly?: boolean; loginHint?: string } = {}): ConsentRequest {
  const state = b64url(randomBytes(16));
  const verifier = b64url(randomBytes(32));
  const scopes = scopesFor(Boolean(opts.readOnly));
  const p = new URLSearchParams({
    client_id: client.clientId,
    redirect_uri: redirectUri,
    response_type: "code",
    scope: scopes.join(" "),
    // Both are needed to get a refresh token, and prompt=consent makes
    // Google issue a new one for an account that already granted access.
    access_type: "offline",
    prompt: "consent",
    state,
    code_challenge: b64url(createHash("sha256").update(verifier).digest()),
    code_challenge_method: "S256",
    ...(opts.loginHint ? { login_hint: opts.loginHint } : {}),
  });
  return { url: `${AUTH_ENDPOINT}?${p}`, state, verifier, redirectUri, scopes };
}

/** The code from Google's redirect, or why there is none. */
export function codeFromRedirect(url: URL, expectedState: string): string {
  const error = url.searchParams.get("error");
  if (error) throw new Error(error === "access_denied" ? "Access was not granted." : `Google returned: ${error}`);
  if (url.searchParams.get("state") !== expectedState) throw new Error("The redirect does not match this request (state mismatch).");
  const code = url.searchParams.get("code");
  if (!code) throw new Error("The redirect carried no code.");
  return code;
}

/** Exchange the code, find out who granted it, check the scopes, store it. */
export async function finishConsent(client: OAuthClient, req: ConsentRequest, code: string): Promise<{ email: string; scopes: string[] }> {
  const res = await fetch(TOKEN_ENDPOINT, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      code,
      client_id: client.clientId,
      client_secret: client.clientSecret,
      redirect_uri: req.redirectUri,
      grant_type: "authorization_code",
      code_verifier: req.verifier,
    }),
    signal: AbortSignal.timeout(20_000),
  });
  const body = (await res.json().catch(() => ({}))) as {
    access_token?: string; refresh_token?: string; scope?: string; error?: string; error_description?: string;
  };
  if (!res.ok) throw new Error(`Token exchange failed: ${body.error_description ?? body.error ?? `HTTP ${res.status}`}`);
  // Without a refresh token the grant works for an hour and then fails the
  // way reconnecting was meant to fix.
  if (!body.refresh_token || !body.access_token) throw new Error("Google returned no refresh token. Remove Porter's access at myaccount.google.com/permissions and try again.");

  const granted = (body.scope ?? "").split(" ").filter(Boolean);
  const missing = req.scopes.filter((s) => s !== "openid" && !granted.includes(s));
  if (missing.length) {
    throw new Error(`Not every permission was granted. Missing: ${missing.map((s) => s.replace(G, "")).join(", ")}. Run add again and leave those ticked.`);
  }

  const who = await fetch(USERINFO, {
    headers: { authorization: `Bearer ${body.access_token}` },
    signal: AbortSignal.timeout(15_000),
  });
  const info = (await who.json().catch(() => ({}))) as { email?: string; email_verified?: boolean };
  if (!who.ok || !info.email) throw new Error("Could not find out which account granted access, so nothing was saved.");
  if (info.email_verified === false) throw new Error(`${info.email} is not a verified address, so nothing was saved.`);

  await saveCredentials({ email: info.email, ...client, refreshToken: body.refresh_token, scopes: granted });
  return { email: info.email, scopes: granted };
}
