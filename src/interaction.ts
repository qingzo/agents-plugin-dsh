/**
 * Everything a native agent route needs from the DSH user: permission prompts,
 * questions, steering, the composer's access mode, and the activity log.
 * Shared by the Claude Code and Codex drivers.
 */

import type { Context } from '@deepseek-ai/cordis'
import {
  ActivityLog,
  accessModeOf,
  approvalPolicy,
  type AccessMode,
  type HostAgent,
  type HostOn,
  type HostServices,
  type HostSession,
} from './host.ts'
import { NULL_SINK, type RecordSink } from './recorder.ts'

/** The user's decision on one permission prompt. */
export type ApprovalDecision =
  | { readonly kind: 'once' }
  | { readonly kind: 'always' }
  | { readonly kind: 'reject'; readonly feedback?: string }
  | { readonly kind: 'cancelled' }
  | { readonly kind: 'unavailable' }

/** One prompt shown to the user. */
export interface ApprovalPrompt {
  readonly heading: string
  readonly detail: string
  /** What "always allow" would grant, shown with that option. */
  readonly alwaysRules: readonly string[]
  readonly signal: AbortSignal
}

/** One question for the user, in the shape both agents use. */
export interface AgentQuestion {
  readonly question: string
  readonly header?: string
  readonly options?: readonly { readonly label: string; readonly description?: string }[]
  readonly multiSelect?: boolean
}

/** How a driver reaches the user. */
export interface Prompter {
  approve(prompt: ApprovalPrompt): Promise<ApprovalDecision>
  /** @returns answers keyed by question text, or why there are none. */
  ask(questions: readonly AgentQuestion[], signal: AbortSignal): Promise<Record<string, string> | 'cancelled' | 'unavailable'>
}

/** A DSH access mode, or `ask` to prompt for every action that needs permission. */
export type DecisionMode = AccessMode | 'ask'

/**
 * How a route decides on actions that need permission.
 * - follow-dsh: the composer's access mode decides (read-only / workspace / full access).
 * - ask: every action that needs permission asks, file edits included.
 * - acceptEdits: edits inside the workspace run, everything else asks.
 * - bypassPermissions: nothing asks (unattended runs only).
 */
export type PermissionPolicy = 'follow-dsh' | 'ask' | 'acceptEdits' | 'bypassPermissions'

/** Configured policies that pin the decision mode instead of following DSH. */
const FIXED_ACCESS: Record<PermissionPolicy, DecisionMode | undefined> = {
  'follow-dsh': undefined,
  ask: 'ask',
  acceptEdits: 'workspace-write',
  bypassPermissions: 'danger-full-access',
}

/** Live policy inputs, read at each prompt so a mode switch mid-turn applies at once. */
export interface PermissionContext {
  readonly cwd: string
  /** Fixed mode from configuration, or the DSH access mode when following DSH. */
  accessMode(): DecisionMode
  approvalPolicy(): 'ask' | 'never'
}

/** Live access mode and approval policy of one session under a configured policy. */
export function permissionContext(
  host: HostServices,
  session: HostSession,
  cwd: string,
  policy: PermissionPolicy,
): PermissionContext {
  const fixed = FIXED_ACCESS[policy]
  return {
    cwd,
    accessMode: () => fixed ?? accessModeOf(session) ?? 'workspace-write',
    approvalPolicy: () => approvalPolicy(host, session),
  }
}

/** Labels of the approval question; they double as answer values. */
export const APPROVAL_LABELS = { once: '允许一次', always: '本会话始终允许', reject: '拒绝' } as const

/** Map a DSH question answer to a decision. Free text is a rejection with feedback. */
export function decisionFromAnswer(selected: readonly string[], custom: string | undefined): ApprovalDecision {
  const choice = selected[0]
  if (choice === APPROVAL_LABELS.once) return { kind: 'once' }
  if (choice === APPROVAL_LABELS.always) return { kind: 'always' }
  const feedback = custom?.trim()
  return feedback === undefined || feedback.length === 0 ? { kind: 'reject' } : { kind: 'reject', feedback }
}

/** Answer text for one question: selected labels, then any free text. */
export function answerText(selected: readonly string[], custom: string | undefined): string {
  const parts = [...selected]
  const text = custom?.trim()
  if (text !== undefined && text.length > 0) parts.push(text)
  return parts.length === 0 ? '(skipped)' : parts.join(', ')
}

/**
 * Reach the user through the DSH question card; fall back to the approval panel
 * where no question answerer exists.
 * @param subject - agent name shown on the cards.
 */
export function createPrompter(
  host: HostServices,
  agent: HostAgent | undefined,
  turnSignal: AbortSignal,
  subject: string,
): Prompter {
  const questions = host.userQuestions
  const approval = host.approval
  return {
    approve: async ({ heading, detail, alwaysRules, signal }) => {
      const combined = AbortSignal.any([signal, turnSignal])
      if (agent === undefined) return { kind: 'unavailable' }
      try {
        const answer = await questions.ask({
          agent,
          signal: combined,
          questions: [{
            id: 'permission',
            question: heading,
            detail,
            header: subject,
            options: [
              { label: APPROVAL_LABELS.once },
              { label: APPROVAL_LABELS.always, description: alwaysRules.join('\n') },
              { label: APPROVAL_LABELS.reject },
            ],
            intent: {
              kind: 'approval',
              approve: APPROVAL_LABELS.once,
              reject: APPROVAL_LABELS.reject,
              always: APPROVAL_LABELS.always,
              subject: { name: subject },
            },
          }],
        })
        const item = answer.answers[0]
        return decisionFromAnswer(item?.selected ?? [], item?.custom)
      } catch (error) {
        const code = (error as { readonly code?: unknown } | null)?.code
        if (combined.aborted || code === 'ASK_ABORTED' || code === 'ASK_CANCELLED') return { kind: 'cancelled' }
        // No question answerer (headless) or a UI without approval cards: ask the approval service.
        const outcome = await approval.request({ agent, toolName: subject, reason: `${heading}\n${detail}`, signal: combined })
        if (outcome === 'allowed-once') return { kind: 'once' }
        return outcome === 'rejected' ? { kind: 'reject' } : { kind: outcome }
      }
    },
    ask: async (items, signal) => {
      if (agent === undefined) return 'unavailable'
      const combined = AbortSignal.any([signal, turnSignal])
      try {
        const answer = await questions.ask({
          agent,
          signal: combined,
          questions: items.map((item, index) => ({
            id: `q${index}`,
            question: item.question,
            ...(item.header === undefined ? {} : { header: item.header }),
            ...(item.options === undefined ? {} : {
              options: item.options.map(option => ({
                label: option.label,
                ...(option.description === undefined ? {} : { description: option.description }),
              })),
            }),
            ...(item.multiSelect === undefined ? {} : { multiSelect: item.multiSelect }),
          })),
        })
        const answers: Record<string, string> = {}
        items.forEach((item, index) => {
          const reply = answer.answers.find(candidate => candidate.id === `q${index}`)
          answers[item.question] = answerText(reply?.selected ?? [], reply?.custom)
        })
        return answers
      } catch {
        return combined.aborted ? 'cancelled' : 'unavailable'
      }
    },
  }
}

/**
 * Call `onSteer` when the user sends a message for the next step of this agent
 * while its turn runs. Harness-injected context does not interrupt.
 * @returns the disposer.
 */
export function watchSteering(ctx: Context, agent: HostAgent | undefined, onSteer: () => void): () => void {
  if (agent === undefined) return () => {}
  const on = (ctx as unknown as { on: HostOn }).on.bind(ctx)
  return on('agent/inbox/inserted', ({ agent: target, message }) => {
    if (target !== agent) return
    if (message.source?.kind !== undefined && message.source.kind !== 'user') return
    if (!(agent.inbox?.nextStep ?? []).some(pending => pending.id === message.id)) return
    onSteer()
  })
}

/** Session-backed record sink, or a no-op one when the host record API is unavailable. */
export async function activitySink(ctx: Context, session: HostSession): Promise<RecordSink> {
  try {
    return await ActivityLog.open(session)
  } catch (error) {
    // Cards are presentation only: the agent still runs, without its timeline.
    ctx.logger('agents-plugin-dsh').warn('activity cards disabled: %s', error instanceof Error ? error.message : String(error))
    return NULL_SINK
  }
}

/** The reply of a turn the user interrupted by sending a new message. */
export const STEERED_ANSWER = '收到新消息，已暂停当前工作，接下来处理它。'
