/**
 * Translate a Claude Code SDK message stream into activity records and the
 * final DSH assistant answer.
 *
 * Top-level narration is buffered: text that a later tool call follows becomes a
 * note card in the activity timeline, and the text after the last tool call is
 * the turn's answer. This keeps the DSH assistant message equal to what the user
 * would read as the reply, while the timeline interleaves narration and tools.
 */

import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk'
import type { TokenUsage } from '@deepseek-ai/dsh-llm'
import type { ActivityRecorder } from '../recorder.ts'
import { clip, presentClaudeTool, toolResultText, DEFAULT_CLIP_LIMITS, type ClipLimits } from '../records.ts'

/** Terminal facts of one run. */
export interface RunOutcome {
  readonly answer: string
  readonly sessionId: string | undefined
  readonly assistantUuid: string | undefined
  readonly usage: TokenUsage | undefined
  /** Set when the CLI reported a failed turn. */
  readonly error: string | undefined
  /** The user interrupted the run by sending a steering message. */
  readonly steered?: true
}

export function toTokenUsage(usage: unknown): TokenUsage | undefined {
  if (usage === null || typeof usage !== 'object') return undefined
  const record = usage as Record<string, unknown>
  const count = (field: string): number | undefined => {
    const value = record[field]
    return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined
  }
  const cacheRead = count('cache_read_input_tokens')
  const cacheWrite = count('cache_creation_input_tokens')
  return {
    inputTokens: count('input_tokens') ?? 0,
    outputTokens: count('output_tokens') ?? 0,
    ...(cacheRead === undefined ? {} : { cacheReadTokens: cacheRead }),
    ...(cacheWrite === undefined ? {} : { cacheWriteTokens: cacheWrite }),
  }
}

interface Block {
  readonly type?: string
  readonly text?: string
  readonly thinking?: string
  readonly id?: string
  readonly name?: string
  readonly input?: unknown
  readonly tool_use_id?: string
  readonly content?: unknown
  readonly is_error?: boolean
}

function blocksOf(message: unknown): readonly Block[] {
  if (message === null || typeof message !== 'object') return []
  const content = (message as { readonly content?: unknown }).content
  return Array.isArray(content) ? content as Block[] : []
}

/** Minimum spacing between streamed note deltas, so the log grows by chunks, not tokens. */
const DELTA_FLUSH_MS = 250
const DELTA_FLUSH_CHARS = 600

interface StreamingNote {
  readonly id: string
  pending: string
  lastFlush: number
}

export class ClaudeRunTranslator {
  private pendingText: string[] = []
  /** Streamed top-level notes since the last tool call; the final ones become the answer. */
  private trailingNotes: string[] = []
  private streaming: StreamingNote | undefined
  private streamed = false
  private interrupted = false
  private lastCallUsage: unknown
  private sessionId: string | undefined
  private assistantUuid: string | undefined
  private outcome: RunOutcome | undefined

  constructor(
    private readonly recorder: ActivityRecorder,
    /** tool_use ids the user did not approve. */
    private readonly denied: ReadonlySet<string>,
    private readonly limits: ClipLimits = DEFAULT_CLIP_LIMITS,
    private readonly now: () => number = Date.now,
  ) {}

  /** True once the model produced output; a resume failure after that cannot be retried silently. */
  get started(): boolean {
    return this.streamed || this.assistantUuid !== undefined
  }

  get result(): RunOutcome | undefined {
    return this.outcome
  }

  /** From now on, failing tool results are the interruption itself, not tool errors. */
  interrupting(): void {
    this.interrupted = true
  }

  /** What the run produced so far, for a turn the user interrupted to steer. */
  partial(): RunOutcome {
    this.flushStream()
    return this.outcome ?? {
      answer: '',
      sessionId: this.sessionId,
      assistantUuid: this.assistantUuid,
      usage: undefined,
      error: undefined,
    }
  }

  handle(message: SDKMessage): void {
    switch (message.type) {
      case 'system':
        if (message.subtype === 'init') this.sessionId = message.session_id
        return
      case 'stream_event':
        if (message.parent_tool_use_id === null) this.streamEvent(message.event)
        return
      case 'assistant':
        this.assistant(message.message, message.parent_tool_use_id, message.uuid)
        return
      case 'user':
        this.toolResults(message.message)
        return
      case 'result':
        this.finish(message)
        return
      default:
        return
    }
  }

  /** Stream top-level answer text live into a note as it is generated. */
  private streamEvent(event: unknown): void {
    if (event === null || typeof event !== 'object') return
    const record = event as {
      readonly type?: string
      readonly content_block?: { readonly type?: string }
      readonly delta?: { readonly type?: string; readonly text?: string }
    }
    switch (record.type) {
      case 'content_block_start':
        if (record.content_block?.type !== 'text') return
        this.streamed = true
        this.streaming = { id: this.recorder.streamNote(), pending: '', lastFlush: this.now() }
        return
      case 'content_block_delta': {
        const note = this.streaming
        if (note === undefined || record.delta?.type !== 'text_delta' || typeof record.delta.text !== 'string') return
        note.pending += record.delta.text
        if (this.now() - note.lastFlush >= DELTA_FLUSH_MS || note.pending.length >= DELTA_FLUSH_CHARS) this.flushStream()
        return
      }
      case 'content_block_stop': {
        const note = this.streaming
        if (note === undefined) return
        this.flushStream()
        this.trailingNotes.push(note.id)
        this.streaming = undefined
        return
      }
      default:
        return
    }
  }

  private flushStream(): void {
    const note = this.streaming
    if (note === undefined || note.pending.length === 0) return
    this.recorder.noteDelta(note.id, note.pending)
    note.pending = ''
    note.lastFlush = this.now()
  }

  private assistant(message: unknown, parent: string | null, uuid: string): void {
    const nested = parent !== null
    if (!nested) {
      this.assistantUuid = uuid
      const usage = (message as { readonly usage?: unknown } | null)?.usage
      if (usage !== undefined && usage !== null) this.lastCallUsage = usage
    }
    for (const block of blocksOf(message)) {
      switch (block.type) {
        case 'text':
          if (typeof block.text !== 'string') break
          if (nested) this.recorder.note('text', clip(block.text, this.limits.outputChars), parent)
          else this.pendingText.push(block.text)
          break
        case 'thinking':
          if (typeof block.thinking === 'string') {
            this.recorder.note('thinking', clip(block.thinking, this.limits.outputChars), parent ?? undefined)
          }
          break
        case 'tool_use': {
          if (typeof block.id !== 'string' || typeof block.name !== 'string') break
          if (!nested) this.flushNarration()
          const input = block.input !== null && typeof block.input === 'object' ? block.input as Record<string, unknown> : {}
          this.recorder.toolStart(block.id, block.name, presentClaudeTool(block.name, input, this.limits), parent ?? undefined)
          break
        }
        default:
          break
      }
    }
  }

  private toolResults(message: unknown): void {
    for (const block of blocksOf(message)) {
      if (block.type !== 'tool_result' || typeof block.tool_use_id !== 'string') continue
      const output = clip(toolResultText(block.content), this.limits.outputChars)
      const status = this.denied.has(block.tool_use_id)
        ? 'denied'
        : block.is_error === true ? (this.interrupted ? 'interrupted' : 'error') : 'ok'
      this.recorder.toolEnd(block.tool_use_id, status, output)
    }
  }

  /** Text before a tool call is narration: streamed notes stay, unstreamed text becomes notes now. */
  private flushNarration(): void {
    if (!this.streamed) {
      for (const text of this.pendingText) this.recorder.note('text', clip(text, this.limits.outputChars))
    }
    this.pendingText = []
    this.trailingNotes = []
  }

  private finish(message: Extract<SDKMessage, { type: 'result' }>): void {
    this.flushStream()
    const buffered = this.pendingText.join('\n\n').trim()
    const success = message.subtype === 'success' && message.is_error !== true
    // The trailing streamed notes now live in the assistant message; hide their timeline copies.
    if (success) for (const id of this.trailingNotes) this.recorder.supersede(id)
    const reported = message.subtype === 'success' && typeof message.result === 'string' ? message.result.trim() : ''
    const errors = 'errors' in message && Array.isArray(message.errors) ? message.errors.join('; ') : ''
    this.outcome = {
      answer: success ? (buffered.length > 0 ? buffered : reported) : buffered,
      sessionId: message.session_id ?? this.sessionId,
      assistantUuid: this.assistantUuid,
      usage: contextUsage(this.lastCallUsage, message.usage),
      error: success ? undefined : (reported || errors || message.subtype),
    }
  }
}

/**
 * Usage DSH can treat as context fill. DSH anchors context pressure on the latest
 * call's input tokens, but a Claude turn makes many API calls and the result sums
 * them, which would overstate the context and trigger needless DSH compaction.
 * Input-side counts come from the turn's last top-level call (the context the
 * session holds now); output counts the whole turn.
 * @param lastCall - `usage` of the last top-level assistant API call.
 * @param total - summed `usage` from the result message.
 */
export function contextUsage(lastCall: unknown, total: unknown): TokenUsage | undefined {
  const turn = toTokenUsage(total)
  const last = toTokenUsage(lastCall)
  if (last === undefined) return turn
  return { ...last, outputTokens: turn?.outputTokens ?? last.outputTokens }
}
