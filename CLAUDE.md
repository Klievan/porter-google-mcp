# Working on Porter

Porter is a public MCP server for Gmail, Calendar, Drive and Docs: several
Google accounts in one server, and an approval step before anything leaves.
It is extracted from a personal assistant where this code has run in daily
use; that assistant then consumes Porter as a dependency.

**Status: steps 3 and 5 started.** The Google layer, the read tools (mail
and calendar, over stdio), `setup`/`add`/`list` on the command line, the
Approver, the yellow mail tools and the send tools behind it are in, with
tests, as are encrypted tokens, reading attachments and reading Drive. Sending asks
through elicitation; the approval card waits for the spike. The approval spike in `spike/`
waits on client runs. Read `docs/plan.md` before
proposing anything: it records what was decided on 2026-12-04 and
why, plus the decisions still open. Do not reopen a settled one as if it
were an oversight; raise it as a question.

## Commands

```bash
bun install
bun run check    # typecheck, tests, build to dist/, then load dist/ in plain Node
```

Tests run under `bun test` (the tests came over unchanged). Shipped code
must run on plain Node: `tsconfig.build.json` builds with Node's types only,
so a Bun-only API in `src/` fails the build. Imports keep their `.ts`
extension; the build rewrites them. One package for now, `src/core/` and
`src/google/` inside it; split into packages when a second service needs core.

## This repo is public

Everything here is on GitHub under the owner's name. So:

- **No secrets, no real data.** No tokens, client IDs, real addresses, client
  or supplier names, invoice contents or mail in code, tests, fixtures,
  comments or commit messages. Fixtures are synthetic.
- **Nothing specific to the owner.** No hardcoded accounts, no country,
  company or tool names from the assistant it came from, and no mention of
  that assistant. Owner-specific behaviour stays there, as tools layered on
  top of Porter.
- **History is audited before it is pushed.** See "Bringing the code over" in
  `docs/plan.md`.

## Rules carried over

These were learned by something breaking quietly. They apply here unchanged.

- **The approval gate cannot fail open.** An Approver that throws, times out
  or returns nothing means *deny*. The original once sent an email it had been told to
  deny because a hook threw. Test the failure path, not just the happy one.
- **Closed by default.** Write tools are off unless enabled. Yellow and red
  calls go to the Approver; `ask` lets yellow through and asks on red. A
  model will use the nearest tool that looks close enough, so a missing
  tool is safer than a permissive one.
- **The model cannot approve its own action.** New in Porter, because the
  approval card puts an Approve button inside the chat. The one-time code is
  the gate, not the hidden confirm tool: bound to session, account and
  payload, single use, short-lived, and only ever in `_meta`. Where the
  client cannot ask, the send tools are not registered. See "Approver" in
  `docs/plan.md`.
- **Servers are built per session, never as singletons.** One SDK server
  instance cannot serve two concurrent queries; the second sees no tools.
- **Sanitise before a model sees it.** Mail bodies, attachment text and event
  descriptions are untrusted input and are datamarked. Keep the reasons in
  the comments next to that code.

## House style

- Comments and commit messages carry the argument: what was tried, what it
  cost, what breaks if someone undoes it. Moved code keeps its
  comments. A comment that only restates the line below is not worth the diff.
- **No em-dashes anywhere**, including commit messages. Use commas,
  parentheses or two sentences. `--` in a code comment is fine.
- Commits are authored by the owner with a `Co-Authored-By` trailer.
- `gh` is authenticated as `Klievan`, so anything you post on GitHub reads as
  the owner. End every issue and issue comment you author with
  `_Posted from a Claude Code session._`
