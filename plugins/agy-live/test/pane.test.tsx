// Run: claude plugin test <this mod's folder>
import { expect, mock, test } from 'claude-code/testing'
import type { On } from 'claude-code'

const NOW = 1_764_600_000_000
const ME = 'session-me'

const PANE = {
  plugin: 'agy-live',
  component: 'Pane',
  requestId: 'agy-live',
  props: {
    title: 'agy',
    isFocused: false,
    bodyColumns: 60,
    placement: 'dock',
    scroll: { offset: 0, bodyRows: 40 },
    view: {},
  },
} as const

const job = (over: object) => ({
  job: 'j1',
  session: 's1',
  origin: ME,
  turn: 1,
  status: 'running',
  stopReason: null,
  profile: 'lean',
  model: 'gemini-3-flash',
  mode: 'auto',
  cwd: 'C:\\work\\proj',
  startedAt: NOW - 72_000,
  endedAt: null,
  prompt: 'Add a --json flag to the report command',
  reply: 'Working on it.\n\n```ts\nconst x = 1',
  thought: 'Reading src/report.ts first',
  activity: 'tool_call',
  toolCount: 3,
  tools: [
    { status: 'completed', kind: 'read', title: 'src/report.ts' },
    { status: 'in_progress', kind: 'execute', title: 'npm test' },
  ],
  filesTouched: ['C:\\work\\proj\\src\\report.ts'],
  pending: [],
  questions: [],
  permissions: [],
  context: { used: 12_300, size: 1_048_576 },
  usage: null,
  error: null,
  ...over,
})

const BROKER = {
  pid: 42,
  version: '0.1.0',
  running: true,
  policy: 'turbo',
  defaultMode: 'auto',
  maxActive: 3,
  heartbeatMs: 5000,
  node: 'C:\\node\\node.exe',
  cli: 'C:\\agy\\lib\\cli.mjs',
}

const live = (jobs: object[], at = NOW) => ({ v: 1, seq: 1, at, broker: BROKER, jobs })

// The engine beneath the mod: a clock that moves only when the test moves it, and a
// live.json the test rewrites (`world.write`) the way the broker would.
function engine(on: On) {
  const clock = mock.clock(on, { now: NOW })
  mock.env(on, { USERPROFILE: 'C:\\Users\\t' })
  const world = {
    file: live([]) as object,
    mtime: 1,
    read: [] as string[],
    opened: [] as string[],
    statuses: [] as (string | undefined)[],
    toasts: [] as string[],
    ran: [] as string[][],
    write(next: object) {
      world.file = next
      world.mtime += 1
    },
  }
  on('session.id', () => ({ value: ME }))
  on('command.register', () => ({ value: { command: 'agy-live' } }))
  on('fs.stat', () => ({ value: { kind: 'file', size: 100, mtimeMs: world.mtime, isLink: false } }))
  on('fs.read', (_, e) => {
    world.read.push(e.path)

    return { value: JSON.stringify(world.file) }
  })
  on('ui.open', (_, e) => {
    world.opened.push(e.id)

    return { value: { isPlaced: true } }
  })
  on('ui.status', (_, e) => {
    world.statuses.push(e.text)

    return { value: undefined }
  })
  on('ui.toast', (_, e) => {
    world.toasts.push(e.text)

    return { value: undefined }
  })
  on('process.run', (_, e) => {
    world.ran.push([...e.argv])

    return { value: { exitCode: 12, stdout: '{}', stderr: '' } }
  })
  on('session.start', (_, e) => ({ cwd: e.cwd }))

  return { clock, world }
}

test('a job this session starts opens the pane and draws live, on terminal and desktop', async ($, on) => {
  const { clock, world } = engine(on)
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await clock.advance(600)
  expect(world.read[0]).toBe('C:\\Users\\t\\.agy-bridge\\live.json')
  expect(world.opened).toEqual([]) // nothing runs yet

  world.write(live([job({})]))
  await clock.advance(2500)
  expect(world.opened).toEqual(['agy-live'])
  expect(world.statuses.at(-1)).toBe('agy：1 个运行中')

  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...PANE, surface })
    expect(await ui.find({ type: 'Text', text: /^运行中$/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /Add a --json flag/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /正在执行：npm test/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /上下文 12\.3k/ })).toBeDefined()
    expect(await ui.find({ key: 'cancel-j1' })).toBeDefined()
    await ui.unmount()
  }
})

test('cancel runs agy-bridge cancel for that job', async ($, on) => {
  const { clock, world } = engine(on)
  world.write(live([job({})]))
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await clock.advance(600)

  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.press({ key: 'cancel-j1' })
  expect(world.ran).toEqual([['C:\\node\\node.exe', 'C:\\agy\\lib\\cli.mjs', 'cancel', 'j1', '--timeout', '8']])
  expect(world.toasts.at(-1)).toBe('agy 任务已取消')
  await ui.unmount()
})

test('a job that finishes toasts once and clears the status line', async ($, on) => {
  const { clock, world } = engine(on)
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await clock.advance(600)
  world.write(live([job({})]))
  await clock.advance(2500)

  world.write(live([job({ status: 'done', endedAt: NOW + 3000, activity: 'agent_message_chunk' })], NOW + 3000))
  await clock.advance(1000)
  await clock.advance(1000)
  expect(world.toasts.filter(t => t.startsWith('agy 完成'))).toHaveLength(1)
  expect(world.statuses.at(-1)).toBeUndefined()

  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: /^完成$/ })).toBeDefined()
  expect(await ui.find({ key: 'cancel-j1' })).toBeUndefined()
  await ui.unmount()
})

test("another session's jobs stay folded until asked for", async ($, on) => {
  const { clock, world } = engine(on)
  world.write(live([job({ job: 'j9', origin: 'someone-else', prompt: 'Their task' })]))
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await clock.advance(600)
  expect(world.opened).toEqual([]) // not ours: no pane opened

  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: /还没有派过 agy 任务/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /Their task/ })).toBeUndefined()
  await ui.press({ key: 'others' })
  expect(await ui.find({ type: 'Text', text: /Their task/ })).toBeDefined()
  await ui.unmount()
})

test('a snapshot that stops moving while a job runs is called out', async ($, on) => {
  const { clock, world } = engine(on)
  world.write(live([job({})]))
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await clock.advance(20_000) // no heartbeat for 20 s

  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: /没有更新，可能已经退出/ })).toBeDefined()
  await ui.unmount()
})

test('minimized to a widget, the pane shows a glance', async ($, on) => {
  const { clock, world } = engine(on)
  world.write(live([job({})]))
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await clock.advance(600)

  const ui = await $.ui.mount({ ...PANE, surface: 'desktop', props: { ...PANE.props, placement: 'widget' } })
  expect(await ui.find({ type: 'Text', text: /运行中 · 1:1\d/ })).toBeDefined()
  expect(await ui.find({ key: 'cancel-j1' })).toBeUndefined()
  await ui.unmount()
})
