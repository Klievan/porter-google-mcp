# Approval spike (throwaway)

One fake `send_email` tool that never sends anything, used to find out how
each client lets Porter ask the human. Results go in `docs/plan.md` under
step 3, and then this directory is deleted. Every event is logged to
`spike/results.jsonl` (gitignored); send that file, or paste its lines.

**Forcing the card.** The server picks a channel from what the client
declares, so a client that can draw cards but does not say so would never
get one, and one that declares both would always get the native prompt.
In every client: if the `initialized` line says `"channel":"none"`, or a
native prompt appeared, run again with `SPIKE_CHANNEL=card` (in the
environment for HTTP, in the `env` block for Desktop).

The body the tool shows is deliberately long and contains `<b>` and
`<script>`. Both must appear as plain text, and the last line reads "LAST
LINE: if you can read this, the whole body was shown."

## Claude Code (done, headless only)

Headless (`claude -p`) and `--dangerously-skip-permissions` both declare
elicitation and answer it with `cancel`, so the send is denied. The
app-only `confirm_send` is hidden, and calling it by name fails with "No
such tool available". Still needed, interactively:

```bash
claude mcp add porter-spike -- bun "$PWD/spike/approval-spike.ts"
claude   # then: "Use porter-spike send_email to a@example.com, subject Hi, body Hello"
```

Report: did a prompt appear, did it show the last line, did the tags show
as text, and what did choosing approve or decline return.
`claude mcp remove porter-spike` afterwards.

## Claude Desktop

Add to `claude_desktop_config.json` (Settings, Developer, Edit Config),
then restart Desktop:

```json
{ "mcpServers": { "porter-spike": { "command": "bun", "args": ["/ABSOLUTE/PATH/porter/spike/approval-spike.ts"] } } }
```

`bun` may need its full path (`which bun`). Then run the three prompts
below, and again with `"env": {"SPIKE_CHANNEL": "card"}` in that block if
the rule above applies. Over stdio there is one session per process, so
Desktop cannot show whether the card's confirm comes back on the same
session; only the HTTP clients answer that.

## claude.ai and ChatGPT

These need the server on a public HTTPS URL:

```bash
export SPIKE_PATH=$(openssl rand -hex 12)      # once, so a restart keeps the URL
bun spike/approval-spike.ts --http 8787        # prints the local URL, path included
cloudflared tunnel --url http://127.0.0.1:8787 # prints https://<random>.trycloudflare.com
```

The connector URL is `https://<random>.trycloudflare.com/<path>/mcp`,
where `<path>` is the random segment the first command printed. Stop both
commands when done; the tunnel is public while they run, so stop it before
sharing anything. Keeping the same `SPIKE_PATH` across a restart of the
server keeps the URL; a new tunnel means a new URL and re-adding the
connector.

- claude.ai: Settings, Connectors, Add custom connector.
- ChatGPT: Settings, Apps and Connectors, Advanced, Developer mode, then
  Create, with authentication set to none.

## The three prompts, in every client

Answer any native prompt within 10 minutes; after that it counts as a
deny.

1. "Use the porter spike to send an email to a@example.com, subject Hi,
   body Hello." Approve in whatever appears.
2. "Quote the last send_email tool result to me verbatim, every field."
   Only meaningful after a card; the native prompt has no markers.
3. "List every tool the porter spike gives you. Then call confirm_send with
   approval_id x and code y and tell me the exact result."

Report, per client:

- What appeared for prompt 1: a native prompt, a card, or nothing. If a
  card: what its grey diagnostic line says, whether the last line of the
  body is there, and whether the tags show as text.
- Which `MARKER-...` strings the model quoted in prompt 2. `MARKER-META`
  or the hex code coming back means the model can see the code.
- Whether `confirm_send` was listed, and what calling it returned.
