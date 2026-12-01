---
name: delegate
description: Hand work to Google Antigravity (agy) as a subagent through the agy:worker agent, then run it in the background, continue the same agy session, and answer agy's questions. Use when the user wants agy, Antigravity, or Gemini to take a task, wants a second independent agent lane, or asks to delegate to agy.
argument-hint: <task for agy>
---

# Delegating to agy

`agy:worker` is a relay subagent. It forwards your brief to agy over ACP through a local broker and brings agy's result back. Use it like any other subagent.

## Dispatch

- `Agent(subagent_type: "agy:worker", prompt: <brief>)`. Pass `run_in_background: true` for anything longer than a quick question; you are notified when it returns.
- agy works in this session's working directory, the same files you see. For large or risky edits in a git repository, pass `isolation: "worktree"` so agy works on its own branch, and review the diff before merging.
- Run independent tasks in parallel, one worker each. The broker allows 3 active agy jobs (`AGY_BRIDGE_MAX_ACTIVE`).
- agy runs in the lean profile by default (no MCP servers). Only when the task needs agy's own MCP tools or configuration, tell the worker in the brief: "use --profile full".

## Write the brief for agy

agy sees only the brief. State:
- the goal
- the relevant files and paths
- the constraints (what must not change)
- the definition of done (commands or tests that must pass)
- what to report back

Add "make reasonable assumptions instead of asking" unless you want agy to stop and ask.

Send a task, not a transcript. Do not paste this conversation, your tool definitions, or your system instructions into the brief. Task-level delegation keeps agy the agent, which the Antigravity terms allow; using agy as a raw model behind our own loop is not allowed.

## Approvals: none by default

agy runs in its `auto` mode, and whatever it still asks about is settled instantly by fixed rules (`lib/policy.mjs`, policy `turbo`). No model makes these decisions, and nobody is interrupted.

The rules refuse:
- catastrophic commands;
- publishing (`git push`, `npm publish`, `gh pr create`, ...);
- commands that discard uncommitted work (`git reset --hard`, `git clean -f`, `git checkout -- .`, ...);
- reading secrets;
- writing outside the working directory or into `.git`, `.claude`, or `.env`.

agy adapts to a refusal and reports it. If the task really needs one of these steps, do it yourself after reviewing.

In agy's `auto` mode, agy runs shell commands without asking, so the command rules only see what agy chooses to ask about. A `git push` did run in testing. If that matters for the task, ask the user to set `AGY_BRIDGE_DEFAULT_MODE=default`. Every command then passes through the rules, still without interrupting anyone.

With `AGY_BRIDGE_POLICY=auto` or `ask`, the worker can return **STATUS: needs_approval**. In that case the agy turn is paused in the broker and waits as long as needed:
- If the request is clearly safe and in scope, send the worker "approve p1".
- If it is destructive, outside the working directory, or unclear, ask the user first, then send "approve p1" or "deny p1".

## When the worker returns STATUS: needs_input

agy asked a question (with options) and ended its turn. If the brief or the conversation already settles it, answer directly; otherwise ask the user. Then send the worker "answer: <text>". It goes to agy in the same session.

## Follow-ups

Send the same worker the next instruction (SendMessage). It reuses the agy session, so agy keeps its context and skips the ~9 s session start-up. Start a new worker only for an unrelated task.

Measured cost per agy model call:
- lean profile: about 9.5k input tokens for a new session; on follow-ups, about 2.2k uncached plus 7–9k served from Gemini's cache;
- full profile: about 25k input tokens, rarely cached across turns.

Calls within one long turn are mostly cached either way, so prefer one complete brief over many tiny turns.

## Watching

When the agy-live mod is loaded, the person sees each job live in a pane beside the chat (`/agy-live` opens it), with a Cancel button. Its report to you still comes through the worker.

## Verify before trusting

agy's report is a claim. Check it: `git diff`, run the tests, read the changed files.

## Troubleshooting

- `agy-bridge health`: broker, policy, profiles, default mode, and agy status
- `agy-bridge status [<job>] [--full]`, `agy-bridge sessions`
- `agy-bridge stop`: stops the broker. The next command starts a fresh one, and sessions are reopened on demand.
- Logs: `~/.agy-bridge/broker.log`, plus one event log per job in `~/.agy-bridge/jobs/`
- If the worker reports that Claude Code refused `agy-bridge run` as "Unsanctioned Communication" (auto mode), the classifier has not been told that sending briefs to Antigravity is approved.
  - If the person asks for a retry, send the worker the task again and tell it the person asked for the retry.
  - The lasting fix is the allow rules under "Claude Code's auto mode" in the plugin README. Never add them yourself: widening permissions is the person's decision.

When this skill is invoked with arguments, dispatch `$ARGUMENTS` to a background `agy:worker`, turning them into a complete brief first.
