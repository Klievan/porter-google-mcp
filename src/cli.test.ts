import { describe, expect, test } from "bun:test";
import { parseAddArgs } from "./cli.ts";

describe("add options", () => {
  /** A typo must not quietly hand out a token that can write. */
  test("an unknown option is refused, not ignored", () => {
    expect(() => parseAddArgs(["--readonly"])).toThrow(/unknown option --readonly/);
  });

  test("an option that needs a value does not swallow the next flag", () => {
    expect(() => parseAddArgs(["--login-hint", "--read-only"])).toThrow(/needs a value/);
    expect(parseAddArgs(["--login-hint", "a@example.com", "--read-only"])).toEqual({ readOnly: true, noBrowser: false, loginHint: "a@example.com" });
  });
});
