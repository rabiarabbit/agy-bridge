# agy-bridge

Two unofficial Claude Code plugins for the Google Antigravity CLI (`agy`):

| Plugin | What it does |
| --- | --- |
| [`agy`](plugins/agy/README.md) | Lets Claude Code hand tasks to agy like one of its own subagents, over the Agent Client Protocol (ACP). A local broker runs the official `agy acp`. The relay subagent `agy:worker` forwards Claude's brief and brings agy's result back. The `/agy:delegate` skill tells Claude how to brief agy, settle its approvals, answer its questions, and follow up. |
| [`agy-live`](plugins/agy-live/README.md) | A pane beside the chat that shows the agy jobs the current session started, live: status, what agy is doing, its tool calls and changed files, the streamed reply, token use, and a Cancel button. It reads the snapshot the `agy` broker writes, so it needs the `agy` plugin. Its labels are in Chinese. |

This project is not affiliated with or endorsed by Google or Anthropic.

## Requirements

- Claude Code (tested with 2.1.331).
- Node.js on PATH (tested with Node 24). The broker and the CLI are plain Node scripts with no dependencies.
- The Antigravity CLI `agy` (tested with 1.5.20), installed and signed in with your own account.
- Tested on Windows 11 only.

## Install

At the prompt of a terminal session:

```
/plugin install agy --marketplace rabiarabbit/agy-bridge
/plugin install agy-live --marketplace rabiarabbit/agy-bridge
```

Answer `y` to add the marketplace, then choose a scope (the user scope comes first; press Enter).

From a shell:

```
claude plugin install agy --marketplace rabiarabbit/agy-bridge
claude plugin install agy-live --marketplace rabiarabbit/agy-bridge
```

In the desktop app, `/plugin` does not run. Instead:
1. Click + next to the prompt box, then Plugins.
2. Add marketplace with `rabiarabbit/agy-bridge`.
3. Add plugin.

## Use

- Ask Claude to give a task to agy, or run `/agy:delegate <task>`.
- `/agy-live` opens the pane. The pane also opens by itself when the session starts an agy job.
- `agy-bridge health` checks the broker and agy. `agy-bridge stop` stops the broker.
- In Claude Code's auto permission mode, the first `agy-bridge run` can be refused. [Claude Code's auto mode](plugins/agy/README.md#claude-codes-auto-mode) explains why, and which allow rules prevent it.

## Terms of use

Read the [Antigravity Additional Terms](https://antigravity.google/terms) and the [Antigravity FAQ](https://antigravity.google/docs/faq) yourself before using this. Here is where things stood on 2026-12-01.

**Permitted.** Section 6 of the terms was rewritten around 2026-12-01. It now permits running the unmodified Antigravity harness through its supported interfaces. That includes wrapping it in a third-party UI over ACP and calling it as a tool or subagent from another harness.

**Not permitted:**
- using Antigravity credentials, such as OAuth tokens, in third-party software outside the official runtime;
- modifying or bypassing the runtime, or turning the harness into a raw model proxy for an external agent loop;
- sharing, pooling, or reselling entitlements across users.

**How this project stays inside those lines:**
- It launches only the official `agy acp`, with documented flags. It never uses `--dangerously-skip-permissions`; permission requests are answered through ACP itself.
- It never reads agy's credentials and never calls Google APIs itself.
- It forwards Claude's task brief unchanged. It adds no system prompt, tool schemas, or Claude transcript, so agy remains the agent doing the work.
- It uses one account with at most 3 jobs at a time, and never rotates accounts.

**Before the rewrite, the answer was different.** In public replies, such as one from a maintainer in [google-antigravity/antigravity-cli#1493](https://github.com/google-antigravity/antigravity-cli/issues/1493) on 2026-11-12, consumer sign-ins could not let another agent drive `agy acp` or `agy -p`. That is what this project does, so its use rests on the 2026-12-01 text.

**What this means for you:**
- The terms can change again.
- Automated enforcement may lag behind the text.
- Your account is your responsibility.
- For heavy or unattended automation, sign agy in with a Gemini API key, which falls under the Gemini API terms, instead of a consumer Google sign-in.

On the Claude side, everything runs inside the unmodified Claude Code with your own sign-in. The plugins never touch Claude credentials.

## Privacy

- agy sends your briefs, and the files it reads, to Google, as with any use of agy.
- The broker logs prompts and replies on your machine under `~/.agy-bridge/` (`AGY_BRIDGE_HOME`): `broker.log`, plus one event log per job in `jobs/`. Delete them when you no longer need them.
- Nothing else leaves your machine. The broker listens only on 127.0.0.1, behind a random bearer token. The pane reads a local file.

## Status

Prototype: `agy` 0.1.1, `agy-live` 0.1.0. What has and hasn't been verified is listed in [plugins/agy/README.md](plugins/agy/README.md#verification-status).

## License

MIT. See [LICENSE](LICENSE).
