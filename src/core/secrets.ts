// ─── Secrets at rest ────────────────────────────────────────────────────────
// Refresh tokens are encrypted on disk with AES-256-GCM. The key is one
// random 256-bit value per install, kept in the OS secret store: the macOS
// Keychain, the Secret Service on Linux (GNOME Keyring, KWallet), or the
// Windows Credential Manager, through @napi-rs/keyring.
//
// Why a key in the store and tokens in files, rather than every token in the
// store: one prompt-free secret to fetch, token files that can still be
// listed and backed up, and nothing in the store that grows per account.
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
  const d = createDecipheriv("aes-256-gcm", key, Buffer.from(s.iv, "base64"));
  d.setAAD(Buffer.from(boundTo, "utf8"));
  d.setAuthTag(Buffer.from(s.tag, "base64"));
  try {
    return Buffer.concat([d.update(Buffer.from(s.data, "base64")), d.final()]).toString("utf8");
  } catch {
    throw new Error("a stored token could not be decrypted: it was changed, belongs to another account, or the key is not the one it was sealed with");
  }
}

const decodeKey = (b64: string, where: string): Buffer => {
  const key = Buffer.from(b64.trim(), "base64");
  if (key.length !== 32) throw new Error(`the token key in ${where} is not 32 bytes of base64`);
  return key;
};

/** The key file, created once with an exclusive write so two first runs cannot each make their own. */
async function fromFile(path: string): Promise<Buffer> {
  try {
    return decodeKey(await readFile(path, "utf8"), "PORTER_KEY_FILE");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  try {
    await writeFile(path, randomBytes(32).toString("base64"), { mode: 0o600, flag: "wx" });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e; // another process won; use its key
  }
  return decodeKey(await readFile(path, "utf8"), "PORTER_KEY_FILE");
}

async function fromKeychain(): Promise<Buffer> {
  let entry: { getPassword(): Promise<string | null>; setPassword(p: string): Promise<void> };
  try {
    // Loaded only here, so a platform without a prebuilt binary fails only
    // when the keychain is actually needed, not on import.
    const { AsyncEntry } = await import("@napi-rs/keyring");
    entry = new AsyncEntry(SERVICE, ACCOUNT);
    const existing = await entry.getPassword();
    if (existing) return decodeKey(existing, "the OS keychain");
    // ponytail: two processes on their very first run can both create a key,
    // and the loser may seal a token with its own. Read back after writing
    // to narrow it; a lock would close it if this ever bites.
    await entry.setPassword(randomBytes(32).toString("base64"));
    const stored = await entry.getPassword();
    if (!stored) throw new Error("the key was written but could not be read back");
    return decodeKey(stored, "the OS keychain");
  } catch (e) {
    throw new Error(
      `Porter keeps its token key in the OS keychain, and none could be used (${String(e).slice(0, 160)}). ` +
      "On Linux this needs a Secret Service such as GNOME Keyring. Without one, set PORTER_KEY_FILE to a path " +
      "for a key file instead (weaker: anyone who can read the tokens can usually read it too).",
    );
  }
}

let cached: { source: string; key: Promise<Buffer> } | undefined;

/** The install's token key, fetched once per process and per source. */
export function tokenKey(): Promise<Buffer> {
  const source = process.env.PORTER_KEY_FILE ? `file:${process.env.PORTER_KEY_FILE}` : "keychain";
  if (cached?.source !== source) {
    const key = source === "keychain" ? fromKeychain() : fromFile(process.env.PORTER_KEY_FILE!);
    key.catch(() => { if (cached?.key === key) cached = undefined; }); // a failure is retried next time
    cached = { source, key };
  }
  return cached.key;
}
