# agy-live

A pane beside the Claude Code chat that shows, as they run, the agy jobs this session started. It needs the [`agy`](../agy/README.md) plugin: the pane reads the snapshot that plugin's broker writes. The pane's labels are in Chinese.

## What it shows

For each job this session started, the pane shows:
- the status and elapsed time;
- what agy is doing now: thinking, running a tool, or writing;
- its recent thoughts, tool calls, and changed files;
- pending approvals and agy's questions;
- the streamed reply;
- context and token use.

Each job also has a Cancel button, which runs `agy-bridge cancel`. Jobs from other sessions or a plain terminal are folded under one line.

Outside the pane:
- The status line counts running jobs and open questions.
- A toast appears when a job finishes, fails, or asks something.
- If the snapshot stops changing for 3 heartbeats while a job runs, the pane says the broker may have exited.

## How it works

- The broker rewrites `~/.agy-bridge/live.json` (under `AGY_BRIDGE_HOME` when that is set) at most 4 times a second while something changes. While a job runs, it also rewrites the file every 5 s as a heartbeat.
- Each job records `origin`: the Claude Code session that sent the brief (`CLAUDE_CODE_SESSION_ID`, which subagents share with their main session). That is how the pane tells this session's jobs from the rest.
- The pane checks the file's modification time every 0.5 s while a job runs, and every 2 s otherwise. It reads the file only when it has changed.
- It makes no model calls, and needs no token or socket.

## Install

At the prompt of a terminal session, install it together with `agy`:

```
/plugin install agy --marketplace rabiarabbit/agy-bridge
/plugin install agy-live --marketplace rabiarabbit/agy-bridge
```

The repository README's [Install](../../README.md#install) section covers the shell and the desktop app.

## Command

`/agy-live` opens the pane.

## Tests

```
claude plugin test plugins/agy-live
```
