// ─── Secrets at rest ────────────────────────────────────────────────────────
// Refresh tokens are encrypted on disk with AES-256-GCM. The key is one
// random 256-bit value per install, kept in the OS secret store: the macOS
// Keychain, the Secret Service on Linux (GNOME Keyring, KWallet), or the
// Windows Credential Manager, through @napi-rs/keyring.
//
// Why a key in the store and tokens in files, rather than every token in the
// store: one secret to fetch, token files that can still be listed and
// backed up, and nothing in the store that grows per account.
//
// On Linux the store is pinned to the Secret Service. Left to its default,
// the library falls back to the kernel keyring, which lives in memory: after
// a reboot the key would be gone, a new one minted, and every token lost.
// Found in review.
//
// A key is only ever created when no sealed token exists yet. A key that
// went missing while tokens still need it is an error to fix, never a reason
// to mint a new one and orphan them.
//
// Where there is no secret store (a headless Linux box), Porter stops with an
// error instead of falling back to plain text. PORTER_KEY_FILE opts in to a
// key file, which is weaker: whoever can read the token files can usually
// read the key next to them.
//
// GCM authenticates as well as encrypts, so a token file that was altered or
// moved fails to open instead of being read as something else. The file's
// account is bound in as additional data: swapping two accounts' files fails.

import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { dirname } from "node:path";

const SERVICE = "porter-google-mcp";
const ACCOUNT = "token-key";

export interface Sealed {
  porter_sealed: 1;
  iv: string;
  tag: string;
  data: string;
}

export function isSealed(v: unknown): v is Sealed {
  return typeof v === "object" && v !== null && (v as Sealed).porter_sealed === 1;
}

export function seal(plaintext: string, key: Buffer, boundTo: string): Sealed {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", key, iv);
  c.setAAD(Buffer.from(boundTo, "utf8"));
  const data = Buffer.concat([c.update(plaintext, "utf8"), c.final()]);
  return { porter_sealed: 1, iv: iv.toString("base64"), tag: c.getAuthTag().toString("base64"), data: data.toString("base64") };
}

export function unseal(s: Sealed, key: Buffer, boundTo: string): string {
  // The tag length is fixed, or Node would accept a shortened tag that
  // someone able to write the file chose.
  const d = createDecipheriv("aes-256-gcm", key, Buffer.from(s.iv, "base64"), { authTagLength: 16 });
  d.setAAD(Buffer.from(boundTo, "utf8"));
  d.setAuthTag(Buffer.from(s.tag, "base64"));
  try {
    return Buffer.concat([d.update(Buffer.from(s.data, "base64")), d.final()]).toString("utf8");
  } catch {
    throw new Error("a stored token could not be decrypted: it was changed, belongs to another account, or the key is not the one it was sealed with");
  }
}

const decodeKey = (b64: string, where: string): Buffer => {
  // Strict: Buffer.from skips characters it cannot decode, so a damaged key
  // could still come out as 32 bytes and fail later, less clearly.
  if (!/^[A-Za-z0-9+/]{43}=$/.test(b64.trim())) {
    throw new Error(`the token key in ${where} is damaged. Do not replace it with a new one: tokens sealed with it would no longer open. Restore it, or remove the token files and add the accounts again.`);
  }
  return Buffer.from(b64.trim(), "base64");
};

/** Asked before a key is created: true only when no sealed token exists. */
export type MayCreate = () => Promise<boolean>;

const MISSING = "the token key is missing, but sealed tokens exist that need it. Restore the key (the OS keychain entry \"porter-google-mcp\", or PORTER_KEY_FILE), or remove the token files and add the accounts again.";

/** The key file, created once with an exclusive write so two first runs cannot each make their own. */
async function fromFile(path: string, mayCreate: MayCreate): Promise<Buffer> {
  try {
    return decodeKey(await readFile(path, "utf8"), "PORTER_KEY_FILE");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
  if (!(await mayCreate())) throw new Error(MISSING);
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  try {
    await writeFile(path, randomBytes(32).toString("base64"), { mode: 0o600, flag: "wx" });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e; // another process won; use its key
  }
  return decodeKey(await readFile(path, "utf8"), "PORTER_KEY_FILE");
}

// A keychain that wants a person to click Allow (macOS, after node changed)
// would otherwise hang the tool call until someone does. The abort signal
// may not reach a native call already blocked on that dialog, so the call
// is also raced against a timer, which returns control either way.
const KEYCHAIN_TIMEOUT = 60_000;
const timed = <T>(p: Promise<T>): Promise<T> => {
  let t: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    p,
    new Promise<T>((_, reject) => { t = setTimeout(() => reject(new Error("the OS keychain did not answer within a minute (an Allow prompt may be waiting)")), KEYCHAIN_TIMEOUT); }),
  ]).finally(() => clearTimeout(t));
};

async function fromKeychain(mayCreate: MayCreate): Promise<Buffer> {
  let existing: string | null;
  let entry: { getPassword(s?: AbortSignal): Promise<string | null>; setPassword(p: string, s?: AbortSignal): Promise<void> };
  try {
    // Loaded only here, so a platform without a prebuilt binary fails only
    // when the keychain is actually needed, not on import.
    const { AsyncEntry } = await import("@napi-rs/keyring");
    entry = new AsyncEntry(SERVICE, ACCOUNT, { linux: { store: "secret-service" } });
    existing = await timed(entry.getPassword(AbortSignal.timeout(KEYCHAIN_TIMEOUT)));
  } catch (e) {
    throw new Error(
      `Porter keeps its token key in the OS keychain, and none could be used (${String(e).slice(0, 160)}). ` +
      "On Linux this needs a Secret Service such as GNOME Keyring. Without one, set PORTER_KEY_FILE to a path " +
      "for a key file instead (weaker: anyone who can read the tokens can usually read it too).",
    );
  }
  if (existing !== null) return decodeKey(existing, "the OS keychain");
  if (!(await mayCreate())) throw new Error(MISSING);
  // ponytail: two processes on their very first run can both create a key,
  // and the loser may seal a token with its own. Read back after writing to
  // narrow it; a lock file would close it if this ever bites.
  await timed(entry.setPassword(randomBytes(32).toString("base64"), AbortSignal.timeout(KEYCHAIN_TIMEOUT)));
  const stored = await timed(entry.getPassword(AbortSignal.timeout(KEYCHAIN_TIMEOUT)));
  if (!stored) throw new Error("the token key was written to the OS keychain but could not be read back");
  return decodeKey(stored, "the OS keychain");
}

let cached: { source: string; key: Promise<Buffer> } | undefined;

/** Drop the key held in memory, so the next use fetches it again. */
export function forgetTokenKey(): void {
  cached = undefined;
}

/** The install's token key, fetched once per process and per source. */
export function tokenKey(mayCreate: MayCreate = async () => false): Promise<Buffer> {
  const source = process.env.PORTER_KEY_FILE ? `file:${process.env.PORTER_KEY_FILE}` : "keychain";
  if (cached?.source !== source) {
    const key = source === "keychain" ? fromKeychain(mayCreate) : fromFile(process.env.PORTER_KEY_FILE!, mayCreate);
    key.catch(() => { if (cached?.key === key) cached = undefined; }); // a failure is retried next time
    cached = { source, key };
  }
  return cached.key;
}
