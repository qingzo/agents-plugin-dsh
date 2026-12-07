/**
 * Translate Codex App Server notifications into activity records and the final
 * DSH assistant answer.
 *
 * Agent messages carry a phase: `commentary` is narration between tool runs and
 * stays in the timeline; `final_answer` is the reply. Both stream live into a
 * note; the final answer's note is hidden once the assistant message carries it.
 */

import type { TokenUsage } from '@deepseek-ai/dsh-llm'
import type { ActivityRecorder } from '../recorder.ts'
import { clip, DEFAULT_CLIP_LIMITS, type ClipLimits } from '../records.ts'
import { completedCodexItem, presentCodexItem, toolName } from './present.ts'

type Item = Record<string, unknown>

/** Terminal facts of one Codex turn. */
export interface CodexOutcome {
  readonly answer: string
  readonly threadId: string
  readonly turnId: string | undefined
  readonly usage: TokenUsage | undefined
  /** Set when the turn failed. */
  readonly error: string | undefined
  /** The turn ended because the user interrupted it. */
  readonly interrupted: boolean
}

const DELTA_FLUSH_MS = 250
const DELTA_FLUSH_CHARS = 600

interface StreamingNote {
  readonly id: string
  pending: string
  lastFlush: number
}

/** Usage of the latest model call as DSH context fill, and the turn's output. */
export function codexUsage(tokenUsage: unknown): TokenUsage | undefined {
  if (tokenUsage === null || typeof tokenUsage !== 'object') return undefined
  const { last, total } = tokenUsage as { last?: Record<string, unknown>; total?: Record<string, unknown> }
  if (last === undefined) return undefined
  const count = (source: Record<string, unknown> | undefined, field: string): number => {
    const value = source?.[field]
    return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0
  }
  const cached = count(last, 'cachedInputTokens')
  return {
    // Codex input counts include cached tokens; DSH counts them separately.
    inputTokens: Math.max(0, count(last, 'inputTokens') - cached),
    outputTokens: count(last, 'outputTokens'),
    ...(cached > 0 ? { cacheReadTokens: cached } : {}),
    ...(count(last, 'reasoningOutputTokens') > 0 ? { reasoningTokens: count(last, 'reasoningOutputTokens') } : {}),
  }
}

export class CodexRunTranslator {
  private readonly items = new Map<string, Item>()
  private readonly notes = new Map<string, StreamingNote>()
  private readonly answerNotes: string[] = []
  private readonly answer: string[] = []
  /** Last agent message of any phase, the answer when none is marked final. */
  private lastMessage = ''
  private turnId: string | undefined
  private usage: TokenUsage | undefined
  private outcome: CodexOutcome | undefined
  private interruptedByUser = false
  private produced = false

  constructor(
    private readonly recorder: ActivityRecorder,
    private readonly threadId: string,
    /** Items the user did not approve. */
    private readonly denied: ReadonlySet<string> = new Set(),
    private readonly limits: ClipLimits = DEFAULT_CLIP_LIMITS,
    private readonly now: () => number = Date.now,
  ) {}

  get result(): CodexOutcome | undefined {
    return this.outcome
  }

  /** True once the model produced anything; a fork failure after that must not retry. */
  get started(): boolean {
    return this.produced
  }

  get activeTurn(): string | undefined {
    return this.turnId
  }

  /** The item a server request refers to (for approval prompts). */
  item(id: string): Item | undefined {
    return this.items.get(id)
  }

  /** From now on, interrupted items are the user's steering, not failures. */
  interrupting(): void {
    this.interruptedByUser = true
  }

  handle(method: string, params: Record<string, unknown>): void {
    if (params.threadId !== undefined && params.threadId !== this.threadId) return
    switch (method) {
      case 'turn/started': {
        const turn = params.turn as { id?: unknown } | undefined
        if (typeof turn?.id === 'string') this.turnId = turn.id
        return
      }
      case 'item/started':
        this.started_(params.item as Item)
        return
      case 'item/agentMessage/delta':
        this.delta(String(params.itemId), typeof params.delta === 'string' ? params.delta : '')
        return
      case 'item/completed':
        this.completed(params.item as Item)
        return
      case 'thread/tokenUsage/updated':
        this.usage = codexUsage(params.tokenUsage) ?? this.usage
        return
      case 'turn/completed':
        this.finish(params.turn as Item)
        return
      default:
        return
    }
  }

  private started_(item: Item | undefined): void {
    if (item === undefined || typeof item.id !== 'string') return
    this.items.set(item.id, item)
    if (item.type === 'agentMessage') {
      this.produced = true
      this.notes.set(item.id, { id: this.recorder.streamNote(), pending: '', lastFlush: this.now() })
      return
    }
    const tool = toolName(item)
    if (tool === undefined) return
    this.produced = true
    this.recorder.toolStart(item.id, tool, presentCodexItem(item, this.limits))
  }

  private delta(itemId: string, text: string): void {
    const note = this.notes.get(itemId)
    if (note === undefined || text.length === 0) return
    note.pending += text
    if (this.now() - note.lastFlush >= DELTA_FLUSH_MS || note.pending.length >= DELTA_FLUSH_CHARS) this.flush(note)
  }

  private flush(note: StreamingNote): void {
    if (note.pending.length === 0) return
    this.recorder.noteDelta(note.id, note.pending)
    note.pending = ''
    note.lastFlush = this.now()
  }

  private completed(item: Item | undefined): void {
    if (item === undefined || typeof item.id !== 'string') return
    this.items.set(item.id, item)
    switch (item.type) {
      case 'agentMessage': {
        const note = this.notes.get(item.id)
        if (note !== undefined) this.flush(note)
        this.notes.delete(item.id)
        const text = typeof item.text === 'string' ? item.text : ''
        if (text.trim().length > 0) this.lastMessage = text
        if (item.phase === 'final_answer') {
          this.answer.push(text)
          if (note !== undefined) this.answerNotes.push(note.id)
        }
        return
      }
      case 'reasoning': {
        const parts = [
          ...Array.isArray(item.summary) ? item.summary as string[] : [],
          ...Array.isArray(item.content) ? item.content as string[] : [],
        ]
        this.recorder.note('thinking', clip(parts.join('\n\n'), this.limits.outputChars))
        return
      }
      case 'plan':
        if (typeof item.text === 'string') this.recorder.note('text', clip(item.text, this.limits.outputChars))
        return
      default: {
        if (toolName(item) === undefined) return
        const done = completedCodexItem(item, this.limits)
        const status = this.denied.has(item.id) ? 'denied'
          : this.interruptedByUser && done.status === 'error' ? 'interrupted' : done.status
        this.recorder.toolEnd(item.id, status, done.output)
      }
    }
  }

  private finish(turn: Item | undefined): void {
    for (const note of this.notes.values()) this.flush(note)
    const status = turn?.status
    const error = (turn?.error as { message?: string } | null | undefined)?.message
    const success = status === 'completed'
    if (success) for (const id of this.answerNotes) this.recorder.supersede(id)
    this.outcome = {
      answer: (this.answer.length > 0 ? this.answer.join('\n\n') : this.lastMessage).trim(),
      threadId: this.threadId,
      turnId: typeof turn?.id === 'string' ? turn.id : this.turnId,
      usage: this.usage,
      error: success || status === 'interrupted' ? undefined : (error ?? `Codex turn ${String(status)}`),
      interrupted: status === 'interrupted',
    }
  }
}
