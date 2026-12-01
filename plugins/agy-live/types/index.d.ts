// What agy-bridge's broker writes to ~/.agy-bridge/live.json (lib/broker.mjs, liveJob/writeLive).
export type JobStatus = 'running' | 'needs_approval' | 'needs_input' | 'done' | 'failed' | 'cancelled'

export type LiveTool = { status: string | null; kind: string; title: string }

export type LivePending = { request: string; title: string; kind: string; command: string | null }

export type LiveQuestion = { question: string; options: string[]; multiSelect: boolean }

export type LivePermission = { title: string; kind: string; command: string | null; decision: string; by: string }

export type LiveJob = {
  job: string
  session: string
  /** The Claude Code session that sent the brief; null when run from a plain terminal. */
  origin: string | null
  turn: number
  status: JobStatus
  stopReason: string | null
  profile: string
  model: string | null
  mode: string | null
  cwd: string
  startedAt: number
  endedAt: number | null
  prompt: string
  reply: string
  thought: string
  /** The last ACP update kind: agent_thought_chunk, agent_message_chunk, tool_call, ... */
  activity: string | null
  toolCount: number
  tools: LiveTool[]
  filesTouched: string[]
  pending: LivePending[]
  questions: LiveQuestion[]
  permissions: LivePermission[]
  context: { [name: string]: number } | null
  usage: { [name: string]: number } | null
  error: string | null
}

export type LiveBroker = {
  pid: number
  version: string
  running: boolean
  policy: string
  defaultMode: string
  maxActive: number
  heartbeatMs: number
  node: string
  cli: string
}

export type LiveFile = { v: number; seq: number; at: number; broker: LiveBroker; jobs: LiveJob[] }

/** What the pane draws from: the last snapshot read, when it was polled, and this session's id. */
export type Snap = { file: LiveFile | null; now: number; me: string }

/** The person's choices in the pane. */
export type View = { expanded: string[]; collapsed: string[]; showOthers: boolean }

declare module 'claude-code' {
  interface PluginState {
    'agy-live': { snap: Shaped<Snap>; view: Shaped<View> }
  }
}
