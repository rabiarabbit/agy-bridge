// agy-live: a pane beside the chat that shows, live, the Antigravity (agy) jobs this
// Claude session runs through agy-bridge, the way the tasks pane shows subagents.
//
// Data path: agy-bridge's broker rewrites ~/.agy-bridge/live.json (at most 4 times a
// second while something changes, every 5 s as a heartbeat while a job runs). This mod
// stats that one file on a timer, reads it when its mtime moves, and keeps the parsed
// snapshot in $.state, which redraws the pane. No socket, token or model call involved.
import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { JobStatus, LiveBroker, LiveFile, LiveJob } from '../types'

const PANE = 'agy-live'
const TITLE = 'agy'
const POLL_MS = 500 // tick; while nothing runs the file is stat'ed only every IDLE_MS
const IDLE_MS = 2000

// Change a tag when that value's fields change: a reload then starts the value afresh
// instead of handing new code what old code stored.
const snap = atom({ plugin: 'agy-live', key: 'snap' } as const, { file: null, now: 0, me: '' }, { shape: 'snap-1' })
const view = atom(
  { plugin: 'agy-live', key: 'view' } as const,
  { expanded: [], collapsed: [], showOthers: false },
  { shape: 'view-1' },
)

// ----------------------------------------------------------------- helpers
const STATUS: Record<JobStatus, { word: string; color: string }> = {
  running: { word: '运行中', color: 'suggestion' },
  needs_approval: { word: '等待审批', color: 'warning' },
  needs_input: { word: '等待回答', color: 'warning' },
  done: { word: '完成', color: 'success' },
  failed: { word: '失败', color: 'error' },
  cancelled: { word: '已取消', color: 'inactive' },
}

// Toast words for a status this module saw a job move into.
const MOVED_TO: Partial<Record<JobStatus, string>> = {
  done: '完成',
  failed: '失败',
  cancelled: '已取消',
  needs_input: '在等一个回答',
  needs_approval: '在等审批',
}

const TOOL_MARK: Record<string, string> = { completed: '✓', failed: '✗', in_progress: '…', pending: '·' }

const isActive = (j: LiveJob) => j.status === 'running' || j.status === 'needs_approval'

function clock(ms: number) {
  const s = Math.max(0, Math.round(ms / 1000))
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`
}

const elapsed = (j: LiveJob, now: number) => clock((j.endedAt ?? Math.max(now, j.startedAt)) - j.startedAt)

function firstLine(text: string, max: number) {
  const line = text.trim().split('\n').find(l => l.trim() !== '') ?? ''
  return line.length > max ? `${line.slice(0, max - 1)}…` : line
}

const lastLines = (text: string, n: number) =>
  text
    .trim()
    .split('\n')
    .filter(l => l.trim() !== '')
    .slice(-n)
    .join('\n')

const oneDecimal = (x: number) => x.toFixed(x >= 100 ? 0 : 1).replace(/\.0$/, '')
const kTokens = (n: number) =>
  n >= 1_000_000 ? `${oneDecimal(n / 1_000_000)}M` : n >= 1000 ? `${oneDecimal(n / 1000)}k` : String(n)

// A file inside the job's directory, shown relative to it.
function relative(file: string, dir: string) {
  const base = dir.replace(/[\\/]+$/, '')
  const isInside = file.toLowerCase().startsWith(base.toLowerCase()) && /^[\\/]/.test(file.slice(base.length))
  return isInside ? file.slice(base.length + 1) : file
}

// A streamed reply can stop inside a code block; close it so the rest still renders.
const closeFences = (md: string) => ((md.match(/```/g)?.length ?? 0) % 2 === 1 ? `${md}\n\`\`\`` : md)

function doing(j: LiveJob): string | null {
  if (j.status === 'needs_approval') return `等待审批：${j.pending[0]?.title ?? ''}`
  if (j.status !== 'running') return null
  const tool = j.tools[j.tools.length - 1]
  switch (j.activity) {
    case 'agent_thought_chunk':
      return '正在思考'
    case 'agent_message_chunk':
      return '正在写回复'
    case 'tool_call':
    case 'tool_call_update':
      return tool === undefined ? '正在调用工具' : `${tool.status === 'completed' ? '刚完成' : '正在执行'}：${tool.title}`
    default:
      return '已发出，等待 agy 开始'
  }
}

function usageLine(j: LiveJob) {
  const parts: string[] = []
  const c = j.context
  if (c !== null && c.used !== undefined && c.size !== undefined) parts.push(`上下文 ${kTokens(c.used)} / ${kTokens(c.size)}`)
  const u = j.usage
  if (u !== null) {
    const input = u.inputTokens ?? u.input_tokens
    const cached = u.cachedReadTokens ?? u.cachedInputTokens ?? u.cached_read_tokens
    const output = u.outputTokens ?? u.output_tokens
    // agy counts cache hits apart from input, so they are added, not "of which".
    if (input !== undefined) parts.push(`输入 ${kTokens(input)}${cached !== undefined && cached > 0 ? ` + 缓存命中 ${kTokens(cached)}` : ''}`)
    if (output !== undefined) parts.push(`输出 ${kTokens(output)}`)
  }
  return parts.join(' · ')
}

function parse(text: string): LiveFile | null {
  try {
    const value = JSON.parse(text) as LiveFile | null
    return value !== null && typeof value === 'object' && Array.isArray(value.jobs) && typeof value.broker === 'object'
      ? value
      : null
  } catch {
    return null // caught between two writes; the next tick reads it whole
  }
}

const joinPath = (dir: string, name: string) =>
  `${dir.replace(/[\\/]+$/, '')}${dir.includes('\\') ? '\\' : '/'}${name}`

// A question is open while its job is the newest of that agy session: a follow-up
// job in the same session is the answer.
function openQuestions(jobs: LiveJob[]) {
  const newest = new Map<string, string>()
  for (const j of jobs) if (!newest.has(j.session)) newest.set(j.session, j.job) // jobs come newest first
  return jobs.filter(j => j.status === 'needs_input' && newest.get(j.session) === j.job)
}

async function cancel($: EngineInterface, broker: LiveBroker, id: string) {
  $.ui.toast('正在取消 agy 任务…')
  const ran = await $.process
    .run([broker.node, broker.cli, 'cancel', id, '--timeout', '8'], { timeoutMs: 20_000 })
    .catch((err: unknown) => ({ exitCode: -1, stdout: '', stderr: String(err) }))
  // agy-bridge exit codes: 12 cancelled, 11 still running, 0/1/13 already over, 2 bridge error.
  const said =
    ran.exitCode === 12
      ? 'agy 任务已取消'
      : ran.exitCode === 11
        ? '已请求取消，agy 正在停下'
        : [0, 1, 13].includes(ran.exitCode)
          ? '这个任务已经结束了'
          : `取消失败：${firstLine(ran.stderr || ran.stdout, 160)}`
  $.ui.toast(said)
}

// ------------------------------------------------------------------ polling
// Module state: it starts over at a reload, which is what these want (the drawing reads $.state).
const poller = {
  livePath: '',
  me: '',
  lastMtime: -1,
  lastStatAt: 0,
  lastSecond: 0,
  hasActive: false,
  isBusy: false,
  isPrimed: false, // the first read after a (re)load only learns which jobs exist
  status: undefined as string | undefined,
  seen: new Map<string, JobStatus>(),
}

// Open the pane for a new job of this session, toast the moves it makes, keep the status line.
async function react($: EngineInterface, file: LiveFile) {
  const mine = file.jobs.filter(j => j.origin === poller.me)
  let hasNewJob = false
  for (const j of mine) {
    const before = poller.seen.get(j.job)
    poller.seen.set(j.job, j.status)
    if (!poller.isPrimed || before === j.status) continue
    if (before === undefined) {
      hasNewJob = hasNewJob || isActive(j)
      continue
    }
    const moved = MOVED_TO[j.status]
    if (moved !== undefined) $.ui.toast(`agy ${moved} · ${elapsed(j, file.at)} · ${firstLine(j.prompt, 40)}`)
  }
  poller.isPrimed = true

  const running = mine.filter(isActive).length
  const asking = openQuestions(mine).length
  const words = [running > 0 ? `${running} 个运行中` : '', asking > 0 ? `${asking} 个等待回答` : ''].filter(w => w !== '')
  const line = file.broker.running && words.length > 0 ? `agy：${words.join('，')}` : undefined
  if (line !== poller.status) {
    poller.status = line
    $.ui.status(line)
  }
  if (hasNewJob) await $.ui.open({ id: PANE, title: TITLE })
}

async function poll($: EngineInterface) {
  if (poller.isBusy || poller.livePath === '') return
  poller.isBusy = true
  try {
    const now = await $.clock.now()
    if (!poller.hasActive && now - poller.lastStatAt < IDLE_MS) return
    poller.lastStatAt = now
    const stat = await $.fs.stat(poller.livePath).catch(() => undefined)
    if (stat === undefined) {
      if (poller.lastMtime !== 0) {
        poller.lastMtime = 0
        poller.hasActive = false
        await update($, snap, () => ({ file: null, now, me: poller.me }))
      }
      return
    }
    if (stat.mtimeMs === poller.lastMtime) {
      // Nothing new, but elapsed times move while a job runs: redraw once a second.
      const second = Math.floor(now / 1000)
      if (poller.hasActive && second !== poller.lastSecond) {
        poller.lastSecond = second
        await update($, snap, s => ({ ...s, now }))
      }
      return
    }
    const file = parse(await $.fs.read(poller.livePath))
    if (file === null) return
    poller.lastMtime = stat.mtimeMs
    poller.hasActive = file.broker.running && file.jobs.some(isActive)
    await update($, snap, () => ({ file, now, me: poller.me }))
    await react($, file)
  } catch {
    // A failed tick is retried by the next one.
  } finally {
    poller.isBusy = false
  }
}

// ---------------------------------------------------------------- register
export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    const home =
      (await $.env.get('AGY_BRIDGE_HOME')) ??
      joinPath((await $.env.get('USERPROFILE')) ?? (await $.env.get('HOME')) ?? '.', '.agy-bridge')
    poller.livePath = joinPath(home, 'live.json')
    poller.me = await $.session.id()
    await $.command.register({
      name: 'agy-live',
      description: 'Show the live agy (Antigravity) jobs of this session in a pane',
    })
    $.clock.every(POLL_MS, () => {
      void poll($)
    })
    void poll($)

    return next(e)
  })

  on('command.run', { command: 'agy-live' }, async $ => {
    poller.lastStatAt = 0
    poller.lastMtime = -1
    await poll($)
    const opened = await $.ui.open({ id: PANE, title: TITLE, focus: true })

    return { text: opened.isPlaced ? 'agy 面板已打开。' : 'agy 面板已打开，但当前界面没有地方显示它。' }
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Text, Button, Markdown } = $.ui.resolve(e)
    const { file, now, me: self } = await read($, snap)
    const v = await read($, view)
    const jobs = file === null ? [] : file.jobs
    const mine = jobs.filter(j => j.origin === self)
    const others = jobs.filter(j => j.origin !== self)
    const isStale = file !== null && file.broker.running && jobs.some(isActive) && now - file.at > file.broker.heartbeatMs * 3

    // Minimized on the desktop app: what reads at a glance.
    if (e.props.placement === 'widget') {
      const j = mine.find(isActive) ?? mine[0]
      const act = j === undefined ? null : doing(j)

      return (
        <Box flexDirection="column">
          <Text bold>agy</Text>
          {j === undefined ? (
            <Text dimColor>没有任务</Text>
          ) : (
            <Text color={STATUS[j.status].color}>
              {STATUS[j.status].word} · {elapsed(j, now)}
            </Text>
          )}
          {act !== null && (
            <Text dimColor wrap="truncate-end">
              {act}
            </Text>
          )}
        </Box>
      )
    }

    const brokerLine =
      file === null
        ? 'agy-bridge 还没有运行过。派一个 agy 任务后，这里会实时显示它的进度。'
        : !file.broker.running
          ? 'broker 已停止（空闲退出或被停止）。下次派任务时会自动启动。'
          : isStale
            ? `broker 已有 ${clock(now - file.at)} 没有更新，可能已经退出。`
            : `broker 运行中 · 审批策略 ${file.broker.policy} · 默认模式 ${file.broker.defaultMode} · 最多同时 ${file.broker.maxActive} 个任务`

    const isOpen = (j: LiveJob, i: number) =>
      v.expanded.includes(j.job) || (!v.collapsed.includes(j.job) && (i === 0 || isActive(j)))
    const toggle = (id: string, wasOpen: boolean) =>
      update($, view, x =>
        wasOpen
          ? { ...x, expanded: x.expanded.filter(k => k !== id), collapsed: [...x.collapsed.filter(k => k !== id), id].slice(-50) }
          : { ...x, collapsed: x.collapsed.filter(k => k !== id), expanded: [...x.expanded.filter(k => k !== id), id].slice(-50) },
      )

    const details = (j: LiveJob) => {
      const usage = usageLine(j)
      const refused = j.permissions.filter(p => p.decision.startsWith('reject'))

      return (
        <Box flexDirection="column" gap={1}>
          {isActive(j) && j.thought !== '' && (
            <Box flexDirection="column">
              <Text dimColor bold>
                思考
              </Text>
              <Text dimColor wrap="wrap" maxLines={4}>
                {lastLines(j.thought, 4)}
              </Text>
            </Box>
          )}
          {j.toolCount > 0 && (
            <Box flexDirection="column">
              <Text dimColor bold>
                工具调用（{j.toolCount}）
              </Text>
              {j.toolCount > j.tools.length && <Text dimColor>前面还有 {j.toolCount - j.tools.length} 个</Text>}
              {j.tools.map(t => (
                <Text wrap="truncate-end" dimColor={t.status === 'completed'}>
                  {TOOL_MARK[t.status ?? ''] ?? '·'} {t.kind}：{t.title}
                </Text>
              ))}
            </Box>
          )}
          {j.filesTouched.length > 0 && (
            <Box flexDirection="column">
              <Text dimColor bold>
                改动的文件
              </Text>
              {j.filesTouched.map(f => (
                <Text wrap="truncate-start">{relative(f, j.cwd)}</Text>
              ))}
            </Box>
          )}
          {j.pending.length > 0 && (
            <Box flexDirection="column">
              <Text color="warning" bold>
                等待审批（由主会话决定）
              </Text>
              {j.pending.map(p => (
                <Text wrap="wrap">
                  {p.request} · {p.kind}：{p.command ?? p.title}
                </Text>
              ))}
            </Box>
          )}
          {j.status === 'needs_input' && j.questions.length > 0 && (
            <Box flexDirection="column">
              <Text color="warning" bold>
                agy 的问题（由主会话回答）
              </Text>
              {j.questions.map(q => (
                <Text wrap="wrap">
                  {q.question}
                  {q.options.length > 0 ? `（${q.options.join(' / ')}）` : ''}
                </Text>
              ))}
            </Box>
          )}
          {refused.length > 0 && (
            <Box flexDirection="column">
              <Text dimColor bold>
                被规则拒绝
              </Text>
              {refused.map(p => (
                <Text dimColor wrap="truncate-end">
                  {p.kind}：{p.command ?? p.title}
                </Text>
              ))}
            </Box>
          )}
          {j.reply !== '' && (
            <Box flexDirection="column">
              <Text dimColor bold>
                回复
              </Text>
              <Markdown key={`reply-${j.job}`} text={closeFences(j.reply)} />
            </Box>
          )}
          {j.error !== null && (
            <Text color="error" wrap="wrap">
              {j.error}
            </Text>
          )}
          {usage !== '' && <Text dimColor>{usage}</Text>}
          <Text dimColor wrap="truncate-middle">
            {j.cwd} · {j.job}
          </Text>
        </Box>
      )
    }

    const card = (j: LiveJob, i: number) => {
      const s = STATUS[j.status]
      const wasOpen = isOpen(j, i)
      const act = doing(j)
      const meta = [elapsed(j, now), j.turn > 1 ? `第 ${j.turn} 轮` : '', j.profile, j.model ?? '', j.mode ?? '']
        .filter(m => m !== '')
        .join(' · ')

      return (
        <Box
          key={`job-${j.job}`}
          flexDirection="column"
          borderStyle="round"
          borderColor={isActive(j) ? s.color : undefined}
          borderDimColor={!isActive(j)}
          paddingX={1}
        >
          <Box flexDirection="row" justifyContent="space-between" gap={1}>
            <Box flexDirection="row" gap={1} flexShrink={1}>
              <Text color={s.color} bold>
                {s.word}
              </Text>
              <Text dimColor wrap="truncate-end">
                {meta}
              </Text>
            </Box>
            <Box flexDirection="row" gap={1}>
              <Button key={`toggle-${j.job}`} label={wasOpen ? '收起' : '展开'} plain onPress={() => toggle(j.job, wasOpen)} />
              {file !== null && isActive(j) && (
                <Button key={`cancel-${j.job}`} label="取消" plain onPress={() => cancel($, file.broker, j.job)} />
              )}
            </Box>
          </Box>
          <Text wrap="wrap" maxLines={wasOpen ? 6 : 2}>
            {j.prompt.trim()}
          </Text>
          {act !== null && (
            <Text color="suggestion" wrap="truncate-end">
              {act}
            </Text>
          )}
          {wasOpen && details(j)}
        </Box>
      )
    }

    return (
      <Box flexDirection="column" gap={1}>
        <Text dimColor={!isStale} color={isStale ? 'warning' : undefined} wrap="wrap">
          {brokerLine}
        </Text>
        {file !== null && mine.length === 0 && <Text dimColor>这个会话还没有派过 agy 任务。</Text>}
        {mine.map((j, i) => card(j, i))}
        {others.length > 0 && (
          <Box flexDirection="column">
            <Button
              key="others"
              label={v.showOthers ? `收起其他会话的任务（${others.length}）` : `其他会话或终端的任务（${others.length}）`}
              plain
              onPress={() => update($, view, x => ({ ...x, showOthers: !x.showOthers }))}
            />
            {v.showOthers &&
              others.map(j => (
                <Text dimColor wrap="truncate-end">
                  {STATUS[j.status].word} · {elapsed(j, now)} · {firstLine(j.prompt, 80)}
                </Text>
              ))}
          </Box>
        )}
      </Box>
    )
  })
}
