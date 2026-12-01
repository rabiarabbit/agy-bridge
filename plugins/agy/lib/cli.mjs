// agy-bridge CLI: a thin client for the broker. Starts the broker on demand,
// prints one JSON object, and exits with a code that encodes the job status.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { EXIT, VERSION, getPaths, httpJson, pidAlive, readJson, sleep, toNativePath } from './common.mjs';

const P = getPaths();
const BROKER = path.join(path.dirname(fileURLToPath(import.meta.url)), 'broker.mjs');
const DEFAULT_TIMEOUT_SEC = 110; // stays under the Bash tool's default 2-minute limit
const POLL_CHUNK_MS = 240_000;

const HELP = `agy-bridge ${VERSION} - drive Antigravity (agy) over ACP through a local broker

Usage
  agy-bridge run [--new | --session <id>] [--profile lean|full] [--cwd <dir>] [--model <id>]
                 [--mode <id>] [--timeout <sec>] [--no-wait] [--prompt <text> | --prompt-file <file>]
                 (without --prompt/--prompt-file the prompt is read from stdin)

Profiles (new sessions; a continued session keeps its own)
  lean  default. agy with a clean config dir: no MCP servers, GEMINI.md or user plugins.
        Roughly 60% fewer input tokens per call, and cache hits across turns.
  full  agy exactly as you configured it, for tasks that need its MCP tools.
  agy-bridge wait <job> [--timeout <sec>]
  agy-bridge respond <job> [--request <pN>] (--allow | --deny | --option <optionId>)
                 [--timeout <sec>] [--no-wait]
  agy-bridge cancel <job> [--timeout <sec>]
  agy-bridge status [<job>] [--full]
  agy-bridge sessions | health | stop

Waiting commands block until the job stops (done, failed, cancelled, needs_approval,
needs_input) or --timeout passes (default ${DEFAULT_TIMEOUT_SEC}s).

Exit codes: 0 done | 10 needs_approval | 11 still running | 12 cancelled | 1 failed | 2 bridge error
            13 needs_input (agy asked a question: answer it with run --session <id>)
`;

class CliError extends Error {}
const fail = (message) => {
  throw new CliError(message);
};

const BOOLEAN_FLAGS = new Set(['new', 'no-wait', 'allow', 'deny', 'full', 'help']);

function parseArgs(argv) {
  const flags = {};
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith('--')) {
      positional.push(arg);
      continue;
    }
    const eq = arg.indexOf('=');
    const key = eq > 0 ? arg.slice(2, eq) : arg.slice(2);
    if (eq > 0) flags[key] = arg.slice(eq + 1);
    else if (BOOLEAN_FLAGS.has(key)) flags[key] = true;
    else {
      if (argv[i + 1] === undefined) fail(`--${key} needs a value`);
      flags[key] = argv[++i];
    }
  }
  return { flags, positional };
}

async function healthy(info) {
  try {
    await httpJson({ port: info.port, token: info.token, method: 'GET', pathname: '/health', timeoutMs: 3000 });
    return true;
  } catch {
    return false;
  }
}

/** Find the running broker, or start one and wait for it to listen. */
async function broker({ start = true } = {}) {
  let info = readJson(P.brokerFile);
  if (info && (await healthy(info))) return info;
  if (!start) return null;
  // Re-spawn every 2s until one comes up: a broker that loses the lock race
  // (e.g. to one that is still shutting down) simply exits.
  const deadline = Date.now() + 20_000;
  let nextSpawn = 0;
  while (Date.now() < deadline) {
    if (Date.now() >= nextSpawn) {
      spawn(process.execPath, [BROKER], { detached: true, stdio: 'ignore', windowsHide: true, cwd: P.home }).unref();
      nextSpawn = Date.now() + 2000;
    }
    await sleep(200);
    info = readJson(P.brokerFile);
    if (info && (await healthy(info))) return info;
  }
  fail(`the broker did not start within 20s; see ${P.brokerLog}`);
}

/** Ask the broker to stop and wait until its process is gone. */
async function stopBroker() {
  const info = await broker({ start: false });
  if (!info) return { ok: true, running: false };
  await call(info, 'POST', '/shutdown');
  const deadline = Date.now() + 10_000;
  while (pidAlive(info.pid) && Date.now() < deadline) await sleep(100);
  return { ok: true, stopped: info.pid, exited: !pidAlive(info.pid) };
}

const call = (info, method, pathname, body) => httpJson({ port: info.port, token: info.token, method, pathname, body });

/** Keep long-polling while the job is still running and time remains. */
async function settle(info, result, deadline) {
  let r = result;
  while (r.status === 'running' && Date.now() < deadline - 500) {
    const ms = Math.min(deadline - Date.now(), POLL_CHUNK_MS);
    r = await call(info, 'GET', `/wait?job=${encodeURIComponent(r.job)}&waitMs=${ms}`);
  }
  return r;
}

async function readPrompt(flags) {
  if (flags.prompt !== undefined) return String(flags.prompt);
  if (flags['prompt-file']) return fs.readFileSync(toNativePath(flags['prompt-file']), 'utf8');
  if (process.stdin.isTTY) fail('no prompt: pass --prompt, --prompt-file, or pipe it on stdin');
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}

const need = (value, what) => value || fail(`missing ${what}`);

function emit(result) {
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  return EXIT[result.status] ?? EXIT.done;
}

async function main() {
  const [command, ...rest] = process.argv.slice(2);
  const { flags, positional } = parseArgs(rest);
  if (!command || command === 'help' || flags.help) {
    process.stdout.write(HELP);
    return EXIT.done;
  }
  const timeoutSec = Number(flags.timeout ?? DEFAULT_TIMEOUT_SEC);
  if (!Number.isFinite(timeoutSec) || timeoutSec < 0) fail('--timeout must be a number of seconds');
  const deadline = Date.now() + timeoutSec * 1000;
  const firstWaitMs = flags['no-wait'] ? 0 : Math.min(timeoutSec * 1000, POLL_CHUNK_MS);

  switch (command) {
    case 'health':
      return emit(await call(await broker(), 'GET', '/health'));

    case 'run': {
      if (flags.new && flags.session) fail('use --new or --session, not both');
      const prompt = await readPrompt(flags);
      if (!prompt.trim()) fail('empty prompt');
      const info = await broker();
      const r = await call(info, 'POST', '/run', {
        prompt,
        sessionId: flags.session || null,
        cwd: toNativePath(flags.cwd || process.cwd()),
        profile: flags.profile || null,
        model: flags.model || null,
        mode: flags.mode || null,
        // Which Claude Code session sent this, for live viewers (the agy-live mod).
        origin: process.env.CLAUDE_CODE_SESSION_ID || null,
        waitMs: firstWaitMs,
      });
      return emit(flags['no-wait'] ? r : await settle(info, r, deadline));
    }

    case 'wait': {
      const job = need(positional[0], 'job id');
      const info = await broker();
      const r = await call(info, 'GET', `/wait?job=${encodeURIComponent(job)}&waitMs=${firstWaitMs}`);
      return emit(await settle(info, r, deadline));
    }

    case 'respond': {
      const job = need(positional[0], 'job id');
      if (!flags.allow && !flags.deny && !flags.option) fail('choose --allow, --deny, or --option <optionId>');
      const info = await broker();
      const r = await call(info, 'POST', '/respond', {
        job,
        request: flags.request || null,
        optionId: flags.option || null,
        decision: flags.deny ? 'deny' : 'allow',
        waitMs: firstWaitMs,
      });
      return emit(flags['no-wait'] ? r : await settle(info, r, deadline));
    }

    case 'cancel': {
      const job = need(positional[0], 'job id');
      const info = await broker();
      return emit(await call(info, 'POST', '/cancel', { job, waitMs: Math.min(timeoutSec * 1000, 60_000) }));
    }

    case 'status': {
      const job = positional[0];
      const info = await broker();
      const pathname = job ? `/status?job=${encodeURIComponent(job)}${flags.full ? '&full=1' : ''}` : '/status';
      return emit(await call(info, 'GET', pathname));
    }

    case 'sessions':
      return emit(await call(await broker(), 'GET', '/sessions'));

    case 'stop':
      return emit(await stopBroker());

    default:
      fail(`unknown command "${command}"\n\n${HELP}`);
  }
  return EXIT.done;
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (err) => {
    const detail = { status: 'bridge_error', error: err.message };
    if (err.httpStatus) detail.httpStatus = err.httpStatus;
    process.stdout.write(`${JSON.stringify(detail, null, 2)}\n`);
    process.exitCode = EXIT.bridge_error;
  },
);
