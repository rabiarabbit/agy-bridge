// PreToolUse guard for the agy:worker relay subagent. The worker may only
// forward work to agy through `agy-bridge` (plus `git status` / `git diff`);
// it must not do the task itself. Every other agent and the main session pass
// straight through (exit 0 = no opinion).
//
// Plugin agents ignore `hooks` in their own frontmatter, so this lives in the
// plugin's hooks.json and matches on the agent_type field of the hook input.
const WORKER = /(^|:)agy:worker$/;
const ALLOWED_FIRST_LINE = /^(agy-bridge(\s|$)|git\s+(status|diff)(\s|$))/;

let raw = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  raw += chunk;
});
process.stdin.on('end', () => {
  let event;
  try {
    event = JSON.parse(raw);
  } catch {
    process.exit(0);
  }
  if (!WORKER.test(event?.agent_type ?? '') || event?.tool_name !== 'Bash') process.exit(0);
  const problem = check(String(event.tool_input?.command ?? ''));
  if (!problem) process.exit(0);
  process.stderr.write(`agy:worker relay: ${problem} Forward the task to agy with agy-bridge instead of doing it yourself.`);
  process.exit(2);
});

function check(command) {
  const lines = command.replace(/\r/g, '').split('\n');
  const first = lines[0].trim();
  if (!ALLOWED_FIRST_LINE.test(first)) return `"${first.slice(0, 60)}" is not an agy-bridge or git status/diff command.`;
  const heredoc = /<<-?\s*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\1\s*$/.exec(first);
  const commandPart = heredoc ? first.slice(0, heredoc.index) : first;
  if (/[;&|`<>]|\$\(/.test(commandPart)) return 'command chaining, substitution, or redirection is not allowed.';
  if (!heredoc) return lines.slice(1).some((l) => l.trim()) ? 'only a single command is allowed.' : null;
  if (!heredoc[1]) return "use a quoted heredoc delimiter (<<'AGY_BRIEF') so the brief is passed literally.";
  const end = lines.findIndex((l, i) => i > 0 && l.trim() === heredoc[2]);
  if (end < 0) return 'the heredoc is not terminated.';
  return lines.slice(end + 1).some((l) => l.trim()) ? 'nothing may follow the heredoc.' : null;
}
