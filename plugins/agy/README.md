# agy: Google Antigravity as a Claude Code subagent (prototype)

Lets Claude Code use the Antigravity CLI (`agy`) like one of its own subagents, over the Agent Client Protocol (ACP). Claude dispatches a task, keeps working, gets notified when agy is done, continues the same agy session later, and answers agy's permission requests and questions.

```
Claude ── Agent(subagent_type: "agy:worker", run_in_background) ──▶ agy:worker (haiku relay, Bash only)
                                                                      │ agy-bridge run | wait | respond | cancel
                                                                      ▼
                                                       broker (long-lived, 127.0.0.1 + bearer token)
                                                       ├── lean profile ── ACP/stdio ──▶ agy acp --gemini-dir <clean dir>
                                                       └── full profile ── ACP/stdio ──▶ agy acp (your normal config)
```

## Pieces

| Path | Role |
| --- | --- |
| `agents/worker.md` | `agy:worker`, a haiku relay that forwards the brief verbatim and reports back |
| `skills/delegate/SKILL.md` | `/agy:delegate`: how the main session dispatches, briefs, approves, answers, and follows up |
| `bin/agy-bridge` (`.cmd`) | CLI on the Bash/PowerShell PATH while the plugin is enabled |
| `lib/broker.mjs` | Owns the `agy acp` processes, ACP sessions, the job table, and parked permission requests |
| `lib/acp.mjs` | Minimal ACP (JSON-RPC 2.0 over stdio) client, no dependencies |
| `lib/policy.mjs` | Approval policy: which agy requests pass without asking |
| `hooks/hooks.json`, `scripts/guard-worker.mjs` | Keeps `agy:worker` from running anything but `agy-bridge` / `git status|diff` |
| `test/policy.test.mjs` | `node --test plugins/agy/test/policy.test.mjs` |
| `test/frontmatter.test.mjs` | `node --test plugins/agy/test/frontmatter.test.mjs`: the agent and skill frontmatter is valid YAML with the intended settings |

## CLI

```
agy-bridge run [--new | --session <id>] [--profile lean|full] [--cwd <dir>] [--model <id>] [--mode <id>]
               [--timeout <sec>] [--no-wait] [--prompt <text>]        # prompt on stdin otherwise
agy-bridge wait <job> [--timeout <sec>]
agy-bridge respond <job> [--request <pN>] (--allow | --deny | --option <optionId>)
agy-bridge cancel <job>
agy-bridge status [<job>] [--full] | sessions | health | stop
```

Each command prints one JSON object. Exit codes: `0` done, `10` needs_approval, `13` needs_input, `11` still running, `12` cancelled, `1` failed, `2` bridge error.

## Profiles and token cost

| Profile | agy runs with | Input tokens per model call (measured) |
| --- | --- | --- |
| `lean` (default) | its own clean config dir (`~/.agy-bridge/agy-lean`): no global MCP servers, GEMINI.md, or user plugins; same Google sign-in | new session ~9.5k; follow-ups ~2.2k uncached + 7–9k cached |
| `full` | your normal agy configuration | ~25k; cross-turn cache hits were rare in tests |

Most of the full profile's base cost is the MCP tool listing (agy puts every connected server's tools in its system prompt). That listing also seems to change between turns as servers connect, which would explain why the full profile rarely reuses Gemini's cache across turns while the lean profile does. Calls within one turn are mostly cached in both profiles, so long multi-step turns are cheap; many tiny turns are not. `--include-default-customizations=false` made no measurable difference.

A session stays on the profile it was created with. `AGY_BRIDGE_PROFILE` changes the default.

## Approvals and questions

- **Nobody is asked by default.** New sessions run in agy's `auto` mode (`AGY_BRIDGE_DEFAULT_MODE`), and anything agy still asks about is decided by the rules in `lib/policy.mjs` (`AGY_BRIDGE_POLICY`). No model is involved:

  | Policy | Behavior |
  | --- | --- |
  | `turbo` (default) | Allows everything except a deny list. The deny list covers: catastrophic commands (`rm -rf /`, `curl \| sh`, formatting); publishing (`git push`, `npm publish`, `gh pr create`, ...); commands that discard uncommitted work (`git reset --hard`, `git clean -f`, `git checkout -- .`, ...); reading secrets (`.ssh`, `.env`, keys); and writing outside the session directory or into `.git`, `.claude`, or `.env` |
  | `auto` | Routine work passes. Installs, network calls, git writes, inline code, chained commands, and anything outside the directory go back to Claude as `needs_approval` |
  | `ask` | Everything goes back to Claude |

- **What agy asks about** (measured with agy 1.5.20 on Windows):

  | | agy `auto` mode (default) | agy `default` mode |
  | --- | --- | --- |
  | Reads and edits inside the directory | Not asked | Not asked |
  | Shell commands | Not asked: agy decides itself, so the deny list never sees them (`git push` ran) | Asked: every command goes through the policy (`git push` was refused) |
  | Writes outside the directory | Asked, then refused by `turbo` | Asked, then refused by `turbo` |
  | Writes under the system Temp folder | Not asked | Not asked |

  To apply the command deny list, set `AGY_BRIDGE_DEFAULT_MODE=default`. It costs nothing extra: the policy answers instantly and nobody is interrupted.
- **Parked requests** (`auto` and `ask` policies only) wait as long as needed; this was tested with a 75 s wait. The broker never picks "always" options, which would write permanent rules into agy's settings.
- **Questions.** agy's `ask_question` tool doesn't call the client. Instead it puts the question in its reply, leaves the tool call pending, and ends the turn. The broker turns that into `needs_input` with the structured questions, and the answer is the next prompt in the same session. A brief that says "make reasonable assumptions instead of asking" avoids most of these stops.

## Claude Code's auto mode

In Claude Code's auto permission mode, the classifier can refuse the worker's `agy-bridge run` as "Unsanctioned Communication". This is not a misreading. The brief, and the files agy reads, go to Antigravity's backend, and the classifier does not know you approved that channel. A retry that you explicitly ask for usually passes.

To let these calls through on the first try, add these rules to `permissions.allow` in your own `~/.claude/settings.json`:

```json
"Bash(agy-bridge run *)",
"Bash(agy-bridge respond *)",
"Bash(agy-bridge wait *)"
```

They widen what runs without asking, so add them only if you accept that. The plugin never changes your settings.

## Other behavior

- **Sessions**: `--new` opens a session in `--cwd` (default: the current directory). `--session <id>` continues it; after a broker restart the session is reopened with `session/resume`, falling back to `session/load`.
- **Limits**: 3 active jobs (`AGY_BRIDGE_MAX_ACTIVE`), one prompt per session at a time. The broker exits after 30 idle minutes (`AGY_BRIDGE_IDLE_MINUTES`).
- **State and logs**: `~/.agy-bridge/` (`AGY_BRIDGE_HOME`): `broker.log`, `agy-acp.stderr.log`, `sessions.json`, `live.json` (see below), the lean profile's agy data in `agy-lean/`, and per job `jobs/<id>.ndjson` (raw ACP events) plus `jobs/<id>.json` (final summary).
- **agy binary**: `agy` from PATH (`AGY_BIN`). Extra official `agy acp` flags for every profile: `AGY_BRIDGE_AGY_ARGS`.

## Watching agy live

The broker keeps `~/.agy-bridge/live.json`: a small snapshot of the active jobs and the jobs that finished in the last 30 minutes (at most 8). For each job it holds the status, the brief, the tail of agy's reply and thoughts, the last tool calls, files touched, pending requests, questions, context and token usage. It also records `origin`, the Claude Code session that sent the brief (`CLAUDE_CODE_SESSION_ID`, which subagents share with their main session).

- The broker rewrites the snapshot at most 4 times a second while something changes. While a job runs, it also rewrites it every 5 s as a heartbeat.
- On exit, the broker writes a final snapshot with `broker.running: false`.
- Readers need no token or socket: they check the file's mtime and read it when it changes.

The **agy-live** plugin ([`../agy-live`](../agy-live/README.md)) reads that file and shows a pane beside the Claude chat:

- **Opening.** The pane opens when this session starts an agy job, or on `/agy-live`.
- **Contents.** For each job: the status and elapsed time; what agy is doing now (thinking, running a tool, writing); its recent thoughts, tool calls, and changed files; the streamed reply; and token use.
- **Controls.** A Cancel button runs `agy-bridge cancel`. Jobs from other sessions or a plain terminal are folded under one line.
- **Status line.** It shows the number of running jobs and of open questions.
- **Toasts.** A toast appears when a job finishes, fails, or asks something.
- **Broker health.** A snapshot that stops moving for 3 heartbeats while a job runs is called out as a broker that may have exited.

The pane polls with `$.fs.stat` every 0.5 s while a job runs and every 2 s otherwise, so it costs no model calls. Its tests: `claude plugin test plugins/agy-live`.

## Staying inside the Antigravity terms

Section 6 of the Antigravity Additional Terms was rewritten around 2026-12-01.

It now allows running the unmodified harness through its supported interfaces, including:
- a third-party UI over ACP;
- calling it as a tool or subagent from another harness;
- configuring it through supported mechanisms.

It still forbids:
- using Antigravity credentials such as OAuth tokens outside the official runtime;
- modifying or bypassing the runtime, or turning it into a raw model proxy for another agent loop;
- sharing entitlements.

Accordingly, this plugin:
- launches only the official `agy acp` with documented flags (`--gemini-dir` for the lean profile), never `--dangerously-skip-permissions`, and never reads agy's credentials or calls Google APIs itself;
- answers agy's permission requests through ACP itself;
- offers agy no client file-system or terminal capabilities, so agy works with its own tools;
- sends the brief verbatim, with no injected system prompt, tool schemas, or Claude transcript;
- identifies itself honestly (`clientInfo.name = "agy-bridge"`) and uses one account with a small concurrency cap.

Before the rewrite, a maintainer's public answer said consumer sign-ins could not let another agent drive agy. See [Terms of use](../../README.md#terms-of-use) in the repository README.

## Verification status

Tested on 2026-12-01 with Windows 11, agy 1.5.20, and Claude Code 2.1.327 and 2.1.331.

Verified end to end:
- broker lifecycle and restart;
- new sessions, model switching, and follow-ups;
- parked approvals answered after 75 s, and cancellation;
- 3 parallel jobs with the 4th refused, and no cross-talk between sessions;
- questions as `needs_input`;
- lean and full profiles side by side;
- edits isolated in a `.claude/worktrees/...` worktree;
- a background relay with approve-then-continue and an in-session follow-up;
- policy unit tests and guard-hook unit tests.

Also verified: the `turbo` policy (default) and agy's `auto` mode (default) live. The command deny list applied in agy's `default` mode, and writes outside the directory were refused in both modes.

Verified with 0.1.0 installed from this marketplace, in a fresh session:
- `agy:worker` and `/agy:delegate` are available, and `agy-bridge` is on the Bash PATH;
- a background `agy:worker` task ran end to end, and its job appeared in `live.json` with the session's `origin`;
- the guard hook fires live: the worker's `echo` was refused, and the main session's commands were not affected;
- the agy-live pane opened by itself when the job started, and refreshed while the job ran.

Fixed in 0.1.1: the frontmatter of `agents/worker.md` was not valid YAML (an unquoted `": "` in the description), so Claude Code ignored all of it. The worker ran on the main session's model with every tool instead of on Haiku with Bash only, and `omitClaudeMd` and `maxTurns` did not apply. `test/frontmatter.test.mjs` now checks the frontmatter.

Verified with 0.1.1 installed, in a fresh session whose main model was Sonnet:
- `agy:worker` is listed with its own description and `Tools: Bash`;
- every request in the worker's transcript went to Haiku (14 of 14);
- the worker has no tool besides Bash, and the global CLAUDE.md no longer reaches it;
- the worker's context per relay turn fell from about 90k tokens in 0.1.0 to 11k–13k;
- with the allow rules from [Claude Code's auto mode](#claude-codes-auto-mode), the first `agy-bridge run` passed without a retry.

Not yet verified:
- whether `maxTurns` and `color` apply (the transcript does not show them);
- macOS and Linux.

## Install

At the prompt of a terminal session:

```
/plugin install agy --marketplace rabiarabbit/agy-bridge
```

The repository README's [Install](../../README.md#install) section covers the shell and the desktop app. To try the plugin from a checkout without installing it, start a CLI session with `claude --plugin-dir plugins/agy`.
