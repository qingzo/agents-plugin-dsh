/**
 * Durable activity records: how a native agent's own work (tool runs, narration,
 * thinking) reaches the DSH session log without entering model history.
 *
 * Records are ignorable plugin records (`appendPluginRecord`), so the harness
 * never executes or replays them as tool calls; the client half folds them into
 * Chat cards. The shape here is the wire contract with `client.js`.
 */

/** Plugin record type, under this package's own name as the session format requires. */
export const RECORD_TYPE = 'plugin:agents-plugin-dsh/activity'

/** Card the client draws for one tool run. */
export type ActivityCard = 'terminal' | 'diff' | 'read' | 'generic'

/** Settled or live state of one tool run. */
export type ActivityStatus = 'running' | 'ok' | 'error' | 'denied' | 'interrupted'

/** One file change, in the client DiffBlock shape. */
export interface ActivityDiff {
  readonly path: string
  readonly oldText: string | null
  readonly newText: string
}

/** Opens one tool run. */
export interface ToolStartRecord {
  readonly v: 1
  readonly id: string
  readonly phase: 'start'
  readonly kind: 'tool'
  readonly agent: string
  readonly tool: string
  readonly card: ActivityCard
  readonly title: string
  readonly parent?: string
  readonly command?: string
  readonly path?: string
  readonly diffs?: readonly ActivityDiff[]
  /** Clipped JSON of the raw input, for generic cards. */
  readonly input?: string
}

/**
 * Settles one node. Tool runs end with their outcome; a streamed note that turned
 * out to be the final answer ends `superseded`, because the assistant message now
 * carries that text.
 */
export interface ToolEndRecord {
  readonly v: 1
  readonly id: string
  readonly phase: 'end'
  readonly status: Exclude<ActivityStatus, 'running'> | 'superseded'
  readonly output?: string
}

/** Agent narration or thinking between tool runs. A streamed note starts empty and grows by deltas. */
export interface NoteRecord {
  readonly v: 1
  readonly id: string
  readonly phase: 'start'
  readonly kind: 'text' | 'thinking'
  readonly agent: string
  readonly text: string
  readonly parent?: string
}

/** Appends streamed text to a note. */
export interface NoteDeltaRecord {
  readonly v: 1
  readonly id: string
  readonly phase: 'delta'
  readonly text: string
}

/** A persistent "always allow" decision; later turns pass `rules` to the agent as allowed tools. */
export interface GrantRecord {
  readonly v: 1
  readonly id: string
  readonly phase: 'start'
  readonly kind: 'grant'
  readonly agent: string
  readonly rules: readonly string[]
}

/**
 * The agent session a run writes to, recorded as soon as the agent reports it.
 * A stopped run leaves no assistant message and so no checkpoint; this record is
 * how the next turn finds the work it did.
 */
export interface SessionRecord {
  readonly v: 1
  readonly id: string
  readonly phase: 'start'
  readonly kind: 'session'
  readonly agent: string
  /** The agent's own session id (a Codex thread). */
  readonly session: string
  /** The run's turn in that session, for agents that fork at a turn (Codex). */
  readonly turn?: string
  readonly cwd: string
  /** Identity of the checkpoint the run resumed from; null for a new session. */
  readonly base: string | null
  /** Ids of the DSH user messages the run was given. */
  readonly consumed: readonly string[]
}

export type ActivityRecord = ToolStartRecord | ToolEndRecord | NoteRecord | NoteDeltaRecord | GrantRecord | SessionRecord

/** Size limits applied before anything enters the session log. */
export interface ClipLimits {
  readonly outputChars: number
  readonly diffChars: number
  readonly inputChars: number
}

export const DEFAULT_CLIP_LIMITS: ClipLimits = {
  outputChars: 16_000,
  diffChars: 24_000,
  inputChars: 4_000,
}

/**
 * Keep the head and tail of a long text: build and test logs put the useful
 * part at both ends.
 */
export function clip(text: string, max: number): string {
  if (text.length <= max) return text
  const head = Math.floor(max * 0.6)
  const tail = max - head
  return `${text.slice(0, head)}\n… [${text.length - max} characters omitted] …\n${text.slice(text.length - tail)}`
}

function stringField(input: Record<string, unknown>, key: string): string | undefined {
  const value = input[key]
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

function firstLine(text: string, max = 120): string {
  const line = text.split(/\r?\n/, 1)[0] ?? ''
  return line.length > max ? `${line.slice(0, max - 1)}…` : line
}

function inputJson(input: Record<string, unknown>, limits: ClipLimits): string {
  let json: string
  try {
    json = JSON.stringify(input, null, 2)
  } catch {
    json = String(input)
  }
  return clip(json, limits.inputChars)
}

/** Fields of a tool start record derived from the tool name and input. */
export type ToolPresentation = Pick<ToolStartRecord, 'card' | 'title'>
  & Partial<Pick<ToolStartRecord, 'command' | 'path' | 'diffs' | 'input'>>

/**
 * Map a Claude Code tool call to the card that presents it.
 * @param tool - native tool name (`Bash`, `Edit`, `mcp__server__tool`, ...).
 * @param input - the tool's input object as the model produced it.
 * @param limits - clip limits for embedded text.
 */
export function presentClaudeTool(
  tool: string,
  input: Record<string, unknown>,
  limits: ClipLimits = DEFAULT_CLIP_LIMITS,
): ToolPresentation {
  const path = stringField(input, 'file_path') ?? stringField(input, 'notebook_path') ?? stringField(input, 'path')
  switch (tool) {
    case 'Bash':
    case 'PowerShell': {
      const command = stringField(input, 'command') ?? ''
      return {
        card: 'terminal',
        title: stringField(input, 'description') ?? `${tool} · ${firstLine(command)}`,
        command: clip(command, limits.inputChars),
      }
    }
    case 'Edit': {
      if (path === undefined) break
      return {
        card: 'diff',
        title: `Edit · ${path}`,
        path,
        diffs: [{
          path,
          oldText: clip(stringField(input, 'old_string') ?? '', limits.diffChars),
          newText: clip(stringField(input, 'new_string') ?? '', limits.diffChars),
        }],
      }
    }
    case 'MultiEdit': {
      if (path === undefined || !Array.isArray(input.edits)) break
      const diffs = input.edits.flatMap((edit: unknown) => {
        if (edit === null || typeof edit !== 'object') return []
        const record = edit as Record<string, unknown>
        return [{
          path,
          oldText: clip(typeof record.old_string === 'string' ? record.old_string : '', limits.diffChars),
          newText: clip(typeof record.new_string === 'string' ? record.new_string : '', limits.diffChars),
        }]
      })
      return { card: 'diff', title: `Edit · ${path} (${diffs.length})`, path, diffs }
    }
    case 'Write': {
      if (path === undefined) break
      return {
        card: 'diff',
        title: `Write · ${path}`,
        path,
        diffs: [{ path, oldText: null, newText: clip(stringField(input, 'content') ?? '', limits.diffChars) }],
      }
    }
    case 'Read':
      if (path === undefined) break
      return { card: 'read', title: `Read · ${path}`, path }
    case 'Grep':
    case 'Glob': {
      const pattern = stringField(input, 'pattern') ?? ''
      return { card: 'generic', title: `${tool} · ${firstLine(pattern)}`, input: inputJson(input, limits) }
    }
    case 'WebFetch':
      return { card: 'generic', title: `WebFetch · ${stringField(input, 'url') ?? ''}`, input: inputJson(input, limits) }
    case 'WebSearch':
      return { card: 'generic', title: `WebSearch · ${stringField(input, 'query') ?? ''}`, input: inputJson(input, limits) }
    case 'Task':
    case 'Agent':
      return {
        card: 'generic',
        title: `${tool} · ${stringField(input, 'description') ?? stringField(input, 'subagent_type') ?? ''}`,
        input: inputJson(input, limits),
      }
    case 'TodoWrite': {
      const todos = Array.isArray(input.todos) ? input.todos : []
      const lines = todos.flatMap((todo: unknown) => {
        if (todo === null || typeof todo !== 'object') return []
        const record = todo as Record<string, unknown>
        const mark = record.status === 'completed' ? '[x]' : record.status === 'in_progress' ? '[~]' : '[ ]'
        return [`${mark} ${typeof record.content === 'string' ? record.content : ''}`]
      })
      return { card: 'generic', title: `Todos · ${lines.length}`, input: lines.join('\n') }
    }
    default:
      break
  }
  const mcp = /^mcp__(.+?)__(.+)$/.exec(tool)
  const title = mcp === null ? tool : `${mcp[1]} · ${mcp[2]}`
  return {
    card: 'generic',
    title: path === undefined ? title : `${title} · ${path}`,
    ...(path === undefined ? {} : { path }),
    input: inputJson(input, limits),
  }
}

/**
 * Flatten an Anthropic `tool_result` content value to display text.
 * @param content - string or block array from the tool_result block.
 */
export function toolResultText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.map((block: unknown) => {
    if (block === null || typeof block !== 'object') return ''
    const record = block as Record<string, unknown>
    if (record.type === 'text' && typeof record.text === 'string') return record.text
    if (record.type === 'image') return '[image]'
    return ''
  }).filter(text => text.length > 0).join('\n')
}

/**
 * Find tool runs a crashed process left open in a session log.
 * @param records - this plugin's records in log order.
 * @returns ids of starts that never received an end.
 */
export function openToolIds(records: readonly ActivityRecord[]): string[] {
  const open = new Set<string>()
  for (const record of records) {
    if (record.phase === 'start' && record.kind === 'tool') open.add(record.id)
    else if (record.phase === 'end') open.delete(record.id)
  }
  return [...open]
}

/**
 * Collect the "always allow" rules granted for one agent in a session.
 * @param records - this plugin's records in log order.
 */
export function grantedRules(records: readonly ActivityRecord[], agent: string): string[] {
  const rules = new Set<string>()
  for (const record of records) {
    if (record.phase === 'start' && record.kind === 'grant' && record.agent === agent) {
      for (const rule of record.rules) rules.add(rule)
    }
  }
  return [...rules]
}

/**
 * Collect the agent sessions runs reported in a session log.
 * @param records - this plugin's records in log order.
 */
export function sessionRecords(records: readonly ActivityRecord[], agent: string): SessionRecord[] {
  return records.filter((record): record is SessionRecord => {
    if (record.phase !== 'start' || record.kind !== 'session' || record.agent !== agent) return false
    return typeof record.session === 'string' && typeof record.cwd === 'string' && Array.isArray(record.consumed)
  })
}

/** Narrow an untrusted record payload read back from the log. */
export function asActivityRecord(data: unknown): ActivityRecord | undefined {
  if (data === null || typeof data !== 'object') return undefined
  const record = data as Record<string, unknown>
  if (record.v !== 1 || typeof record.id !== 'string') return undefined
  if (record.phase !== 'start' && record.phase !== 'end' && record.phase !== 'delta') return undefined
  return record as unknown as ActivityRecord
}
