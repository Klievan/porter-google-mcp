// ─── Google OAuth token management ──────────────────────────────────────────
// Reads stored credentials and handles token refresh. No dependencies: plain
// fetch, which Node and Bun both provide.
//
// The on-disk format is plain JSON, located by the env vars below.

import { randomBytes } from "node:crypto";
import { chmod, mkdir, readdir, readFile, rename, writeFile } from "node:fs/promises";
import { isSealed, seal, tokenKey, unseal } from "../core/secrets.ts";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

// Refresh tokens are stored encrypted (src/core/secrets.ts), as 0600 files
// in a 0700 dir. A file written as plain JSON by older code is sealed the
// first time it is read.
//
// Read on every call, not once at import: a module-level constant froze
// whichever value the first importer saw, so in a test run the second test
// file's temp dir was silently ignored, and a test that imported this first
// would have pointed every later one at the real credentials directory.
const accountsFile = () =>
  process.env.PORTER_ACCOUNTS_FILE ??
  join(homedir(), ".config/porter-google-mcp/accounts.json");

const credentialsDir = () =>
  process.env.PORTER_CREDENTIALS_DIR ??
  join(homedir(), ".local/share/porter-google-mcp/credentials");

const TOKEN_REFRESH_URL = "https://oauth2.googleapis.com/token";

// ─── Account allowlist ──────────────────────────────────────────────────────
// When set, restricts which Google accounts this process can read or write.
// Two assistants can share one credentials directory on disk, say a work
// assistant and a personal one, and the work one must not be able to reach
// the personal mailbox just because the token file is readable.
//
// Format: comma-separated email addresses in the env var
//   PORTER_ALLOWED_ACCOUNTS=you@work.example,team@work.example
//
// If unset, no restriction applies.

function getAllowedAccounts(): Set<string> | null {
  const raw = (process.env.PORTER_ALLOWED_ACCOUNTS ?? "").trim();
  if (!raw) return null;
  return new Set(raw.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean));
}

function ensureAccountAllowed(email: string): void {
  const allowed = getAllowedAccounts();
  if (!allowed) return;
  if (!allowed.has(email.toLowerCase())) {
    throw new Error(
      `Account ${email} is not in PORTER_ALLOWED_ACCOUNTS. ` +
      `Allowed: ${[...allowed].join(", ")}.`,
    );
  }
}

export function isAccountAllowed(email: string): boolean {
  const allowed = getAllowedAccounts();
  if (!allowed) return true;
  return allowed.has(email.toLowerCase());
}

// ─── Types ──────────────────────────────────────────────────────────────────

interface StoredCredential {
  type: string;
  client_id: string;
  client_secret: string;
  refresh_token: string;
  scopes?: string[];
}

interface AccountEntry {
  email: string;
  category?: string;
  description?: string;
}

interface TokenCache {
  accessToken: string;
  expiresAt: number; // Unix ms
}

// ─── State ──────────────────────────────────────────────────────────────────

const tokenCaches = new Map<string, TokenCache>();

// ─── Public API ─────────────────────────────────────────────────────────────

export async function listAccounts(): Promise<string[]> {
  const raw = await readFile(accountsFile(), "utf-8");
  const data = JSON.parse(raw) as { accounts: AccountEntry[] };
  const all = data.accounts.map((a) => a.email);
  const allowed = getAllowedAccounts();
  if (!allowed) return all;
  return all.filter((e) => allowed.has(e.toLowerCase()));
}

/**
 * The credential file name encodes the address, and strips path separators
 * first: the address comes from a grant or a tool argument, and must not be
 * able to name a file outside the credentials directory.
 *   you.name@example.com -> you_dot_name_at_example_dot_com.json
 */
export function credentialsFileName(email: string): string {
  return email.replace(/[/\\]/g, "").replace(/@/g, "_at_").replace(/\./g, "_dot_") + ".json";
}

// The allowlist applies to the credential files too, not only to API calls:
// loadCredentials hands back the refresh token itself, and saveCredentials
// would let a restricted process plant one for an account it must not reach.
export async function loadCredentials(email: string): Promise<StoredCredential> {
  ensureAccountAllowed(email);
  const file = join(credentialsDir(), credentialsFileName(email));
  const stored: unknown = JSON.parse(await readFile(file, "utf-8"));
  if (isSealed(stored)) return JSON.parse(unseal(stored, await tokenKey(), email.toLowerCase())) as StoredCredential;
  // Plain JSON from before encryption: seal it now, so a token stays in
  // the clear only until the first time it is used. (Which also means a
  // plain file dropped here is taken as genuine; anyone able to do that can
  // already write to this user's home directory.)
  const plain = stored as StoredCredential;
  await writeSealed(file, plain, email);
  return plain;
}

/**
 * A new token key may be made only while no token is sealed with an old one.
 * Otherwise a key that went missing would be silently replaced and every
 * existing token would stop opening.
 */
async function noSealedTokens(): Promise<boolean> {
  let names: string[];
  try {
    names = await readdir(credentialsDir());
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "ENOENT"; // unreadable is not empty
  }
  for (const n of names.filter((n) => n.endsWith(".json"))) {
    try {
      if (isSealed(JSON.parse(await readFile(join(credentialsDir(), n), "utf-8")))) return false;
    } catch {
      return false; // unreadable: assume it might matter
    }
  }
  return true;
}

/**
 * Written to a temporary file and renamed into place, so a crash halfway
 * leaves the old file rather than half of a new one.
 */
async function writeSealed(file: string, credentials: StoredCredential, email: string): Promise<void> {
  const sealed = seal(JSON.stringify(credentials), await tokenKey(noSealedTokens), email.toLowerCase());
  // Random, not only the pid: sessions share one process, and two saves of
  // one account at once would otherwise write the same temp file.
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  await writeFile(tmp, JSON.stringify(sealed, null, 2), { mode: 0o600 });
  await chmod(tmp, 0o600);
  await rename(tmp, file);
}

/**
 * Persist a refresh token to the credential store and register the account
 * in accounts.json so listAccounts() returns it.
 */
export async function saveCredentials(params: {
  email: string;
  clientId: string;
  clientSecret: string;
  refreshToken: string;
  scopes: string[];
}): Promise<{ credentialsFile: string; accountsFile: string }> {
  const { email, clientId, clientSecret, refreshToken, scopes } = params;
  ensureAccountAllowed(email);

  const credsFile = join(credentialsDir(), credentialsFileName(email));

  const credentials: StoredCredential = {
    type: "authorized_user",
    client_id: clientId,
    client_secret: clientSecret,
    refresh_token: refreshToken,
    scopes,
  };

  await mkdir(credentialsDir(), { recursive: true, mode: 0o700 });
  await writeSealed(credsFile, credentials, email);

  // Make sure the account is registered so listAccounts() finds it.
  let accountsData: { accounts: AccountEntry[] } = { accounts: [] };
  try {
    accountsData = JSON.parse(await readFile(accountsFile(), "utf-8"));
  } catch {
    // file missing: that's fine, we'll create it
  }
  if (!accountsData.accounts.some((a) => a.email === email)) {
    accountsData.accounts.push({
      email,
      category: "personal",
      description: `Added at ${new Date().toISOString()}`,
    });
    await mkdir(dirname(accountsFile()), { recursive: true, mode: 0o700 });
    await writeFile(accountsFile(), JSON.stringify(accountsData, null, 2), { mode: 0o600 });
    await chmod(accountsFile(), 0o600);
  }

  // Bust the in-process token cache so the next API call refreshes against
  // the new refresh_token immediately.
  tokenCaches.delete(email);

  return { credentialsFile: credsFile, accountsFile: accountsFile() };
}

export async function getAccessToken(email: string): Promise<string> {
  ensureAccountAllowed(email);

  // Check cache first
  const cached = tokenCaches.get(email);
  if (cached && Date.now() < cached.expiresAt - 60_000) {
    return cached.accessToken;
  }

  // Need to refresh
  const creds = await loadCredentials(email);

  const resp = await fetch(TOKEN_REFRESH_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "refresh_token",
      client_id: creds.client_id,
      client_secret: creds.client_secret,
      refresh_token: creds.refresh_token,
    }),
  });

  if (!resp.ok) {
    const body = await resp.text();
    throw new Error(`Token refresh failed for ${email}: ${resp.status} ${body}`);
  }

  const data = (await resp.json()) as {
    access_token: string;
    expires_in: number;
    token_type: string;
  };

  const cache: TokenCache = {
    accessToken: data.access_token,
    expiresAt: Date.now() + data.expires_in * 1000,
  };
  tokenCaches.set(email, cache);

  return cache.accessToken;
}

/**
 * Classify an error thrown by getAccessToken or the fetch helpers as either
 * an auth-class failure (refresh token rejected, 401, 403, missing
 * credentials file) or something else. Tools use it to surface a structured
 * "needs reauth" signal so the agent can react instead of silently returning
 * empty data.
 */
export function isAuthError(err: unknown): boolean {
  const s = String(err);
  return (
    /invalid_grant/i.test(s) ||
    /\b401\b/.test(s) ||
    /\b403\b/.test(s) ||
    /Token refresh failed/i.test(s) ||
    /ENOENT/i.test(s) || // credentials file missing
    /no such file or directory/i.test(s)
  );
}

// ─── Helpers for API calls ──────────────────────────────────────────────────
// One function per verb and service. The differences that matter
// are in the error handling: DELETE treats "already gone" (Gmail 404,
// Calendar 410) as success, because the effect the caller wanted holds.

const GMAIL = "https://gmail.googleapis.com/gmail/v1/users/me/";
const CALENDAR = "https://www.googleapis.com/calendar/v3/";
const DRIVE = "https://www.googleapis.com/drive/v3/";

async function call(
  email: string,
  label: string,
  url: string,
  init: { method?: string; body?: unknown; signal?: AbortSignal } = {},
  okStatuses: number[] = [],
): Promise<Response> {
  const token = await getAccessToken(email);
  const resp = await fetch(url, {
    method: init.method ?? "GET",
    headers: {
      Authorization: `Bearer ${token}`,
      ...(init.body === undefined ? {} : { "Content-Type": "application/json" }),
    },
    ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
    ...(init.signal ? { signal: init.signal } : {}),
  });
  if (!resp.ok && !okStatuses.includes(resp.status)) {
    const text = await resp.text();
    throw new Error(`${label}: ${resp.status} ${text}`);
  }
  return resp;
}

// An array repeats the key, which is how Gmail takes several metadataHeaders.
type Params = Record<string, string | string[]>;

function withParams(base: string, params?: Params): string {
  const url = new URL(base);
  for (const [k, v] of Object.entries(params ?? {})) {
    for (const one of [v].flat()) url.searchParams.append(k, one);
  }
  return url.toString();
}

export async function gmailFetch(email: string, path: string, params?: Params): Promise<unknown> {
  return (await call(email, `Gmail API error (${path})`, withParams(GMAIL + path, params))).json();
}

export async function gmailPost(email: string, path: string, body: unknown): Promise<unknown> {
  return (await call(email, `Gmail API POST error (${path})`, GMAIL + path, { method: "POST", body })).json();
}

// Drafts use PUT for replacement and DELETE for removal.
export async function gmailPut(email: string, path: string, body: unknown): Promise<unknown> {
  return (await call(email, `Gmail API PUT error (${path})`, GMAIL + path, { method: "PUT", body })).json();
}

export async function gmailDelete(email: string, path: string): Promise<void> {
  await call(email, `Gmail API DELETE error (${path})`, GMAIL + path, { method: "DELETE" }, [204, 404]);
}

export async function calendarFetch(email: string, path: string, params?: Params): Promise<unknown> {
  return (await call(email, `Calendar API error (${path})`, withParams(CALENDAR + path, params))).json();
}

export async function calendarPost(email: string, path: string, body: unknown): Promise<unknown> {
  return (await call(email, `Calendar API POST error (${path})`, CALENDAR + path, { method: "POST", body })).json();
}

export async function calendarPatch(email: string, path: string, body: unknown): Promise<unknown> {
  return (await call(email, `Calendar API PATCH error (${path})`, CALENDAR + path, { method: "PATCH", body })).json();
}

// Drive answers 403 for refusals that have nothing to do with the grant.
// Left as a bare 403, isAuthError would read them as revoked access and the
// model would tell the human to reconnect (found in review). These reasons
// get a plain message without the status; any other 403 stays an auth error.
const DRIVE_REFUSALS: Record<string, string> = {
  cannotDownloadFile: "the owner has turned off downloading for this file",
  cannotDownloadAbusiveFile: "Google has flagged this file as abusive and will not hand it out",
  exportSizeLimitExceeded: "the file is too large for Google to export (10 MB)",
  userRateLimitExceeded: "Drive is rate limiting this account; try again in a minute",
  rateLimitExceeded: "Drive is rate limiting this account; try again in a minute",
  domainPolicy: "the account's Workspace policy does not allow this app to read Drive",
  insufficientFilePermissions: "this account cannot read that file",
};
const DRIVE_TIMEOUT = 60_000;

async function driveCall(email: string, path: string, url: string): Promise<Response> {
  const resp = await call(email, `Drive API error (${path})`, url, { signal: AbortSignal.timeout(DRIVE_TIMEOUT) }, [403]);
  if (resp.status !== 403) return resp;
  const text = await resp.text();
  let reason: string | undefined;
  try {
    reason = (JSON.parse(text) as { error?: { errors?: Array<{ reason?: string }> } }).error?.errors?.[0]?.reason;
  } catch { /* not JSON: treated as an auth error below */ }
  const plain = reason ? DRIVE_REFUSALS[reason] : undefined;
  if (plain) throw new Error(`Drive refused: ${plain}`);
  throw new Error(`Drive API error (${path}): 403 ${text}`);
}

export async function driveFetch(email: string, path: string, params?: Params): Promise<unknown> {
  return (await driveCall(email, path, withParams(DRIVE + path, params))).json();
}

/**
 * A file's bytes, refused past max. Read as a stream and stopped at the
 * cap, since an export's size is not known in advance and a header can lie.
 */
export async function driveBytes(email: string, path: string, params: Params, max: number): Promise<Uint8Array> {
  const resp = await driveCall(email, path, withParams(DRIVE + path, params));
  const chunks: Uint8Array[] = [];
  let total = 0;
  for await (const chunk of resp.body ?? []) {
    total += chunk.length;
    if (total > max) {
      // Leaving the loop by throwing is what cancels the stream.
      throw new Error(`the file is larger than ${Math.round(max / 1024 / 1024)} MB, too large to read here`);
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

export async function calendarDelete(email: string, path: string): Promise<void> {
  await call(email, `Calendar API DELETE error (${path})`, CALENDAR + path, { method: "DELETE" }, [204, 410]);
}
