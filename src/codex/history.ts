/** Codex checkpoints and turn input. */

import type { RequestMessage } from '@deepseek-ai/dsh-llm'
import {
  envelopeResponse,
  turnInput as genericTurnInput,
  type Checkpoint,
  type RunSession,
  type StoppedRuns,
  type TurnInput,
} from '../history.ts'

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

/** Identity of the point a run forks from, recorded as a run's `base`. */
export function codexReplayKey(state: CodexReplay): string {
  return `${state.threadId}@${state.turnId}`
}

/**
 * Split DSH history into the new input and the Codex thread to fork.
 * @param runs - threads earlier runs reported, so a stopped run can be continued.
 */
export function codexTurnInput(
  messages: readonly RequestMessage[],
  provider: string,
  cwd: string,
  allowResume = true,
  runs: readonly RunSession[] = [],
): TurnInput<CodexReplay> {
  const stopped: StoppedRuns<CodexReplay> = {
    // A fork names its last turn; a run that never got a turn id has nothing to continue.
    runs: runs.filter(run => run.turn !== undefined),
    key: codexReplayKey,
    // The stopped turn is interrupted, not in progress, so the fork can end on it.
    resume: run => ({ kind: 'codex-agent', version: 1, threadId: run.session, turnId: run.turn as string, cwd: run.cwd }),
  }
  return genericTurnInput(messages, provider, cwd, codexReplayOf, allowResume, stopped)
}
