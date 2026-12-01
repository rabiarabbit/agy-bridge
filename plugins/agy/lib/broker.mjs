// agy-bridge broker: a long-lived local process that owns one `agy acp`
// connection, keeps ACP sessions alive between CLI calls, and parks agy's
// permission requests until the caller (Claude) answers them.
//
// Listens on 127.0.0.1 with a random bearer token published in broker.json.
// One broker per user (lock file); it exits after a stretch of idleness.
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AcpConnection } from './acp.mjs';
import { VERSION, getPaths, isInside, nativeSpelling, pidAlive, readJson, writeJson } from './common.mjs';
import { decide, policyName } from './policy.mjs';

const P = getPaths();
const IDLE_MS = Number(process.env.AGY_BRIDGE_IDLE_MINUTES || 30) * 60_000;
const MAX_ACTIVE = Number(process.env.AGY_BRIDGE_MAX_ACTIVE || 3);
const AGY_BIN = process.env.AGY_BIN || 'agy';
// Extra official `agy acp` flags for every profile, e.g. "--include-default-customizations=false".
const EXTRA_ARGS = (process.env.AGY_BRIDGE_AGY_ARGS ?? '').match(/"[^"]*"|\S+/g)?.map((a) => a.replace(/^"|"$/g, '')) ?? [];
// lean: agy with its own clean config dir (no global MCP servers, GEMINI.md, or user plugins).
//       Measured ~10.7k instead of ~25k input tokens per model call, and a stable prompt
//       prefix that Gemini's cache reuses across turns. Same Google sign-in.
// full: agy exactly as the user configured it, for tasks that need its MCP tools.
const LEAN_DIR = path.join(P.home, 'agy-lean');
fs.mkdirSync(LEAN_DIR, { recursive: true });
const PROFILES = {
  lean: ['acp', '--gemini-dir', LEAN_DIR, ...EXTRA_ARGS],
  full: ['acp', ...EXTRA_ARGS],
};
const DEFAULT_PROFILE = PROFILES[process.env.AGY_BRIDGE_PROFILE] ? process.env.AGY_BRIDGE_PROFILE : 'lean';
// agy mode for new sessions when the caller passes no --mode. "auto": agy handles routine
// actions itself and only asks about the rest, which lib/policy.mjs then decides by rule.
// AGY_BRIDGE_DEFAULT_MODE=default routes every shell command through the policy instead.
const DEFAULT_MODE = process.env.AGY_BRIDGE_DEFAULT_MODE || 'auto';
const ACTIVE = new Set(['running', 'needs_approval']);
const STOPPED = new Set(['done', 'failed', 'cancelled', 'needs_approval', 'needs_input']);

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function log(...parts) {
  const line = parts.map((p) => (typeof p === 'string' ? p : JSON.stringify(p))).join(' ');
  try {
    fs.appendFileSync(P.brokerLog, `[${new Date().toISOString()}] ${line}\n`);
  } catch {
    /* logging must never take the broker down */
  }
}

// ------------------------------------------------------------------ state
let server = null;
const conns = new Map(); // profile -> live AcpConnection to `agy acp`
const connecting = new Map(); // profile -> startup in flight, shared by concurrent callers
const agentInfo = {}; // profile -> what agy reported at initialize
const sessions = new Map(); // sessionId -> { sessionId, cwd, model, mode, conn, attached, busyJobId, ... }
const jobs = new Map(); // jobId -> one prompt turn
let lastActivity = Date.now();
let jobSeq = 0;
const touch = () => {
  lastActivity = Date.now();
};

// ------------------------------------------------------------ agy acp link
async function ensureConn(profile) {
  const live = conns.get(profile);
  if (live?.alive) return live;
  if (!connecting.has(profile)) {
    const args = PROFILES[profile];
    const startup = (async () => {
      const c = new AcpConnection({ command: AGY_BIN, args, cwd: P.home, stderrFile: P.agyStderr });
      c.on('notification', (method, params) => onNotification(method, params));
      c.on('request', (id, method, params) => onAgentRequest(c, id, method, params));
      c.on('close', (err) => onConnClosed(c, profile, err));
      c.start();
      try {
        const init = await c.request('initialize', {
          protocolVersion: 1,
          clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
          clientInfo: { name: 'agy-bridge', title: 'agy-bridge (Claude Code plugin)', version: VERSION },
        });
        agentInfo[profile] = init?.agentInfo ?? null;
        log(`agy acp ready (${profile}):`, agentInfo[profile], 'args:', args);
        conns.set(profile, c);
        return c;
      } catch (err) {
        await c.stop();
        throw new HttpError(502, `could not start agy acp (${profile}): ${err.message}`);
      }
    })().finally(() => connecting.delete(profile));
    connecting.set(profile, startup);
  }
  return connecting.get(profile);
}

function onConnClosed(c, profile, err) {
  log(`agy acp closed (${profile}):`, err?.message ?? 'unknown');
  if (conns.get(profile) === c) conns.delete(profile);
  for (const s of sessions.values()) {
    if (s.conn === c) Object.assign(s, { conn: null, attached: false, busyJobId: null });
  }
  for (const job of jobs.values()) {
    if (job.conn === c && ACTIVE.has(job.status)) {
      job.error = `agy acp exited: ${err?.message ?? 'unknown'}`;
      finishJob(job, 'failed');
    }
  }
}

// ---------------------------------------------------------------- sessions
function applySessionState(s, res) {
  if (res?.models) {
    s.model = res.models.currentModelId ?? s.model ?? null;
    s.models = (res.models.availableModels ?? []).map((m) => m.modelId);
  }
  if (res?.modes) {
    s.mode = res.modes.currentModeId ?? s.mode ?? null;
    s.modes = (res.modes.availableModes ?? []).map((m) => m.id);
  }
}

function publicSession(s) {
  const { conn: _c, ...rest } = s;
  return rest;
}

function persistSessions() {
  const known = readJson(P.sessionsFile, {});
  for (const s of sessions.values()) {
    known[s.sessionId] = {
      sessionId: s.sessionId,
      profile: s.profile ?? 'full',
      cwd: s.cwd,
      model: s.model ?? null,
      mode: s.mode ?? null,
      createdAt: s.createdAt,
      lastUsedAt: s.lastUsedAt ?? s.createdAt,
      turns: s.turns ?? 0,
    };
  }
  writeJson(P.sessionsFile, known);
}

/** Create a session, or re-attach one this broker (or an earlier broker) opened. */
async function openSession({ sessionId, cwd, model, mode, profile }) {
  let s = sessionId ? sessions.get(sessionId) : null;
  const saved = sessionId ? (s ?? readJson(P.sessionsFile, {})[sessionId]) : null;
  // A session lives in its profile's conversation store. Sessions recorded before
  // profiles existed ran on the user's full agy config.
  const prof = sessionId ? (saved?.profile ?? 'full') : profile || DEFAULT_PROFILE;
  if (!PROFILES[prof]) throw new HttpError(400, `unknown profile "${prof}"; use ${Object.keys(PROFILES).join(' or ')}`);
  if (sessionId && profile && profile !== prof) throw new HttpError(400, `session ${sessionId} runs on profile "${prof}"`);
  const c = await ensureConn(prof);
  if (!sessionId) {
    const res = await c.request('session/new', { cwd, mcpServers: [] });
    s = { sessionId: res.sessionId, cwd, profile: prof, createdAt: Date.now(), turns: 0 };
    applySessionState(s, res);
    log('session/new', s.sessionId, `(${prof}) in`, cwd);
  } else if (!s?.attached || s.conn !== c) {
    s = { createdAt: Date.now(), turns: 0, ...saved, sessionId, profile: prof, cwd: saved?.cwd ?? cwd, busyJobId: null };
    sessions.set(sessionId, s); // registered while idle, so any replayed history is ignored
    const params = { sessionId, cwd: s.cwd, mcpServers: [] };
    let res;
    try {
      res = await c.request('session/resume', params);
      log('session/resume', sessionId);
    } catch (err) {
      log(`session/resume failed (${err.message}); trying session/load`);
      try {
        res = await c.request('session/load', params);
        log('session/load', sessionId);
      } catch (err2) {
        sessions.delete(sessionId);
        throw new HttpError(404, `cannot reopen session ${sessionId}: ${err2.message}`);
      }
    }
    applySessionState(s, res);
  }
  s.conn = c;
  s.attached = true;
  s.busyJobId ??= null;
  sessions.set(s.sessionId, s);
  const wantMode = mode || (sessionId ? null : DEFAULT_MODE);
  if (wantMode && wantMode !== s.mode) {
    await c.request('session/set_mode', { sessionId: s.sessionId, modeId: wantMode });
    s.mode = wantMode;
  }
  if (model && model !== s.model) {
    await c.request('session/set_model', { sessionId: s.sessionId, modelId: model });
    s.model = model;
  }
  persistSessions();
  return s;
}

// -------------------------------------------------------------------- jobs
function record(job, entry) {
  try {
    fs.appendFileSync(job.logFile, `${JSON.stringify({ t: new Date().toISOString(), ...entry })}\n`);
  } catch {
    /* best effort */
  }
}

function wake(job) {
  for (const waiter of [...job.waiters]) waiter();
}

function waitStopped(job, ms) {
  if (!ms || job.saved || STOPPED.has(job.status)) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      job.waiters.delete(done);
      resolve();
    };
    const timer = setTimeout(done, Math.min(ms, 3_600_000));
    job.waiters.add(done);
  });
}

async function startJob({ sessionId, cwd, model, mode, profile, prompt, origin }) {
  const active = [...jobs.values()].filter((j) => ACTIVE.has(j.status)).length;
  if (active >= MAX_ACTIVE) {
    throw new HttpError(429, `too many active agy jobs (${active}/${MAX_ACTIVE}); wait for one to finish`);
  }
  const busy = (id) => sessions.get(id)?.busyJobId;
  if (sessionId && busy(sessionId)) {
    throw new HttpError(409, `session ${sessionId} is busy with job ${busy(sessionId)}; wait for it or cancel it`);
  }
  const s = await openSession({ sessionId, cwd, model, mode, profile });
  if (s.busyJobId) throw new HttpError(409, `session ${s.sessionId} is busy with job ${s.busyJobId}`);

  const id = `j${Date.now().toString(36)}${(++jobSeq).toString(36)}`;
  const job = {
    id,
    sessionId: s.sessionId,
    profile: s.profile,
    conn: s.conn,
    cwd: s.cwd,
    model: s.model,
    mode: s.mode,
    prompt,
    // The Claude Code session that sent the brief (CLAUDE_CODE_SESSION_ID), so a viewer
    // such as the agy-live mod can show each Claude session its own agy jobs.
    origin: typeof origin === 'string' && origin ? origin.slice(0, 100) : null,
    turn: (s.turns ?? 0) + 1,
    status: 'running',
    startedAt: Date.now(),
    endedAt: null,
    stopReason: null,
    reply: '',
    thought: '',
    lastUpdate: null,
    lastKind: null,
    toolCalls: new Map(),
    permissions: [],
    pending: [],
    permSeq: 0,
    usage: null,
    context: null,
    error: null,
    waiters: new Set(),
    logFile: path.join(P.jobsDir, `${id}.ndjson`),
  };
  jobs.set(id, job);
  s.busyJobId = id;
  s.turns = (s.turns ?? 0) + 1;
  s.lastUsedAt = Date.now();
  persistSessions();
  record(job, { type: 'prompt', text: prompt, model: s.model, mode: s.mode, origin: job.origin });
  liveChanged();

  // The brief goes to agy verbatim: no added system prompt, tools, or transcript.
  s.conn
    .request('session/prompt', { sessionId: s.sessionId, prompt: [{ type: 'text', text: prompt }] })
    .then((res) => {
      job.stopReason = res?.stopReason ?? null;
      if (res?.usage) job.usage = res.usage;
      finishJob(job, job.stopReason === 'cancelled' ? 'cancelled' : 'done');
    })
    .catch((err) => {
      job.error = err.message;
      finishJob(job, job.cancelRequested ? 'cancelled' : 'failed');
    });
  return job;
}

function finishJob(job, status) {
  if (!ACTIVE.has(job.status)) return;
  // agy's ask_question tool doesn't call the client: the question goes into the reply,
  // the tool call stays pending, and the turn ends. The next prompt is the answer.
  const asked = [...job.toolCalls.values()].filter((t) => t.questions && !['completed', 'failed'].includes(t.status));
  if (status === 'done' && asked.length) {
    status = 'needs_input';
    job.questions = asked.flatMap((t) =>
      t.questions.map((q) => ({ question: q.question, options: q.options ?? [], multiSelect: !!q.is_multi_select })),
    );
  }
  job.status = status;
  job.endedAt = Date.now();
  job.pending = [];
  const s = sessions.get(job.sessionId);
  if (s?.busyJobId === job.id) {
    s.busyJobId = null;
    s.lastUsedAt = Date.now();
  }
  record(job, { type: 'end', status, stopReason: job.stopReason, error: job.error, usage: job.usage });
  try {
    writeJson(path.join(P.jobsDir, `${job.id}.json`), summarize(job, { full: true }));
  } catch {
    /* best effort */
  }
  wake(job);
  touch();
  liveChanged();
}

function commandOf(raw) {
  if (!raw || typeof raw !== 'object') return undefined;
  for (const key of ['command', 'cmd', 'commandLine', 'CommandLine', 'command_line']) {
    const v = raw[key];
    if (typeof v === 'string') return v;
    if (Array.isArray(v)) return v.join(' ');
  }
  return undefined;
}

function onNotification(method, params) {
  if (method !== 'session/update') return;
  const s = sessions.get(params?.sessionId);
  const job = s?.busyJobId ? jobs.get(s.busyJobId) : null;
  if (!job) return; // e.g. history replayed by session/load
  const u = params.update ?? {};
  record(job, { type: 'update', update: u });
  touch();
  switch (u.sessionUpdate) {
    case 'agent_message_chunk':
      if (u.content?.type === 'text') {
        // Separate the messages agy writes before and after its tool calls.
        if (job.lastUpdate && job.lastUpdate !== 'agent_message_chunk' && job.reply && !job.reply.endsWith('\n\n')) {
          job.reply += '\n\n';
        }
        job.reply += u.content.text;
      }
      break;
    case 'agent_thought_chunk':
      // Kept only for live viewers (the worker's report leaves thoughts out), and bounded.
      if (u.content?.type === 'text') {
        if (job.lastKind !== 'agent_thought_chunk' && job.thought) job.thought += '\n\n';
        job.thought += u.content.text;
        if (job.thought.length > 8000) job.thought = job.thought.slice(-4000);
      }
      break;
    case 'tool_call':
    case 'tool_call_update': {
      const t = job.toolCalls.get(u.toolCallId) ?? { id: u.toolCallId };
      if (u.name) t.name = u.name;
      if (Array.isArray(u.rawInput?.questions)) t.questions = u.rawInput.questions;
      if (u.title) t.title = u.title;
      if (u.kind) t.kind = u.kind;
      if (u.status) t.status = u.status;
      if (Array.isArray(u.locations) && u.locations.length) {
        t.paths = u.locations.map((l) => nativeSpelling(l.path)).filter(Boolean);
      }
      const cmd = commandOf(u.rawInput);
      if (cmd) t.command = cmd;
      job.toolCalls.set(u.toolCallId, t);
      break;
    }
    case 'usage_update': {
      const { sessionUpdate: _kind, ...rest } = u;
      job.context = rest;
      break;
    }
    case 'current_mode_update':
      s.mode = u.currentModeId ?? u.modeId ?? s.mode;
      break;
    default:
      break;
  }
  if (u.sessionUpdate !== 'agent_thought_chunk' && u.sessionUpdate !== 'usage_update') job.lastUpdate = u.sessionUpdate;
  if (u.sessionUpdate !== 'usage_update') job.lastKind = u.sessionUpdate;
  liveChanged();
}

function pickOption(options, kinds) {
  for (const kind of kinds) {
    const option = options.find((o) => o.kind === kind);
    if (option) return option;
  }
  return null;
}

function onAgentRequest(c, rpcId, method, params) {
  touch();
  if (method === 'session/request_permission') return onPermission(c, rpcId, params);
  log('unsupported agent request:', method);
  const s = sessions.get(params?.sessionId);
  const job = s?.busyJobId ? jobs.get(s.busyJobId) : null;
  if (job) record(job, { type: 'unsupported_request', method, params });
  c.respondError(rpcId, -32601, `agy-bridge does not implement ${method}`);
}

function onPermission(c, rpcId, params) {
  const s = sessions.get(params?.sessionId);
  const job = s?.busyJobId ? jobs.get(s.busyJobId) : null;
  const options = (params?.options ?? []).map((o) => ({ optionId: o.optionId, name: o.name, kind: o.kind }));
  const tc = params?.toolCall ?? {};
  const known = job?.toolCalls.get(tc.toolCallId) ?? {};
  const paths = [...new Set([...(tc.locations ?? []).map((l) => nativeSpelling(l.path)), ...(known.paths ?? [])].filter(Boolean))];
  const req = {
    title: tc.title ?? known.title ?? 'untitled tool call',
    kind: tc.kind ?? known.kind ?? 'other',
    paths,
    command: commandOf(tc.rawInput) ?? known.command,
  };
  if (!job) {
    const reject = pickOption(options, ['reject_once']);
    log('permission request outside any job; rejecting:', req);
    c.respond(rpcId, reject ? { outcome: { outcome: 'selected', optionId: reject.optionId } } : { outcome: { outcome: 'cancelled' } });
    return;
  }

  let verdict = 'ask';
  try {
    verdict = decide({ ...req, paths: [...paths] }, { cwd: job.cwd, insideCwd: (p) => isInside(p, job.cwd) });
  } catch (err) {
    log('policy threw; asking instead:', err.message);
  }
  const auto =
    verdict === 'allow' ? pickOption(options, ['allow_once']) : verdict === 'deny' ? pickOption(options, ['reject_once']) : null;
  record(job, { type: 'permission_request', req, options, verdict });
  if (auto) {
    c.respond(rpcId, { outcome: { outcome: 'selected', optionId: auto.optionId } });
    job.permissions.push({ title: req.title, kind: req.kind, command: req.command, decision: auto.kind, by: 'policy' });
    liveChanged();
    return;
  }
  job.pending.push({ requestId: `p${++job.permSeq}`, rpcId, conn: c, ...req, options });
  job.status = 'needs_approval';
  wake(job);
  touch();
  liveChanged();
}

function answerPermission(job, { request, optionId, decision }) {
  const idx = request ? job.pending.findIndex((p) => p.requestId === request) : 0;
  const p = job.pending[idx];
  if (!p) throw new HttpError(404, request ? `job ${job.id} has no pending request ${request}` : `job ${job.id} has no pending request`);
  let option;
  if (optionId) {
    option = p.options.find((o) => o.optionId === optionId);
    if (!option) throw new HttpError(400, `unknown optionId ${optionId}; choose one of: ${p.options.map((o) => o.optionId).join(', ')}`);
  } else {
    option = pickOption(p.options, decision === 'deny' ? ['reject_once', 'reject_always'] : ['allow_once', 'allow_always']);
    if (!option) throw new HttpError(400, 'no matching option; pass --option <optionId> explicitly');
  }
  if (!p.conn.alive) throw new HttpError(410, 'the agy acp process is gone; this job cannot continue');
  p.conn.respond(p.rpcId, { outcome: { outcome: 'selected', optionId: option.optionId } });
  job.pending.splice(idx, 1);
  job.permissions.push({ request: p.requestId, title: p.title, kind: p.kind, command: p.command, decision: option.kind, by: 'caller' });
  record(job, { type: 'permission_answer', request: p.requestId, optionId: option.optionId, kind: option.kind });
  if (!job.pending.length && job.status === 'needs_approval') job.status = 'running';
  touch();
  liveChanged();
}

function cancelJob(job) {
  if (!ACTIVE.has(job.status)) return;
  job.cancelRequested = true;
  // ACP: pending permission requests must be answered "cancelled" when a turn is cancelled.
  for (const p of job.pending) {
    try {
      p.conn.respond(p.rpcId, { outcome: { outcome: 'cancelled' } });
    } catch {
      /* connection already gone */
    }
  }
  job.pending = [];
  if (job.status === 'needs_approval') job.status = 'running';
  record(job, { type: 'cancel' });
  liveChanged();
  if (job.conn?.alive) job.conn.notify('session/cancel', { sessionId: job.sessionId });
  else finishJob(job, 'cancelled');
}

// --------------------------------------------------------------- live view
// live.json: a small snapshot of the active and recent jobs for viewers such as the
// agy-live mod (a pane beside the Claude chat). Rewritten at most every LIVE_MS while
// something changes, and every few seconds as a heartbeat while a job runs, so a viewer
// polls one file's mtime and needs neither the bearer token nor a socket.
const LIVE_FILE = path.join(P.home, 'live.json');
const LIVE_MS = 250;
const LIVE_HEARTBEAT_MS = 5_000;
const LIVE_KEEP_MS = 30 * 60_000; // finished jobs stay listed this long
const LIVE_MAX_JOBS = 8;
const CLI_FILE = fileURLToPath(new URL('./cli.mjs', import.meta.url));
let liveTimer = null;
let liveSeq = 0;

function tail(text, max) {
  if (text.length <= max) return text;
  const cut = text.slice(-max);
  const nl = cut.indexOf('\n');
  return `…${nl >= 0 && nl < 300 ? cut.slice(nl + 1) : cut}`; // start on a line when that is cheap
}

function liveJob(job) {
  const tools = [...job.toolCalls.values()];
  return {
    job: job.id,
    session: job.sessionId,
    origin: job.origin,
    turn: job.turn,
    status: job.status,
    stopReason: job.stopReason,
    profile: job.profile,
    model: job.model,
    mode: job.mode,
    cwd: job.cwd,
    startedAt: job.startedAt,
    endedAt: job.endedAt,
    prompt: job.prompt.slice(0, 400),
    reply: tail(job.reply.trim(), 2500),
    thought: tail(job.thought.trim(), 700),
    activity: job.lastKind,
    toolCount: tools.length,
    tools: tools.slice(-6).map((t) => ({
      status: t.status ?? null,
      kind: t.kind ?? 'other',
      title: tidyTitle(String(t.title ?? t.command ?? t.name ?? t.id ?? ''), job.cwd).slice(0, 240),
    })),
    filesTouched: [...new Set(tools.filter((t) => ['edit', 'delete', 'move'].includes(t.kind)).flatMap((t) => t.paths ?? []))].slice(-12),
    pending: job.pending.map((p) => ({ request: p.requestId, title: p.title, kind: p.kind, command: p.command ?? null })),
    questions: (job.questions ?? []).map((q) => ({
      question: String(q.question ?? ''),
      options: q.options.map((o) => (typeof o === 'string' ? o : String(o?.label ?? o?.title ?? o?.text ?? JSON.stringify(o)))),
      multiSelect: q.multiSelect,
    })),
    permissions: job.permissions.slice(-6).map((p) => ({
      title: String(p.title ?? ''),
      kind: String(p.kind ?? 'other'),
      command: p.command ?? null,
      decision: String(p.decision ?? ''),
      by: String(p.by ?? ''),
    })),
    context: numbers(job.context),
    usage: numbers(job.usage),
    error: job.error,
  };
}

// agy titles a file tool call "File /C:/Users/.../proj/src/a.ts". For people: drive paths
// spelled natively, and paths inside the session directory shown relative to it.
function tidyTitle(title, cwd) {
  let t = title.replace(/(^|[\s"'(`])\/([A-Za-z]):\//g, '$1$2:/');
  for (const dir of [cwd.replace(/\\/g, '/'), cwd]) {
    const at = t.toLowerCase().indexOf(`${dir.toLowerCase()}${dir.includes('\\') ? '\\' : '/'}`);
    if (at >= 0) t = t.slice(0, at) + t.slice(at + dir.length + 1);
  }
  return t;
}

// Only the finite numbers of an object such as ACP's usage, so viewers get plain JSON.
function numbers(obj) {
  if (!obj || typeof obj !== 'object') return null;
  const out = Object.fromEntries(Object.entries(obj).filter(([, v]) => typeof v === 'number' && Number.isFinite(v)));
  return Object.keys(out).length ? out : null;
}

function writeLive() {
  clearTimeout(liveTimer);
  liveTimer = null;
  const now = Date.now();
  const listed = [...jobs.values()]
    .filter((j) => ACTIVE.has(j.status) || now - (j.endedAt ?? now) < LIVE_KEEP_MS)
    .sort((a, b) => b.startedAt - a.startedAt)
    .slice(0, LIVE_MAX_JOBS);
  try {
    writeJson(LIVE_FILE, {
      v: 1,
      seq: ++liveSeq,
      at: now,
      broker: {
        pid: process.pid,
        version: VERSION,
        running: !stopping,
        policy: policyName(),
        defaultMode: DEFAULT_MODE,
        maxActive: MAX_ACTIVE,
        heartbeatMs: LIVE_HEARTBEAT_MS,
        node: process.execPath,
        cli: CLI_FILE,
      },
      jobs: listed.map(liveJob),
    });
  } catch (err) {
    log('live snapshot failed:', err.message);
  }
}

function liveChanged() {
  if (!liveTimer) liveTimer = setTimeout(writeLive, LIVE_MS);
}

function clip(text, max = 6000) {
  if (text.length <= max) return text;
  const head = 1000;
  return `${text.slice(0, head)}\n…[${text.length - max} chars omitted; run \`agy-bridge status <job> --full\` for all]…\n${text.slice(-(max - head))}`;
}

function summarize(job, { full = false } = {}) {
  const tools = [...job.toolCalls.values()];
  const touched = [...new Set(tools.filter((t) => ['edit', 'delete', 'move'].includes(t.kind)).flatMap((t) => t.paths ?? []))];
  return {
    job: job.id,
    session: job.sessionId,
    profile: job.profile,
    status: job.status,
    stopReason: job.stopReason,
    elapsedSec: Math.round(((job.endedAt ?? Date.now()) - job.startedAt) / 100) / 10,
    cwd: job.cwd,
    model: job.model,
    mode: job.mode,
    reply: full ? job.reply.trim() : clip(job.reply.trim()),
    pending: job.pending.map(({ rpcId: _r, conn: _c, ...rest }) => rest),
    questions: job.questions ?? [],
    filesTouched: touched,
    toolCalls: tools.slice(-40).map((t) => `[${t.status ?? '?'}] ${t.kind ?? 'other'}: ${t.title ?? t.command ?? t.id}`),
    permissions: job.permissions,
    usage: job.usage,
    context: job.context,
    error: job.error,
    log: job.logFile,
  };
}

function getJob(id) {
  if (!id) throw new HttpError(400, 'missing job id');
  const job = jobs.get(id);
  if (job) return job;
  const saved = readJson(path.join(P.jobsDir, `${id}.json`));
  if (saved) return { saved };
  throw new HttpError(404, `unknown job ${id}`);
}

const view = (job, opts) => (job.saved ? job.saved : summarize(job, opts));

// -------------------------------------------------------------------- http
const token = crypto.randomBytes(24).toString('hex');

function send(res, status, body) {
  if (res.headersSent) return;
  const data = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(data) });
  res.end(data);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      if (!text) return resolve({});
      try {
        resolve(JSON.parse(text));
      } catch {
        reject(new HttpError(400, 'invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

async function handle(req, res) {
  if (req.headers.authorization !== `Bearer ${token}`) return send(res, 401, { error: 'unauthorized' });
  const url = new URL(req.url, 'http://127.0.0.1');
  const body = req.method === 'POST' ? await readBody(req) : {};
  const q = (name) => url.searchParams.get(name);
  touch();
  switch (`${req.method} ${url.pathname}`) {
    case 'GET /health':
      return send(res, 200, {
        ok: true,
        version: VERSION,
        pid: process.pid,
        policy: policyName(),
        agy: {
          bin: AGY_BIN,
          defaultProfile: DEFAULT_PROFILE,
          defaultMode: DEFAULT_MODE,
          profiles: Object.fromEntries(
            Object.entries(PROFILES).map(([name, args]) => [
              name,
              { args, connected: !!conns.get(name)?.alive, agentInfo: agentInfo[name] ?? null },
            ]),
          ),
        },
        sessions: sessions.size,
        activeJobs: [...jobs.values()].filter((j) => ACTIVE.has(j.status)).length,
        maxActive: MAX_ACTIVE,
        idleMinutes: IDLE_MS / 60_000,
        home: P.home,
      });
    case 'POST /run': {
      if (!String(body.prompt ?? '').trim()) throw new HttpError(400, 'empty prompt');
      if (!body.sessionId && !body.cwd) throw new HttpError(400, 'a new session needs cwd');
      if (body.cwd && !fs.existsSync(body.cwd)) throw new HttpError(400, `cwd does not exist: ${body.cwd}`);
      const job = await startJob(body);
      await waitStopped(job, body.waitMs);
      return send(res, 200, summarize(job));
    }
    case 'GET /wait': {
      const job = getJob(q('job'));
      await waitStopped(job, Number(q('waitMs') || 0));
      return send(res, 200, view(job));
    }
    case 'POST /respond': {
      const job = getJob(body.job);
      if (job.saved) throw new HttpError(409, `job ${body.job} has already finished`);
      answerPermission(job, body);
      await waitStopped(job, body.waitMs);
      return send(res, 200, summarize(job));
    }
    case 'POST /cancel': {
      const job = getJob(body.job);
      if (!job.saved) {
        cancelJob(job);
        await waitStopped(job, body.waitMs);
      }
      return send(res, 200, view(job));
    }
    case 'GET /status': {
      if (q('job')) return send(res, 200, view(getJob(q('job')), { full: q('full') === '1' }));
      return send(res, 200, {
        jobs: [...jobs.values()].map((j) => ({
          job: j.id,
          session: j.sessionId,
          status: j.status,
          startedAt: new Date(j.startedAt).toISOString(),
          prompt: j.prompt.slice(0, 100),
        })),
      });
    }
    case 'GET /sessions':
      return send(res, 200, { open: [...sessions.values()].map(publicSession), known: readJson(P.sessionsFile, {}) });
    case 'POST /shutdown':
      send(res, 200, { ok: true, stopping: true });
      setTimeout(() => shutdown('requested'), 50);
      return undefined;
    default:
      return send(res, 404, { error: `no route ${req.method} ${url.pathname}` });
  }
}

// --------------------------------------------------------------- lifecycle
let stopping = false;
async function shutdown(reason) {
  if (stopping) return;
  stopping = true;
  log('broker stopping:', reason);
  for (const job of jobs.values()) {
    if (ACTIVE.has(job.status)) {
      job.error = `broker stopped (${reason})`;
      finishJob(job, 'failed');
    }
  }
  writeLive(); // last snapshot: running false, so viewers stop showing live jobs
  server?.close();
  // Hand over first, so a broker started right after `stop` can take the lock
  // while this one is still waiting for agy to exit.
  if (readJson(P.brokerFile)?.pid === process.pid) fs.rmSync(P.brokerFile, { force: true });
  try {
    if (fs.readFileSync(P.lockFile, 'utf8').trim() === String(process.pid)) fs.rmSync(P.lockFile, { force: true });
  } catch {
    /* lock already gone */
  }
  await Promise.all([...conns.values()].map((c) => c.stop().catch(() => {})));
  process.exit(0);
}

function acquireLock() {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = fs.openSync(P.lockFile, 'wx');
      fs.writeSync(fd, String(process.pid));
      fs.closeSync(fd);
      return true;
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      let owner = 0;
      try {
        owner = Number(fs.readFileSync(P.lockFile, 'utf8').trim());
      } catch {
        /* removed in between */
      }
      if (owner && owner !== process.pid && pidAlive(owner)) return false;
      fs.rmSync(P.lockFile, { force: true }); // stale lock from a crashed broker
    }
  }
  return false;
}

if (!acquireLock()) {
  log('another broker holds the lock; exiting');
  process.exit(0);
}

process.on('uncaughtException', (err) => log('uncaughtException:', err.stack || err.message));
process.on('unhandledRejection', (err) => log('unhandledRejection:', err?.stack || String(err)));
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

server = http.createServer((req, res) => {
  handle(req, res).catch((err) => {
    if (!(err instanceof HttpError)) log('request failed:', err.stack || err.message);
    send(res, err.status || 500, { error: err.message });
  });
});
server.requestTimeout = 0; // /wait is a long poll
server.listen(0, '127.0.0.1', () => {
  const { port } = server.address();
  writeJson(P.brokerFile, { pid: process.pid, port, token, version: VERSION, startedAt: new Date().toISOString() });
  log(`broker ${VERSION} listening on 127.0.0.1:${port} (pid ${process.pid})`);
  writeLive();
});

setInterval(() => {
  const busy = [...jobs.values()].some((j) => ACTIVE.has(j.status));
  if (!busy && Date.now() - lastActivity > IDLE_MS) shutdown('idle');
}, 30_000);

// Heartbeat for live viewers: a snapshot that stops moving while a job runs means the broker is gone.
setInterval(() => {
  if ([...jobs.values()].some((j) => ACTIVE.has(j.status))) liveChanged();
}, LIVE_HEARTBEAT_MS);
