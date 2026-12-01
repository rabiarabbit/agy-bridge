// Approval policy for agy's permission requests. Pure rules, no model involved.
//
// agy asks before a tool call its current mode doesn't pre-approve (in agy's
// default mode: every shell command, plus file access outside its directory).
// The broker calls decide() once per request:
//   'allow' → agy's "allow once" option; the turn continues
//   'deny'  → "reject once"; agy sees the refusal and adapts
//   'ask'   → park the request; the worker returns STATUS: needs_approval
// The broker never chooses "always" options itself (they persist in agy's settings).
//
// AGY_BRIDGE_POLICY selects the rule set:
//   turbo (default)  allow everything except a short deny list; never asks
//   auto             like Claude Code's auto mode: routine work passes, risky work asks Claude
//   ask              every request goes back to Claude
import os from 'node:os';
import path from 'node:path';
import { nativeSpelling } from './common.mjs';

const POLICIES = new Set(['turbo', 'auto', 'ask']);
export function policyName() {
  const name = (process.env.AGY_BRIDGE_POLICY || 'turbo').toLowerCase();
  return POLICIES.has(name) ? name : 'turbo';
}

/** Tool and VCS configuration plus secrets: never written automatically. */
const SENSITIVE = [
  /(^|[\\/])\.(git|ssh|gnupg|aws|azure|kube|docker|claude|gemini|agy-bridge|vscode)([\\/]|$)/i,
  /(^|[\\/])\.env(\.[^\\/]*)?$/i,
  /(^|[\\/])(id_(rsa|dsa|ecdsa|ed25519)(\.pub)?|known_hosts|authorized_keys|\.npmrc|\.pypirc|\.netrc|\.git-credentials)$/i,
  /\.(pem|key|p12|pfx|kdbx|keystore|jks)$/i,
  /(^|[\\/])(credentials|secrets?)([\\/.]|$)/i,
];

/** Secrets: never read automatically, wherever they are (.env.example and friends are fine). */
const SECRETS = [
  /(^|[\\/])\.(ssh|gnupg|aws|azure|kube|docker)([\\/]|$)/i,
  /(^|[\\/])\.env(\.(?!example$|sample$|template$|dist$)[^\\/]*)?$/i,
  /(^|[\\/])(id_(rsa|dsa|ecdsa|ed25519)|\.npmrc|\.pypirc|\.netrc|\.git-credentials|credentials(\.json)?)$/i,
  /\.(pem|key|p12|pfx|kdbx|keystore|jks)$/i,
];

/** Never needed by a delegated task; refused outright, even inside a chained command. */
const CATASTROPHIC = [
  /\brm\s+(?:-\w+\s+)*-\w*r\w*\s+(?:-\w+\s+)*(?:\/|~|\$HOME|[a-z]:[\\/]?)(?:\s|$)/i, // rm -r on / ~ or a drive root
  /\bgit\s+push\b[^\n]*\s(?:--force(?:-with-lease)?|-f)\b/i,
  /\b(?:curl|wget|iwr|irm|invoke-webrequest|invoke-restmethod)\b[^\n|]*\|\s*(?:sh|bash|zsh|iex|invoke-expression|powershell|pwsh)\b/i,
  /\bremove-item\b[^\n]*-recurse[^\n]*\s(?:[a-z]:[\\/]?|~|\$home|\$env:userprofile)(?:\s|$)/i,
  /\b(?:rd|rmdir)\s+\/s\b[^\n]*\s[a-z]:\\?(?:\s|$)/i,
];
const DENY_PROGRAMS = new Set(['format', 'diskpart', 'shutdown', 'reboot', 'halt', 'poweroff', 'bcdedit', 'vssadmin']);

/** Publishing to the outside world stays with you, even in turbo. */
const OUTWARD = [
  /\bgit\s+push\b/i,
  /\b(?:npm|pnpm|yarn|bun)\s+publish\b/i,
  /\b(?:cargo|poetry)\s+publish\b|\btwine\s+upload\b/i,
  /\bdocker\s+push\b/i,
  /\bgh\s+(?:pr\s+(?:create|merge|close|edit|comment|review)|release\s+(?:create|upload|delete|edit)|repo\s+(?:create|delete|edit|rename)|issue\s+(?:create|close|comment|edit)|api)\b/i,
];

/**
 * Throws away uncommitted work. agy may run in your real checkout (the main
 * session's directory), so these would erase your and Claude's unsaved changes.
 */
const LOSSY_GIT = [
  /\bgit\s+reset\b[^\n]*--hard\b/i,
  /\bgit\s+clean\b[^\n]*\s-\w*f/i,
  /\bgit\s+checkout\s+(?:--\s|\.(?:\s|$))/i,
  /\bgit\s+restore\b(?![^\n]*--staged)/i,
  /\bgit\s+stash\s+(?:drop|clear)\b/i,
  /\bgit\s+branch\s+-D\b/,
];

/** Programs whose path arguments are written to (deleted, moved, copied into, overwritten). */
const WRITE_PROGRAMS = new Set([
  'rm', 'del', 'erase', 'rmdir', 'rd', 'remove-item', 'ri', 'mv', 'move', 'move-item', 'mi', 'cp', 'copy', 'copy-item',
  'cpi', 'xcopy', 'robocopy', 'set-content', 'sc', 'add-content', 'ac', 'out-file', 'new-item', 'ni', 'tee', 'touch',
  'mkdir', 'md', 'ln', 'chmod', 'chown', 'icacls', 'attrib', 'truncate', 'dd',
]);

/** Programs that only read. Path arguments must still stay inside the directory. */
const READ_ONLY = new Set([
  'ls', 'dir', 'pwd', 'cat', 'type', 'head', 'tail', 'wc', 'grep', 'rg', 'findstr', 'tree', 'stat', 'file',
  'which', 'where', 'echo', 'diff', 'get-childitem', 'gci', 'get-content', 'gc', 'select-string', 'sls',
  'test-path', 'get-location', 'resolve-path', 'get-item', 'measure-object',
]);
const GIT_READ = new Set(['status', 'diff', 'log', 'show', 'rev-parse', 'ls-files', 'blame', 'describe', 'grep', 'shortlog', 'reflog']);
const SCRIPT = /^(test|tests|lint|build|check|typecheck|type-check|format:check|verify)(:[\w:.-]+)?$/i;
const CHECK_TOOLS = new Set(['tsc', 'eslint', 'vitest', 'jest', 'prettier', 'biome', 'pytest', 'ruff', 'mypy', 'flake8', 'black', 'pylint']);

export function decide(req, ctx) {
  const policy = policyName();
  if (policy === 'ask') return 'ask';
  return policy === 'turbo' ? decideTurbo(req, ctx) : decideAuto(req, ctx);
}

// ------------------------------------------------------------------ turbo
function decideTurbo(req, ctx) {
  const paths = req.paths ?? [];
  switch (req.kind) {
    case 'read':
    case 'search':
      return paths.some((p) => isSecret(p, ctx)) ? 'deny' : 'allow'; // outside the directory is fine, secrets are not
    case 'edit':
    case 'move':
    case 'delete':
      return paths.every((p) => isInScope(p, ctx)) ? 'allow' : 'deny'; // writes stay inside, away from config and secrets
    case 'execute':
      return turboCommand(String(req.command ?? req.title ?? '').trim(), ctx);
    default: // think, fetch, switch_mode, other
      return 'allow';
  }
}

function turboCommand(cmd, ctx) {
  if (!cmd) return 'allow';
  if ([...CATASTROPHIC, ...OUTWARD, ...LOSSY_GIT].some((re) => re.test(cmd))) return 'deny';
  for (const segment of splitSegments(cmd)) {
    const tokens = tokenize(segment);
    if (!tokens.length) continue;
    const prog = programName(tokens[0]);
    if (DENY_PROGRAMS.has(prog) || prog.startsWith('mkfs')) return 'deny';
    const writes = WRITE_PROGRAMS.has(prog);
    for (let i = 1; i < tokens.length; i++) {
      let arg = tokens[i];
      const redirect = /^(\d?>>?|&>)(.*)$/.exec(arg);
      if (redirect) arg = redirect[2] || tokens[++i] || '';
      if (!arg || (!redirect && !looksLikePath(arg))) continue;
      if (isSecret(arg, ctx)) return 'deny';
      if ((writes || redirect) && !isInScope(arg, ctx)) return 'deny';
    }
  }
  return 'allow';
}

// ------------------------------------------------------------------- auto
function decideAuto(req, ctx) {
  const paths = req.paths ?? [];
  const inScope = (p) => isInScope(p, ctx);
  switch (req.kind) {
    case 'think':
    case 'fetch': // agy's own web reads, as Claude Code's auto mode allows WebFetch
      return 'allow';
    case 'read':
    case 'search':
      return paths.every(inScope) ? 'allow' : 'ask';
    case 'edit':
    case 'move':
      return paths.length > 0 && paths.every(inScope) ? 'allow' : 'ask';
    case 'execute':
      return autoCommand(String(req.command ?? req.title ?? '').trim(), ctx);
    default: // delete, switch_mode (e.g. leaving plan mode), other
      return 'ask';
  }
}

function autoCommand(cmd, ctx) {
  if (!cmd) return 'ask';
  if (CATASTROPHIC.some((re) => re.test(cmd))) return 'deny';
  if (hasShellOperators(cmd)) return 'ask'; // chaining could smuggle anything past the checks below
  const args = tokenize(cmd);
  if (!args.length) return 'ask';
  const prog = programName(args[0]);
  const rest = args.slice(1);
  if (DENY_PROGRAMS.has(prog) || prog.startsWith('mkfs')) return 'deny';
  if (!rest.filter(looksLikePath).every((a) => isInScope(a, ctx))) return 'ask';
  if (rest.length === 1 && ['--version', '-v', '-V', 'version', '--help', '-h'].includes(rest[0])) return 'allow';
  if (READ_ONLY.has(prog)) return 'allow';
  if (prog === 'find') return rest.some((a) => /^-(exec|execdir|ok|okdir|delete|fprint)/.test(a)) ? 'ask' : 'allow';
  if (prog === 'git') return isGitRead(rest) ? 'allow' : 'ask';
  return isProjectCheck(prog, rest) ? 'allow' : 'ask';
}

/** Tests, builds, linters and type checks: they run the project's own code inside its directory. */
function isProjectCheck(prog, [a, b]) {
  switch (prog) {
    case 'npm':
      return a === 'test' || a === 't' || ((a === 'run' || a === 'run-script') && SCRIPT.test(b ?? ''));
    case 'pnpm':
    case 'yarn':
    case 'bun':
      return a === 'run' ? SCRIPT.test(b ?? '') : SCRIPT.test(a ?? '');
    case 'npx':
    case 'pnpx':
      return CHECK_TOOLS.has(a);
    case 'node':
      return a === '--test';
    case 'python':
    case 'python3':
    case 'py':
      return a === '-m' && ['pytest', 'unittest', 'mypy', 'ruff', 'black', 'flake8', 'pylint', 'compileall'].includes(b);
    case 'go':
      return ['test', 'vet', 'build'].includes(a);
    case 'cargo':
      return ['test', 'check', 'build', 'clippy'].includes(a);
    case 'dotnet':
      return ['test', 'build'].includes(a);
    case 'mvn':
    case 'mvnw':
    case 'gradle':
    case 'gradlew':
    case 'make':
      return ['test', 'check', 'build', 'verify', 'lint'].includes(a);
    default:
      return CHECK_TOOLS.has(prog);
  }
}

function isGitRead(rest) {
  const [sub, ...more] = rest;
  if (GIT_READ.has(sub)) return true;
  if (sub === 'branch') return more.every((a) => ['-a', '-r', '-v', '-vv', '--list', '--show-current', '--all'].includes(a));
  if (sub === 'remote') return more.length === 0 || (more.length === 1 && more[0] === '-v');
  return false;
}

// ---------------------------------------------------------------- helpers
function resolveArg(p, ctx) {
  return path.resolve(ctx.cwd, nativeSpelling(expandHome(p)));
}

function isInScope(p, ctx) {
  const abs = resolveArg(p, ctx);
  if (!ctx.insideCwd(abs)) return false;
  // Judge only the part inside the directory: a Claude Code worktree itself lives
  // under <repo>/.claude/worktrees/, which must not make every file in it "sensitive".
  const rel = path.relative(ctx.cwd, abs);
  return !SENSITIVE.some((re) => re.test(rel));
}

function isSecret(p, ctx) {
  const abs = resolveArg(p, ctx);
  return SECRETS.some((re) => re.test(abs));
}

function programName(token) {
  return path.basename(token).toLowerCase().replace(/\.(exe|cmd|bat|ps1)$/, '');
}

function expandHome(p) {
  return String(p).replace(/^(~|\$HOME|\$env:USERPROFILE)(?=$|[\\/])/i, os.homedir());
}

function looksLikePath(arg) {
  if (/^[a-z][\w+.-]*:\/\//i.test(arg)) return false; // URLs
  return /[\\/]/.test(arg) || /^(~|\.|\$HOME|\$env:)/i.test(arg) || /^[a-z]:/i.test(arg);
}

/** Shell operators outside single quotes ($( and backticks expand inside double quotes too). */
function hasShellOperators(cmd) {
  let quote = null;
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i];
    if (quote === "'") {
      if (ch === "'") quote = null;
      continue;
    }
    if (ch === '`' || (ch === '$' && cmd[i + 1] === '(')) return true;
    if (quote === '"') {
      if (ch === '"') quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    else if (';&|<>\n\r'.includes(ch)) return true;
  }
  return false;
}

/** Split on ; && || | & and newlines outside quotes; keeps 2>&1-style redirections intact. */
function splitSegments(cmd) {
  const segments = [];
  let cur = '';
  let quote = null;
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i];
    if (quote) {
      cur += ch;
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
    } else if (';|&\n\r'.includes(ch) && !(ch === '&' && (cmd[i - 1] === '>' || cmd[i + 1] === '>'))) {
      if (cur.trim()) segments.push(cur.trim());
      cur = '';
    } else cur += ch;
  }
  if (cur.trim()) segments.push(cur.trim());
  return segments;
}

function tokenize(cmd) {
  const out = [];
  let cur = '';
  let quote = null;
  let started = false;
  for (const ch of cmd) {
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      started = true;
    } else if (/\s/.test(ch)) {
      if (started || cur) out.push(cur);
      cur = '';
      started = false;
    } else cur += ch;
  }
  if (started || cur) out.push(cur);
  return out;
}
