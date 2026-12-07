# Porter: plan

Agreed on 2026-12-04, after a survey of the existing Google MCP servers. This file is where the
argument lives; issues and code comments link here instead of restating it.

## Why this exists

Porter's Google layer comes from a personal assistant's own Gmail and
Calendar server, which has three things the public servers lack together:
per-call account selection, sanitising and datamarking of untrusted text,
and a tiered approval gate. It lacks Drive, Docs, Office attachments and
outgoing attachments, and it only serves that one assistant.

The survey (December 2026) found no public server with all four of: several
accounts in one connector, remote OAuth for claude.ai, writes off by default,
and an approval step before a send.

| Server | Multi-account | Thread replies | Attachments | Docs | claude.ai | Safety |
|---|---|---|---|---|---|---|
| taylorwilsdon/google_workspace_mcp | unclear in OAuth 2.1 mode, likely one account per connector | yes | read and send | yes, incl. .docx | yes | read-only flag, tool tiers |
| bakissation/mcp-google-multi | yes, by alias | yes | likely | yes | yes | writes denied by default, encrypted tokens; young |
| Google's official Workspace servers | one account per connector, one server per product | yes | ? | yes | yes | your own scopes |
| aaronsb/google-workspace-mcp | yes | yes | read to disk | yes | no (stdio) | read-only per account |
| orieg/gws-connector | yes | no reply tool | read | yes | no (stdio) | per-account OAuth |

taylorwilsdon is MIT and the most mature: borrow from it where useful (Office
text extraction, multipart building), with attribution.

## Decided

- **Name.** Porter: the one at the door who receives everything and decides
  what goes out. "Google" appears only descriptively: repo `porter-google-mcp`
  (or similar), npm package with google in it, never in the OAuth app name,
  which must not contain Google product names. Tagline: "A better Google
  Workspace MCP."
- **Moved, not rewritten.** The Google code comes over with its comments,
  then the assistant it came from depends on Porter.
- **Accounts.** A Workspace account can use its organisation's Internal
  OAuth client. Personal Gmail and accounts in other organisations cannot,
  so they use a second, **External client set to In production but
  unverified**: one warning screen per account, and
  no 7-day refresh-token expiry that Testing mode would bring. So an account
  record names its OAuth client; one server holds several clients.
- **Scope of v1 features:** multi-account mail, Drive and Docs read,
  Office attachment reading, sending attachments.
- **Surfaces:** in-process (as a library) and claude.ai (streamable HTTP + OAuth 2.1).
  stdio comes for free.
- **Delivery:** small PRs, one per feature, from main.
- **Self-hosted only.** Everyone runs their own Porter with their own OAuth
  client; there is no shared service and no shared client. Locally that is
  just `npx` started by the MCP client; for claude.ai it is the HTTP server on
  the user's own box or tunnel. Tokens and mail never pass through anyone
  else. It also keeps the costs at zero: Gmail and Drive scopes are
  restricted, and only a shared, verified client would need Google's paid
  yearly security assessment. Bring-your-own-client costs one "unverified
  app" warning per account. (Settled 2026-12-04.)
- **Approval happens where the user already is.** Porter works on its
  own, so red actions cannot depend on some other app's phone gate. The default
  Approver asks in the chat client itself, picking the best channel the
  client declares when it connects (see "Approver"). Tiers stay: they are
  Porter's, and say which calls need a yes. (Settled
  2026-12-04.)
- **Package and repo:** `porter-google-mcp` on npm (unscoped, so `npx` works
  without a scope), repo `Klievan/porter-google-mcp`. A suite scope can come
  later; GitHub redirects if the repo moves to an org. (Settled 2026-12-04.)
- **License:** Apache-2.0, for the patent grant. (Settled 2026-12-04.)
- **Runtime:** plain Node-compatible TypeScript, built to `dist/` with tsc;
  bun runs the source directly. Tests stay on `bun test` so the tests moved
  unchanged. The build uses Node's types only, so a Bun-only API in shipped
  code fails the build, and CI loads the built package in plain Node.
  (Settled 2026-12-04.)

## Open decisions

1. Attachment sources for sending. **Assumed for v1:** attachments of other
   messages, and local files. Drive files once Drive read exists.

## Architecture

```
packages/core     tiers, Approver, sanitising/datamarking, audit hook,
                  account registry, token storage, transports
packages/google   gmail, calendar, drive, docs tools on top of core
(host app)        imports both, adds its own tools, plugs its gate in
```

This is the target. It starts as one package with `src/core/` and
`src/google/`; split `core` into its own package once a second service
needs it.

### Approver

Every tool declares a tier:

- **green**: reads.
- **yellow**: reversible writes that stay in the mailbox (labels, archive,
  mark read, a draft, creating or updating a calendar event with no other
  attendees).
- **red**: anything that goes out the door or cannot be taken back: send,
  `send_draft`, forward, delete, and any calendar create, update or delete
  that has attendees, because Google mails them an invitation or
  cancellation.

Green runs. Yellow and red call the Approver with a complete, human-readable
description of the effect: From, To, Cc, Bcc, Reply-To, subject, the full
body, and each attachment's name, size and hash. The Approver returns allow
or deny. Anything else (throw, timeout, malformed) is deny.

`ask` lets yellow through and asks on red. `webhook` forwards yellow and red
alike, so whatever answers it (a host app) can keep stricter rules, such as
escalating yellow to red when the request came from external content. A
custom in-process Approver sees both too.

Built in:

- `ask` (the default). Asks the human in the chat client, using the best
  channel the client declares in its capabilities at connect time:
  1. **Elicitation**, the MCP request for user input. Among the clients
     targeted here, Claude Code declares it. Claude Desktop is unclear (its
     feature request was closed as done in March 2026, while other sources
     still report it missing), claude.ai does not, and nothing confirms it
     for ChatGPT. The spike settles each. Allow only on an `accept` reply
     whose content has an explicit `approve: true`; decline, cancel, or an
     accept without that field is deny.
  2. **An approval card** through MCP Apps, the official UI extension that
     Claude (web and Desktop) and ChatGPT render. Porter draws the card
     itself, so the model cannot word the summary. It shows everything the
     description above lists, the full body included: a body preview would
     let the unseen rest be approved. Everything in it is rendered as text,
     never as HTML, because the body is untrusted mail content and script
     running inside Porter's card could press Approve with the real code.
  3. **No channel.** Red tools are not registered at all: the server is
     built per session and knows the client's capabilities, and a missing
     tool is safer than one that always refuses. The model can still draft
     (yellow), so a reply ends up in Gmail's drafts and the human presses
     Send there. Deletes are simply unavailable in such a session.
- `drafts-only` (the same as "no channel", by choice), `deny`, `allow`
  (explicit opt-in, logged loudly), and `webhook` (POST the description,
  wait for a signed answer). A host app plugs in its existing gate,
  and the claude.ai server can point `webhook` at it, so a send started in
  claude.ai can still ask the owner on their phone.

**The model must not be able to approve its own action.** This is the risk
the card adds; elicitation has no confirm call, so it does not apply there.
The Approve button calls a confirm tool marked app-only. The MCP Apps spec
makes the host keep app-only tools out of the model's tool list, but does
not require it to refuse a model that calls one by name, so hiding is a
convenience and the one-time code is the gate:

- issued per approval, bound to the session, the account and a hash of the
  exact payload, single use, and expiring after 10 minutes (expired is deny,
  which is what makes "timeout means deny" enforceable in an asynchronous
  flow);
- delivered to the card in the tool result's `_meta` only, never in
  `content` or `structuredContent`, which a host may show the model (ChatGPT
  has treated `structuredContent` as model-visible);
- never echoed by the card through `ui/update-model-context` or `ui/message`.

A confirm without a valid, unused, unexpired code for that payload is deny.
The spike checks per client that the model cannot see or call the confirm
path; a client where it can gets "no channel" instead.

The client's own permission prompt is a second layer, never the gate: every
tool sets `readOnlyHint` and `destructiveHint`, so Claude and ChatGPT may
ask before writes on their side too. The hints are advisory, and Porter
cannot see whether that prompt was shown or set to "always allow", which is
why it does not count.

The original `draftMismatch` rule carries over: the thing approved must be the
thing sent. Today it refuses any draft with Cc, Bcc, Reply-To, a foreign From,
an attachment, or HTML with a link, because the original approval could not show
them. Each refusal is lifted only once the approval shown to the human
displays that field (the card above does for Cc, Bcc and Reply-To;
attachments come with step 8), never before.

### Datamarking is a layer, not the guarantee

Untrusted text is datamarked (spotlighting, Hines et al. 2024) and scanned
for injection phrasing before a model sees it. Both are cheap and cut
casual attacks, but adaptive attacks (Nasr et al. 2025, "The Attacker
Moves Second") get past every prompt-level defence they were tried against,
spotlighting included. So Porter never markets injection detection as
protection, and nothing depends on it: the guarantee is that red actions
need a yes on the exact payload, from the human by default.

A model quoting what it read copies the marker. `buildRfc2822` strips it
from subject and body, and refuses it in address fields, where stripping
would change the recipients after approval.

### Accounts and tokens

From the original: the account registry, token refresh and allowlist, and
the consent flow (identity taken from the grant, not the login hint). Changes: an account names its OAuth client; tokens encrypted at rest;
read-only can be set per account at consent so the token itself cannot write.
Scopes: `gmail.modify`, `calendar`, `userinfo.email` (`tasks` dropped on
2026-12-05 until a tool uses it), plus
`drive.readonly` (restricted, fine for In-production-unverified personal use,
would need Google's security assessment for a verified public app).
Note `drive.file` does not work for reading existing Docs.

### Tools

From the original mail server (its generic part): `list_emails`, `get_email`,
`get_thread`, `draft_email`, `discard_draft`, `send_draft`, `send_email`,
`read_attachment`, `mark_read`, `mark_unread`, `archive_email`, `list_labels`,
`create_label`, `add_label`, `remove_label`, `list_events`, `get_event`,
`list_calendars`, `freebusy`, `create_event`, `update_event`, `delete_event`.

New: `forward_email` (general, red), attachments on `draft_email` and
`send_email`, `read_attachment` for .docx/.xlsx/.csv (unzip and read the XML;
taylorwilsdon's approach), `save_attachment`, `drive_search`, `drive_read`
(Docs and Sheets as text or markdown, other files by type), `drive_export`.

Owner-specific tools (triage, mail rules and the like) stay in the host app.

## Bringing the code over

The public history starts fresh. The upstream files carried real addresses,
a real Message-ID and real subjects in comments and fixtures, and a live
canary token as a code default, so they were copied in clean rather than
extracted with their history: same code and same arguments in the comments,
identifying details replaced with synthetic ones, fixtures rewritten. The
canary is env-only in Porter, with no default.

**Proposed, to confirm with the owner:** Porter owns the sanitisers.
Datamarking and injection detection live in `src/core/defenses.ts`, the
Gmail and Calendar sanitisers in `src/google/sanitize.ts`, and the original
imports them from Porter, so there is one copy, not two.

## PR order

1. Scaffold: package layout, tsconfig, test runner, CI, license, this plan.
2. Move, in three slices:
   - 2a (done): the pure layer. Auth, token refresh and the API helpers;
     datamarking, injection detection and the sanitisers; threading, MIME,
     label safety and `draftMismatch`. With their tests, and no runtime
     dependencies. Default paths and env vars are Porter's own
     (`PORTER_ACCOUNTS_FILE`, `PORTER_CREDENTIALS_DIR`,
     `PORTER_ALLOWED_ACCOUNTS`, `PORTER_CANARY_TOKEN`).
   - 2b (done): the read-only mail and calendar tools on
     `@modelcontextprotocol/sdk`, built per session, with a stdio bin.
     Only green tools: drafts, labels and sends go through the Approver,
     so they arrive with it in step 3, not here. With several accounts
     connected, a call must name one; ids are checked before they reach a
     URL path. The gaps found in review of 2a: Date is datamarked;
     Message-ID, In-Reply-To and References are no longer returned (a
     reply names the Gmail id it answers and Porter reads the headers from
     Gmail itself); To is scanned; a meeting link is kept only if it is a
     bare https URL. Newlines are not marked, by choice: a line almost
     always has a space in it, and marking newlines would change how
     bodies read for no measured gain.
   - 2c: the assistant this came from imports Porter and drops its copies,
     with no behaviour change. Done outside this repo.
3. **Started (2026-12-05):** the Approver interface and gate in
   `src/core/approver.ts`. `buildServer({ approver })` takes any Approver,
   and the bin picks one from `PORTER_WRITES` and `PORTER_APPROVER`. The
   built-ins are `ask`, `drafts-only`, `deny` and `allow`, plus the yellow
   mail tools `draft_email`, `mark_read`, `mark_unread`, `archive_email`,
   `add_label`, `remove_label` and `create_label`. A write on an account
   connected read-only is refused before Google is called. Then the red
   tools `send_email` and `send_draft`. With `ask` they are registered only
   for a client that declares elicitation, and they send only on accept
   with `approve: true`. `send_email` sends the exact bytes that were
   described. `send_draft` refuses what the approval cannot show, reads the
   draft again after the yes, and refuses to send if it changed. Review
   then closed the ways a model could fake or hide part of the prompt. A
   subject with a line break, control or invisible characters, more than
   three blank lines in a row, and lookalike (non-ASCII) addresses are all
   refused. The server writes a "Body: N lines" line itself. Sends are
   capped at 20,000 characters. `send_draft` only takes a single plain text
   part with an allowed set of headers, shows display names and threading,
   and compares exactly after the yes. Not yet verified:
   - that interactive Claude Code shows the whole body in its prompt (a
     spike step);
   - which headers Gmail puts on drafts written in its own UI, which may
     need adding to the allowed set. Next: the card after the spike, then calendar
   writes, whose tier depends on the attendees per call.
   Originally: Approver interface in core; the `ask`
   chain (elicitation, approval card, no channel). Spike first, as a throwaway
   server with one fake send tool, in Claude Code, claude.ai, Claude Desktop
   and ChatGPT: which channel each client gets, that the card renders, and
   that the model can neither see the one-time code nor call the confirm tool
   itself. Record the results in this file before writing the real thing.

   **Spike results so far** (`spike/`, 2026-12-05):

   | Client | Declares | Model sees code | Model can call confirm |
   |---|---|---|---|
   | Claude Code 2.1, headless | elicitation (form, url) | n/a | no: hidden, and "No such tool available" by name |
   | Claude Code, interactive | to test | | |
   | Claude Desktop | to test | | |
   | claude.ai | to test | | |
   | ChatGPT | to test | | |

   - Headless and `--dangerously-skip-permissions` both answer elicitation
     with `cancel`. `ask` therefore denies in those modes rather than
     failing open, but it also means a headless run can never send, only
     draft. That is acceptable; `webhook` is the route for unattended use.
   - A send tool registered in the server's `oninitialized` hook was in
     Claude Code's tool list, so "no channel, no send tool" can work.
     Over HTTP, a `tools/list` posted before `initialized` would see no
     send tool yet, which is the safe direction; the real Approver still
     checks capabilities again at call time.
   - By construction, not measured: the server puts the code only in
     `_meta`. Against the SDK client over HTTP, a confirm with a wrong
     code, from another session, or a second time was refused. A wrong
     code does not burn the approval in the spike; the real one should, so
     guessing gets one try. Whether a model can see `_meta` is what the
     client runs answer.
   - The SDK parses client capabilities with a strict schema, so a UI
     declaration outside `extensions` or `experimental` would not reach
     the server.
     That is why the spike can force the card.
4. **Encryption at rest done (2026-12-05):** tokens are sealed with
   AES-256-GCM and bound to their account. The key is one random value per
   install, kept in the OS secret store through `@napi-rs/keyring` (macOS
   Keychain, Linux Secret Service, Windows Credential Manager). With no
   store, Porter stops; `PORTER_KEY_FILE` opts in to a key file. On Linux
   the store is pinned to the Secret Service (the library would otherwise
   fall back to the kernel keyring, which a reboot clears), and a new key is
   never minted while sealed tokens exist. Plain files from before are
   sealed on first read. Still to do:
   multi-client accounts: External client, account records naming their
   client, reauth per account.
5. CLI onboarding, so adding a workspace is easy for anyone. **Started
   (2026-12-05):** `setup`, `add [--read-only]` and `list` work against one
   OAuth client, with PKCE, identity only from the grant (no fallback to the
   hint), and a grant missing a needed scope refused. Scopes are now only
   what the tools use: `gmail.modify` and `calendar` (or their read-only
   versions), plus identity, and `drive.readonly`, which is optional: an
   account without it keeps mail and calendar, and the Drive tools tell it
   to run `add` again. `tasks` is left out because no tool uses it.
   Still to do: `--client <name>`, which needs step 4's multi-client accounts,
   and write tools must check that an account's granted scopes allow the
   write before calling Google. Originally:
   `porter-google-mcp setup` (one time: walks through the Cloud Console pages
   in order, takes the client JSON and checks it; Google has no API to
   create a Desktop OAuth client, so this is guided, not scripted) and
   `porter-google-mcp add [--client <name>]` (per account: browser consent,
   loopback redirect, identity from the grant, token stored encrypted, prints
   the config block for Claude Desktop and Claude Code).
6. **Done (2026-12-07):** `read_attachment` reads PDFs (unpdf), .docx and
   .xlsx (fflate plus a linear scan of the XML), .csv and plain text, and
   returns images as images. Text and filenames are datamarked and
   scanned, the filename included. A file whose bytes do not match its
   label is refused, images included (typed by their bytes, 5 MB at most).
   Parsing runs in a worker thread with a 256 MB heap and a 20 second
   limit, so a hostile file costs one failed call, never the server; the
   review had found regexes that went quadratic, a row that asked for
   16,384 cells of padding, and zip headers that understate their size.
   The XML is now scanned linearly, output stops at the text cap, and PDFs
   are read page by page, 50 pages at most. Both libraries are pinned
   exactly to their previous release, since each had published a new one
   the same day.
7. **Done (2026-12-07):** `search_drive` and `read_drive_file`, under
   `drive.readonly` in both full and read-only grants (no tool writes to
   Drive). Search is built from fixed clauses and escaped literals, never
   the model's raw query, and leaves out the trash. Docs and Slides export
   as text, a Sheet as .xlsx (CSV export gives only the first sheet), and
   uploaded files go through the attachment reader. Shortcuts are followed
   once, and only ids checked by Porter go into a path. Bytes are streamed
   and stopped at the cap, with a 60 second limit. Drive's 403 refusals
   that are not about the grant (downloads turned off, export too large,
   rate limits, domain policy) get plain messages, so the model does not
   tell the human to reconnect. Others' files are marked in search
   results, and names are scanned. Drive is optional at consent: an
   account without it is told to run `add` again instead of meeting a 403.
   The read-only check is now an allowlist of scopes.
8. Sending attachments, with the approval showing each attachment.
9. **Deferred (2026-12-07).** Remote use goes through Porter on stdio on
   the owner's own machine first: Claude Code's Remote Control from the
   phone, or SSH to a box running Porter and Claude Code. Neither puts
   Porter on the internet. Still to check: whether the elicitation prompt
   reaches the phone through Remote Control. If phone use needs more, the
   remote server's login delegates to Google, with an allowlist of the
   owner's addresses; Porter issues its own short-lived, audience-bound
   tokens with rotating refresh tokens, and never passes Google tokens
   through. Originally: Streamable HTTP + OAuth 2.1, webhook Approver, claude.ai connector
   behind your own tunnel. Docker image and a short self-hosting guide.
10. Presentation, then publish:
    - `--demo` mode on synthetic accounts and mail (shared with the tests),
      and a README GIF recorded from a `vhs` tape against it: connect two
      accounts, a model asks to send, the approval shows, deny, nothing
      sent. The tape lives in the repo so CI can re-render the GIF.
    - Logo (simple door or key mark, one colour, SVG for light and dark).
      **Done**, in `docs/media/`: an open doorway (an arch cut through the
      bottom edge of a rounded tile, so nothing is drawn across the
      threshold) plus a PORTER wordmark drawn as stroked paths, so no font
      is needed. One colour per theme: `#1F4E5B` (deep teal) on light,
      `#8CCFDB` on dark; teal keeps clear of Google's four colours.
      `logo-light.svg` and `logo-dark.svg` feed the README `<picture>`;
      `mark.svg` is the square avatar/favicon (checked at 16px). Not
      Google-like on purpose: no envelope, no multicolour.
    - **Done:** social preview, `docs/media/social-preview.png` (1280x640)
      from `social-preview.svg` (system font stack; re-render with headless
      Chrome after editing). GitHub has no API for it: upload it by hand in
      repo Settings, Social preview.
    - **Done:** README hero (logo `<picture>`, tagline lines, CI and
      licence badges). No npm badge until the package is published.
    - The approval is the brand. The name already says it: the porter is
      the one at the door who decides what goes out. Lines, built on that:
      - Under the tagline: "Every inbox in one connector. Nothing goes out
        the door without you."
      - Heading of the approvals section: "Your agent writes. You send."
      Keep the tone calm and factual; no "AI disaster" fear marketing.
    - Screenshots of the approval in each client, against `--demo` data:
      the elicitation prompt in Claude Code, the approval card in claude.ai
      and in ChatGPT, and the drafts fallback in Gmail. Side by side in the
      README under "Your agent writes. You send.", so a visitor sees in one
      glance that it works in the client they use. Kept in `docs/media/`
      with the steps to retake them, so they are redone when the card
      changes.
    - README: tagline, GIF, 30-second quick start, approval screenshots,
      comparison table.
    - Trust: `SECURITY.md` with the threat model (injection through mail,
      fail-closed Approver, datamarking), CHANGELOG, npm provenance through
      trusted publishing, badges.
    - For models: tool descriptions that state tier and when not to use the
      tool, `llms.txt`, exact config snippets per client.
    - Remove `"private": true` from package.json (it guards against an
      accidental publish of the empty scaffold).
    - Listings: official MCP Registry (`server.json`), awesome-mcp-servers,
      Glama, Smithery. Only once v1 works.

## Suite (later)

Porter can be the first of a set of MCP servers sharing `core`. Rule: ship
Porter well before starting the second one.
