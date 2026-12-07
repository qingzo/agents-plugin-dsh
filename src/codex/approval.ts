/**
 * Answer Codex App Server requests (approvals, questions) through DSH.
 *
 * Codex enforces the sandbox itself; it asks only when an action needs more than
 * the sandbox allows. The composer's access mode picks the sandbox for each turn
 * ({@link codexSandbox}) and is read again at each request, so a mode switch
 * mid-turn applies to pending asks at once.
 */

import { dirname } from 'node:path'
import { insideWorkspace } from '../claude/approval.ts'
import type { ApprovalDecision, DecisionMode, PermissionContext, Prompter } from '../interaction.ts'
import { displayCommand } from './present.ts'

type Item = Record<string, unknown>

/** Sandbox and approval policy Codex applies for one DSH access mode. */
export function codexSandbox(mode: DecisionMode, policy: 'ask' | 'never'): {
  readonly sandbox: 'read-only' | 'workspace-write' | 'danger-full-access'
  readonly approvalPolicy: 'untrusted' | 'on-request' | 'never'
} {
  switch (mode) {
    case 'read-only':
      return { sandbox: 'read-only', approvalPolicy: policy === 'never' ? 'never' : 'on-request' }
    case 'workspace-write':
      return { sandbox: 'workspace-write', approvalPolicy: policy === 'never' ? 'never' : 'on-request' }
    case 'ask':
      return { sandbox: 'workspace-write', approvalPolicy: policy === 'never' ? 'never' : 'untrusted' }
    case 'danger-full-access':
      return { sandbox: 'danger-full-access', approvalPolicy: 'never' }
  }
}

/** Grant rule strings for "always allow" (recorded per DSH session). */
export function commandRule(command: string): string {
  return `Shell(${command})`
}

export function editRule(path: string): string {
  return `Edit(${path})`
}

/** Paths a file-change item touches. */
function changePaths(item: Item | undefined): string[] {
  const changes = Array.isArray(item?.changes) ? item.changes as Item[] : []
  return [...new Set(changes.map(change => String(change.path)))]
}

/** The edit rule granted when the user always allows an edit: its directory (or the requested root). */
function editGrant(paths: readonly string[], grantRoot: string | undefined): string {
  if (grantRoot !== undefined) return editRule(grantRoot)
  const first = paths[0]
  return editRule(first === undefined ? '*' : paths.length === 1 ? dirname(first) : '*')
}

/** True when a recorded edit rule covers every path. */
function editGranted(grants: ReadonlySet<string>, paths: readonly string[]): boolean {
  if (grants.has(editRule('*'))) return paths.length > 0
  return paths.length > 0 && paths.every(path => [...grants].some((rule) => {
    const match = /^Edit\((.*)\)$/s.exec(rule)
    return match !== null && insideWorkspace(match[1] as string, path)
  }))
}

/** Everything the request handler reads. */
export interface CodexRequestContext {
  readonly prompter: Prompter
  readonly permissions: PermissionContext
  /** Look up a started item by id (to show the change being approved). */
  item(id: string): Item | undefined
  /** Grant rules recorded earlier in this DSH session. */
  readonly grants: Set<string>
  /** Persist new grant rules. */
  grant(rules: readonly string[]): void
  /** Items the user did not approve; their cards settle as denied. */
  readonly denied: Set<string>
  /** Tell the running turn what the user said when rejecting (a decline carries no message). */
  steer(text: string): void
}

function decline(denied: Set<string>, itemId: unknown): { decision: 'decline' } {
  if (typeof itemId === 'string') denied.add(itemId)
  return { decision: 'decline' }
}

/** Decline, and pass the user's rejection text to the turn when there is one. */
function rejected(context: CodexRequestContext, answer: ApprovalDecision, itemId: unknown): { decision: 'decline' } {
  if (answer.kind === 'reject' && answer.feedback !== undefined) {
    context.steer(`The user rejected that action and said: ${answer.feedback}`)
  }
  return decline(context.denied, itemId)
}

async function approveDecision(
  context: CodexRequestContext,
  heading: string,
  detail: string,
  rules: readonly string[],
  signal: AbortSignal,
): Promise<ApprovalDecision> {
  try {
    return await context.prompter.approve({ heading, detail, alwaysRules: rules, signal })
  } catch {
    return { kind: 'unavailable' }
  }
}

/**
 * Handle one server-initiated request.
 * @returns the JSON-RPC result for the request.
 */
export async function handleCodexRequest(
  context: CodexRequestContext,
  method: string,
  params: Record<string, unknown>,
  signal: AbortSignal,
): Promise<unknown> {
  const mode = context.permissions.accessMode()
  const policy = context.permissions.approvalPolicy()
  switch (method) {
    case 'item/commandExecution/requestApproval': {
      const command = displayCommand(typeof params.command === 'string' ? params.command : '')
      if (mode === 'danger-full-access') return { decision: 'accept' }
      if (policy === 'never') return decline(context.denied, params.itemId)
      const rule = commandRule(command)
      if (context.grants.has(rule)) return { decision: 'accept' }
      const reason = typeof params.reason === 'string' && params.reason.length > 0 ? params.reason : undefined
      const answer = await approveDecision(context, reason ?? 'Codex 想运行一条命令', `$ ${command}`, [rule], signal)
      return commandDecision(context, answer, rule, params.itemId)
    }
    case 'item/fileChange/requestApproval': {
      const paths = changePaths(context.item(String(params.itemId)))
      const grantRoot = typeof params.grantRoot === 'string' ? params.grantRoot : undefined
      if (mode === 'read-only') return decline(context.denied, params.itemId)
      if (mode === 'danger-full-access') return { decision: 'accept' }
      if (mode === 'workspace-write' && paths.length > 0 && paths.every(path => insideWorkspace(context.permissions.cwd, path))) {
        return { decision: 'accept' }
      }
      if (policy === 'never') return decline(context.denied, params.itemId)
      if (editGranted(context.grants, paths)) return { decision: 'accept' }
      const rule = editGrant(paths, grantRoot)
      const reason = typeof params.reason === 'string' && params.reason.length > 0 ? params.reason : 'Codex 想修改文件'
      const answer = await approveDecision(context, reason, paths.join('\n') || (grantRoot ?? ''), [rule], signal)
      switch (answer.kind) {
        case 'once': return { decision: 'accept' }
        case 'always':
          context.grant([rule])
          return { decision: 'acceptForSession' }
        case 'cancelled':
          if (typeof params.itemId === 'string') context.denied.add(params.itemId)
          return { decision: 'cancel' }
        default: return rejected(context, answer, params.itemId)
      }
    }
    case 'item/permissions/requestApproval': {
      if (mode === 'danger-full-access') return { permissions: params.permissions, scope: 'turn' }
      if (policy === 'never') return { permissions: {}, scope: 'turn' }
      const reason = typeof params.reason === 'string' && params.reason.length > 0 ? params.reason : 'Codex 请求额外权限'
      const answer = await approveDecision(context, reason, JSON.stringify(params.permissions, null, 2), ['本会话内的同类权限'], signal)
      if (answer.kind === 'once') return { permissions: params.permissions, scope: 'turn' }
      if (answer.kind === 'always') return { permissions: params.permissions, scope: 'session' }
      return { permissions: {}, scope: 'turn' }
    }
    case 'item/tool/requestUserInput': {
      const questions = Array.isArray(params.questions) ? params.questions as Item[] : []
      const answers = await context.prompter.ask(questions.map(question => ({
        question: String(question.question ?? ''),
        ...(typeof question.header === 'string' ? { header: question.header } : {}),
        ...(Array.isArray(question.options) ? {
          options: (question.options as Item[]).map(option => ({
            label: String(option.label ?? ''),
            ...(typeof option.description === 'string' ? { description: option.description } : {}),
          })),
        } : {}),
      })), signal).catch(() => 'unavailable' as const)
      if (typeof answers === 'string') return { answers: {} }
      return {
        answers: Object.fromEntries(questions.map(question => [
          String(question.id),
          { answers: [answers[String(question.question ?? '')] ?? ''] },
        ])),
      }
    }
    case 'mcpServer/elicitation/request':
      return { action: 'decline', content: null, _meta: null }
    case 'applyPatchApproval':
    case 'execCommandApproval':
      return { decision: 'denied' }
    default:
      throw new Error(`unsupported request ${method}`)
  }
}

function commandDecision(
  context: CodexRequestContext,
  answer: ApprovalDecision,
  rule: string,
  itemId: unknown,
): unknown {
  switch (answer.kind) {
    case 'once':
      return { decision: 'accept' }
    case 'always':
      context.grant([rule])
      return { decision: 'acceptForSession' }
    case 'cancelled':
      if (typeof itemId === 'string') context.denied.add(itemId)
      return { decision: 'cancel' }
    default:
      return rejected(context, answer, itemId)
  }
}
