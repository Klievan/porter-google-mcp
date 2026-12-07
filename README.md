<h1 align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/media/logo-dark.svg">
    <img src="docs/media/logo-light.svg" alt="Porter" width="320">
  </picture>
</h1>

<p align="center">
  <strong>A better Google Workspace MCP.</strong><br>
  Every inbox in one connector. Nothing goes out the door without you.
</p>

<p align="center">
  <a href="https://github.com/Klievan/porter-google-mcp/actions/workflows/ci.yml"><img src="https://github.com/Klievan/porter-google-mcp/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-Apache--2.0-1F4E5B" alt="License: Apache-2.0"></a>
</p>

Porter is an MCP server for Gmail, Google Calendar, Drive and Docs, built for
people with more than one Google account and agents that should not send mail
on their own say-so.

> Status: early. Mail and calendar reads work over stdio, and `add`
> connects accounts. With writes turned on, Porter can draft, label,
> archive and mark mail, and in a client that can ask you (Claude Code
> today), send after your explicit yes. Attachments can be read (PDF, Word,
> Excel, CSV, images), and so can Google Drive: search it, and read Docs,
> Sheets, Slides and uploaded files. Drive access is read-only. Sending
> attachments comes later. The decisions are in
> [docs/plan.md](docs/plan.md); the Google layer comes out of a personal
> assistant where it has run in daily use through 2026.

## What it will do

- **Several Google accounts, one server.** Personal, work and company
  mailboxes side by side, each with its own OAuth client if its organisation
  needs one. Every tool takes an `account`.
- **Your agent writes. You send.** Every send, forward or delete waits for
  your yes, asked in the client you are using where it supports that: a
  prompt in Claude Code, an approval card in clients that render MCP Apps.
  Where the client cannot ask, your agent can only draft: you press Send in
  Gmail, and deletes are not available. No answer means no. Prefer your phone, or
  your own rules? Plug in a webhook or your own `Approver`.
- **Closed by default.** Read-only until you turn writes on.
- **Replies that stay in the thread**, for you and for the person receiving
  them (threadId plus In-Reply-To and References).
- **Attachments both ways.** Read PDFs, images, .docx, .xlsx and .csv; send
  files, with the approval showing exactly what is attached.
- **Drive and Docs, read-only.** Search Drive, read Docs and Sheets as text.
- **Untrusted text stays marked as untrusted.** Mail bodies and attachments
  are sanitised and datamarked before a model sees them. That blunts casual
  prompt injection, and no prompt-level defence stops a determined one,
  which is why, by default, nothing leaves without your yes.
- **Runs where you need it.** stdio for Claude Desktop and Claude Code,
  streamable HTTP with OAuth 2.1 for claude.ai custom connectors.

## Try it

Not on npm yet, so from a clone (Node 22 or newer, and bun to build):

```bash
bun install && bun run build
node dist/bin.js setup               # how to create your own OAuth client, once
node dist/bin.js setup ~/Downloads/client_secret_....json
node dist/bin.js add                 # once per account; --read-only for a token that cannot write
                                     # (an account added before Drive support: run add again)
```

`add` ends by printing the lines to paste into Claude Code or Claude
Desktop. Porter starts read-only. To let it draft, label, archive and mark
mail, and send where your client can ask you first, set `PORTER_WRITES=on`
in that config's environment. `PORTER_APPROVER`
then picks who approves: `ask` (the default), `drafts-only`, `deny`, or
`allow`, which approves everything and is meant for a host that gates
elsewhere. An app that embeds Porter passes its own approver to
`buildServer({ approver })` instead.

Tokens are encrypted on disk (AES-256-GCM) under
`~/.local/share/porter-google-mcp/`, with the key in your OS keychain: the
macOS Keychain, the Secret Service on Linux (GNOME Keyring or KWallet), or
the Windows Credential Manager. On a Linux machine without a Secret Service,
Porter stops instead of storing tokens in the clear; set `PORTER_KEY_FILE`
to a path to use a key file instead, which is weaker, since whoever can read
the tokens can usually read the key too. Back up the keychain entry
(`porter-google-mcp`) along with the token files: without it they cannot be
opened, and Porter will not make a new key while they exist.

## Development

```bash
bun install
bun run check
```

## License

[Apache-2.0](LICENSE).

## Name

"Porter" is the name; "Google" is in the package and repo names only to say
what it works with. Porter is not made or endorsed by Google. Gmail, Google
Calendar, Google Drive and Google Docs are trademarks of Google LLC.
