// ─── Command line ───────────────────────────────────────────────────────────
// `porter-google-mcp` with no arguments is the MCP server on stdio. With a
// command it is this: setting up the OAuth client once, and connecting
// accounts. Output goes to stderr except for the config blocks, which are
// meant to be copied.

import { spawn } from "node:child_process";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { realpathSync } from "node:fs";
import { listAccounts } from "./google/auth.ts";
import { codeFromRedirect, finishConsent, parseClientJson, startConsent, type OAuthClient } from "./google/consent.ts";

const clientFile = () =>
  process.env.PORTER_CLIENT_FILE ?? join(homedir(), ".config/porter-google-mcp/client.json");

const say = (s = "") => process.stderr.write(s + "\n");

const SETUP_STEPS = `Porter needs an OAuth client of your own in Google Cloud. Once, about five minutes:

Check that the project picker at the top of each page shows your new project.

  1. https://console.cloud.google.com/projectcreate  Create a project (any name).
  2. https://console.cloud.google.com/apis/library/gmail.googleapis.com  Enable.
     https://console.cloud.google.com/apis/library/calendar-json.googleapis.com  Enable.
  3. https://console.cloud.google.com/auth/overview  Get started: app name, your
     address, and the audience. Internal if every account is in your own
     Workspace organisation. Otherwise External, and then on
     https://console.cloud.google.com/auth/audience  press "Publish app" so it
     is "In production". Left in Testing, Google expires its tokens after
     seven days. Unverified is fine for your own accounts: each one sees a
     warning screen once ("Advanced", then continue).
  4. https://console.cloud.google.com/auth/clients  Create client, type
     "Desktop app". Download the JSON from the dialog that follows; Google
     may not show the secret again later.
  5. porter-google-mcp setup ~/Downloads/client_secret_....json

Google has no API for creating a Desktop OAuth client, so this part is by hand.`;

const HELP = `porter-google-mcp            run the MCP server on stdio (what your client starts)
porter-google-mcp setup      how to create the OAuth client
porter-google-mcp setup <client.json>
                             check the downloaded client file and keep a copy
porter-google-mcp add [--read-only] [--login-hint <email>] [--client-file <path>] [--no-browser]
                             connect a Google account in the browser; run again
                             to reconnect one, or once per extra account.
                             --read-only asks for read scopes only, so the token
                             itself cannot change anything
porter-google-mcp list       the connected accounts`;

async function loadClient(path: string): Promise<OAuthClient> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch {
    throw new Error(`No OAuth client at ${path}. Run "porter-google-mcp setup" first.`);
  }
  return parseClientJson(text);
}

async function setup(path?: string): Promise<void> {
  if (!path) { say(SETUP_STEPS); return; }
  const text = await readFile(resolve(path), "utf8");
  parseClientJson(text); // refuses a Web client or a broken file before saving
  const dest = clientFile();
  await mkdir(dirname(dest), { recursive: true, mode: 0o700 });
  // It holds the client secret. Written with its mode rather than copied and
  // then chmodded, which left a moment at the download's 0644; chmod
  // afterwards too, since mode only applies when the file is created.
  await writeFile(dest, text, { mode: 0o600 });
  await chmod(dest, 0o600);
  say(`Saved the OAuth client to ${dest}. You can delete the download.`);
  say(`Next: porter-google-mcp add`);
}

function openBrowser(url: string): void {
  // rundll32 rather than "cmd /c start": cmd treats & in the URL as a
  // command separator.
  const [cmd, ...args] =
    process.platform === "darwin" ? ["open", url]
    : process.platform === "win32" ? ["rundll32", "url.dll,FileProtocolHandler", url]
    : ["xdg-open", url];
  try {
    spawn(cmd!, args, { stdio: "ignore", detached: true }).on("error", () => {}).unref();
  } catch {
    // The URL is printed as well.
  }
}

const PAGE = (msg: string) =>
  `<!doctype html><meta charset="utf-8"><title>Porter</title><body style="font:16px system-ui;margin:3em">${msg}</body>`;

export function parseAddArgs(argv: string[]): { readOnly: boolean; noBrowser: boolean; loginHint?: string; clientFile?: string } {
  // Strict on purpose: a typo like --readonly must not quietly hand out a
  // token that can write.
  const out: ReturnType<typeof parseAddArgs> = { readOnly: false, noBrowser: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--read-only") out.readOnly = true;
    else if (a === "--no-browser") out.noBrowser = true;
    else if (a === "--login-hint" || a === "--client-file") {
      const v = argv[++i];
      if (!v || v.startsWith("--")) throw new Error(`${a} needs a value`);
      if (a === "--login-hint") out.loginHint = v;
      else out.clientFile = v;
    } else throw new Error(`unknown option ${a}. See porter-google-mcp help.`);
  }
  return out;
}

/**
 * Waits for Google's redirect on 127.0.0.1. Requests for any other path get
 * a 404 and do not end the wait; the first /callback does, whatever it says,
 * because a state mismatch there is either a stale tab or someone probing.
 */
async function add(argv: string[]): Promise<void> {
  const opts = parseAddArgs(argv);
  const readOnly = opts.readOnly;
  const client = await loadClient(resolve(opts.clientFile ?? clientFile()));

  const server = createServer();
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  const port = (server.address() as { port: number }).port;
  const req = startConsent(client, `http://127.0.0.1:${port}/callback`, { readOnly, loginHint: opts.loginHint });

  if (opts.noBrowser) {
    say("Open this in a browser on this machine (the redirect goes to 127.0.0.1):");
  } else {
    say("Opening Google in your browser. If it does not open, visit:");
    openBrowser(req.url);
  }
  say(req.url);

  try {
    const code = await new Promise<string>((ok, fail) => {
      const timer = setTimeout(() => fail(new Error("Gave up after 5 minutes without an answer from the browser.")), 5 * 60_000);
      server.on("request", (r, res) => {
        const url = new URL(r.url ?? "/", `http://127.0.0.1:${port}`);
        if (url.pathname !== "/callback") {
          res.writeHead(404).end();
          return;
        }
        clearTimeout(timer);
        try {
          const c = codeFromRedirect(url, req.state);
          res.writeHead(200, { "content-type": "text/html" }).end(PAGE("Received. The terminal says whether the account was connected; you can close this tab."));
          ok(c);
        } catch (e) {
          res.writeHead(400, { "content-type": "text/html" }).end(PAGE("Porter did not get access. The terminal says why."));
          fail(e);
        }
      });
    });
    const { email, scopes } = await finishConsent(client, req, code);
    say(`Connected ${email}${readOnly ? " (read-only)" : ""}.`);
    if (!scopes.some((s) => s.endsWith("/drive.readonly"))) say("Drive was not granted, so the Drive tools will not work for it. Run add again and leave Drive ticked to allow them.");
    printConfig();
  } finally {
    server.close();
  }
}

/**
 * The blocks to paste into a client, pointing at this very install.
 * ponytail: assumes a built install run with node; once on npm, an npx run
 * should print `npx -y porter-google-mcp`, since the npx cache gets cleaned.
 */
function printConfig(): void {
  const bin = realpathSync(process.argv[1]!);
  const env: Record<string, string> = {};
  for (const k of ["PORTER_ACCOUNTS_FILE", "PORTER_CREDENTIALS_DIR", "PORTER_ALLOWED_ACCOUNTS"]) {
    if (process.env[k]) env[k] = process.env[k]!;
  }
  // Single quotes, so a path with $ or a backtick is pasted as it is.
  const sh = (v: string) => `'${v.replace(/'/g, `'\\''`)}'`;
  const envFlags = Object.entries(env).map(([k, v]) => ` -e ${k}=${sh(v)}`).join("");
  say();
  say("Claude Code:");
  console.log(`claude mcp add porter-google${envFlags} -- node ${sh(bin)}`);
  say();
  say("Claude Desktop (claude_desktop_config.json, under mcpServers):");
  console.log(JSON.stringify({ "porter-google": { command: "node", args: [bin], ...(envFlags ? { env } : {}) } }, null, 2));
}

export async function runCli(argv: string[]): Promise<number> {
  const [cmd, ...rest] = argv;
  try {
    if (cmd === "setup") await setup(rest[0]);
    else if (cmd === "add") await add(rest);
    else if (cmd === "list") {
      const accounts = await listAccounts().catch((e: NodeJS.ErrnoException) => {
        if (e.code === "ENOENT") return [] as string[];
        throw new Error(`could not read the accounts file: ${e.message}`);
      });
      say(accounts.length ? accounts.join("\n") : `No accounts yet. Run "porter-google-mcp add".`);
    } else {
      say(HELP);
      return cmd === "help" || cmd === "--help" || cmd === "-h" ? 0 : 1;
    }
    return 0;
  } catch (e) {
    say(`porter-google-mcp ${cmd}: ${e instanceof Error ? e.message : String(e)}`);
    return 1;
  }
}
