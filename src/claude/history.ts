/** Claude Code checkpoints and turn input. */

import type { RequestMessage } from '@deepseek-ai/dsh-llm'
import {
  envelopeResponse,
  turnInput as genericTurnInput,
  type Checkpoint,
  type RunSession,
  type StoppedRuns,
  type TurnInput as GenericTurnInput,
} from '../history.ts'

export { composePrompt, renderAuxiliary, replayEnvelope, type ImageAttachmentRef } from '../history.ts'

/** Adapter-private checkpoint stored on each successful assistant message. */
export interface ClaudeAgentReplay extends Checkpoint {
  readonly kind: 'claude-code-agent'
  readonly version: 1
  readonly claudeSessionId: string
  /** Last top-level assistant message uuid; resume continues after it. */
  readonly assistantUuid?: string
}

export type TurnInput = GenericTurnInput<ClaudeAgentReplay>

export function replayOf(value: unknown): ClaudeAgentReplay | undefined {
  const state = envelopeResponse(value)
  if (state === undefined) return undefined
  if (state.kind !== 'claude-code-agent' || state.version !== 1) return undefined
  if (typeof state.claudeSessionId !== 'string' || state.claudeSessionId.length === 0) return undefined
  if (typeof state.cwd !== 'string') return undefined
  return {
    kind: 'claude-code-agent',
    version: 1,
    claudeSessionId: state.claudeSessionId,
    cwd: state.cwd,
    ...typeof state.assistantUuid === 'string' && state.assistantUuid.length > 0
      ? { assistantUuid: state.assistantUuid }
      : {},
    ...state.steered === true ? { steered: true } : {},
  }
}

/** Identity of the point a run resumes from, recorded as a run's `base`. */
export function replayKey(state: ClaudeAgentReplay): string {
  return `${state.claudeSessionId}@${state.assistantUuid ?? ''}`
}

/**
 * Split DSH's request history into the new user input and the Claude session to resume.
 * @param allowResume - false forces a handoff, used when the stored session cannot be resumed.
 * @param runs - Claude sessions earlier runs reported, so a stopped run can be continued.
 */
export function turnInput(
  messages: readonly RequestMessage[],
  provider: string,
  cwd: string,
  allowResume = true,
  runs: readonly RunSession[] = [],
): TurnInput {
  const stopped: StoppedRuns<ClaudeAgentReplay> = {
    runs,
    key: replayKey,
    // No assistantUuid: a stopped session continues from its end, with all the work it did.
    resume: run => ({ kind: 'claude-code-agent', version: 1, claudeSessionId: run.session, cwd: run.cwd }),
  }
  return genericTurnInput(messages, provider, cwd, replayOf, allowResume, stopped)
}
