/** Codex checkpoints and turn input. */

import type { RequestMessage } from '@deepseek-ai/dsh-llm'
import { envelopeResponse, turnInput as genericTurnInput, type Checkpoint, type TurnInput } from '../history.ts'

/** Adapter-private checkpoint stored on each successful assistant message. */
export interface CodexReplay extends Checkpoint {
  readonly kind: 'codex-agent'
  readonly version: 1
  readonly threadId: string
  /** Last completed turn; the next turn forks the thread after it. */
  readonly turnId: string
}

export function codexReplayOf(value: unknown): CodexReplay | undefined {
  const state = envelopeResponse(value)
  if (state === undefined) return undefined
  if (state.kind !== 'codex-agent' || state.version !== 1) return undefined
  if (typeof state.threadId !== 'string' || state.threadId.length === 0) return undefined
  if (typeof state.turnId !== 'string' || state.turnId.length === 0) return undefined
  if (typeof state.cwd !== 'string') return undefined
  return {
    kind: 'codex-agent',
    version: 1,
    threadId: state.threadId,
    turnId: state.turnId,
    cwd: state.cwd,
    ...state.steered === true ? { steered: true } : {},
  }
}

/** Split DSH history into the new input and the Codex thread to fork. */
export function codexTurnInput(
  messages: readonly RequestMessage[],
  provider: string,
  cwd: string,
  allowResume = true,
): TurnInput<CodexReplay> {
  return genericTurnInput(messages, provider, cwd, codexReplayOf, allowResume)
}
