// Loaded before every test file (bunfig.toml). Tests never touch the real
// OS keychain: token encryption uses a throwaway key file instead. Set here
// once, so a new test file cannot forget it and write a key into the
// developer's keychain. Tests that exercise the keychain path mock the
// library (src/core/secrets.test.ts).
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.PORTER_KEY_FILE = join(mkdtempSync(join(tmpdir(), "porter-key-")), "token.key");
