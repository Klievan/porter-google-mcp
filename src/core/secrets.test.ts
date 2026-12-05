import { describe, expect, mock, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { forgetTokenKey, seal, tokenKey, unseal } from "./secrets.ts";

describe("seal", () => {
  const key = randomBytes(32);

  test("round-trips, and the sealed form does not contain the secret", () => {
    const s = seal("refresh-token-123", key, "ann@example.com");
    expect(JSON.stringify(s)).not.toContain("refresh-token-123");
    expect(unseal(s, key, "ann@example.com")).toBe("refresh-token-123");
  });

  /** GCM: an altered file fails to open rather than being read as something else. */
  test("a changed byte, another account, or another key fails to open", () => {
    const s = seal("secret", key, "ann@example.com");
    const flipped = Buffer.from(s.data, "base64");
    flipped[0]! ^= 1;
    expect(() => unseal({ ...s, data: flipped.toString("base64") }, key, "ann@example.com")).toThrow(/could not be decrypted/);
    expect(() => unseal(s, key, "bob@example.com")).toThrow(/could not be decrypted/);
    expect(() => unseal(s, randomBytes(32), "ann@example.com")).toThrow(/could not be decrypted/);
  });
});

describe("tokenKey from a key file", () => {
  test("creates one key, private to the user, and keeps using it", async () => {
    const path = join(mkdtempSync(join(tmpdir(), "porter-k-")), "sub", "token.key");
    const saved = process.env.PORTER_KEY_FILE;
    process.env.PORTER_KEY_FILE = path;
    try {
      const k1 = await tokenKey(async () => true);
      expect(k1.length).toBe(32);
      expect(statSync(path).mode & 0o777).toBe(0o600);
      expect(Buffer.from(readFileSync(path, "utf8"), "base64").equals(k1)).toBe(true);
      expect(await tokenKey()).toEqual(k1);
    } finally {
      process.env.PORTER_KEY_FILE = saved!;
    }
  });

  test("a key file that is not 32 bytes is refused, not used", async () => {
    const path = join(mkdtempSync(join(tmpdir(), "porter-k-")), "token.key");
    writeFileSync(path, "c2hvcnQ=");
    const saved = process.env.PORTER_KEY_FILE;
    process.env.PORTER_KEY_FILE = path;
    try {
      await expect(tokenKey()).rejects.toThrow(/damaged/);
    } finally {
      process.env.PORTER_KEY_FILE = saved!;
    }
  });
});

describe("tokenKey from the OS keychain (library mocked)", () => {
  // The real store is never touched: the library is replaced, and the test
  // checks the replacement is what gets loaded before relying on it.
  let stored: string | null = null;
  let options: unknown = null;
  let fail = false;
  let sets = 0;
  mock.module("@napi-rs/keyring", () => ({
    AsyncEntry: class {
      constructor(_s: string, _a: string, o: unknown) { options = o; }
      async getPassword() { if (fail) throw new Error("locked"); return stored; }
      async setPassword(p: string) { sets++; stored = p; }
    },
  }));

  async function viaKeychain<T>(fn: () => Promise<T>): Promise<T> {
    const saved = process.env.PORTER_KEY_FILE;
    delete process.env.PORTER_KEY_FILE;
    forgetTokenKey();
    sets = 0;
    fail = false;
    try {
      const lib = await import("@napi-rs/keyring");
      if (!String(lib.AsyncEntry).includes("locked")) throw new Error("keyring mock not active; refusing to touch the real store");
      return await fn();
    } finally {
      process.env.PORTER_KEY_FILE = saved!;
      forgetTokenKey();
    }
  }

  test("an empty store with permission gets a key, written once and read back", async () => {
    stored = null;
    const got = await viaKeychain(() => tokenKey(async () => true));
    expect(sets).toBe(1);
    expect(Buffer.from(stored!, "base64").equals(got)).toBe(true);
  });

  test("an empty store without permission is refused and never written", async () => {
    stored = null;
    await expect(viaKeychain(() => tokenKey(async () => false))).rejects.toThrow(/sealed tokens exist/);
    expect(sets).toBe(0);
  });

  test("a damaged stored key is refused and left in place", async () => {
    stored = "not-a-key";
    await expect(viaKeychain(() => tokenKey(async () => true))).rejects.toThrow(/damaged/);
    expect(stored).toBe("not-a-key");
    expect(sets).toBe(0);
  });

  test("a locked store says so, and points to the key file option", async () => {
    stored = null;
    await expect(viaKeychain(async () => { fail = true; return tokenKey(async () => true); })).rejects.toThrow(/PORTER_KEY_FILE/);
    expect(sets).toBe(0);
  });

  test("pins Linux to the Secret Service, and uses the key it finds", async () => {
    const key = randomBytes(32);
    stored = key.toString("base64");
    const got = await viaKeychain(() => tokenKey());
    expect(got.equals(key)).toBe(true);
    expect(options).toEqual({ linux: { store: "secret-service" } });
  });
});

describe("a missing or damaged key is never replaced while tokens need it", () => {
  test("no key file and no permission to create one: refused, nothing written", async () => {
    const path = join(mkdtempSync(join(tmpdir(), "porter-k-")), "token.key");
    const saved = process.env.PORTER_KEY_FILE;
    process.env.PORTER_KEY_FILE = path;
    try {
      await expect(tokenKey(async () => false)).rejects.toThrow(/sealed tokens exist/);
      expect(existsSync(path)).toBe(false);
    } finally {
      process.env.PORTER_KEY_FILE = saved!;
    }
  });
});
