import { describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { seal, tokenKey, unseal } from "./secrets.ts";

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
      const k1 = await tokenKey();
      expect(k1.length).toBe(32);
      expect(statSync(path).mode & 0o777).toBe(0o600);
      expect(Buffer.from(readFileSync(path, "utf8"), "base64").equals(k1)).toBe(true);
      expect(await tokenKey()).toEqual(k1);
    } finally {
      process.env.PORTER_KEY_FILE = saved;
    }
  });

  test("a key file that is not 32 bytes is refused, not used", async () => {
    const path = join(mkdtempSync(join(tmpdir(), "porter-k-")), "token.key");
    writeFileSync(path, "c2hvcnQ=");
    const saved = process.env.PORTER_KEY_FILE;
    process.env.PORTER_KEY_FILE = path;
    try {
      await expect(tokenKey()).rejects.toThrow(/not 32 bytes/);
    } finally {
      process.env.PORTER_KEY_FILE = saved;
    }
  });
});
