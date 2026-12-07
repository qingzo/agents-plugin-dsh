/**
 * Claude Code permission prompts and questions, decided by DSH.
 *
 * The DSH composer's access mode governs the agent: read-only refuses file
 * changes, workspace-write lets edits inside the workspace through and asks for
 * everything else, full access asks for nothing. Anything left is asked through
 * the DSH question card with once / always-for-this-session / reject.
 */

import { isAbsolute, relative, resolve } from 'node:path'
import type { CanUseTool, PermissionResult, PermissionUpdate } from '@anthropic-ai/claude-agent-sdk'
import type { ApprovalDecision, AgentQuestion, PermissionContext, Prompter, DecisionMode } from '../interaction.ts'

export {
  APPROVAL_LABELS,
  answerText,
  decisionFromAnswer,
  type ApprovalDecision,
  type ApprovalPrompt,
  type DecisionMode,
  type PermissionContext,
  type Prompter,
} from '../interaction.ts'

/** One AskUserQuestion item in the Claude Code tool shape. */
export type ClaudeQuestion = AgentQuestion

/** Tools that change files; the access mode decides them without asking. */
const EDIT_TOOLS = new Set(['Edit', 'MultiEdit', 'Write', 'NotebookEdit'])

function stringField(input: Record<string, unknown>, key: string): string | undefined {
  const value = input[key]
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

function clipLine(text: string, max = 400): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text
}

function targetPath(input: Record<string, unknown>): string | undefined {
  return stringField(input, 'file_path') ?? stringField(input, 'notebook_path') ?? stringField(input, 'path')
}

/** True when `path` resolves inside `root`. */
export function insideWorkspace(root: string, path: string): boolean {
  const relation = relative(resolve(root), resolve(root, path))
  return relation === '' || (!relation.startsWith('..') && !isAbsolute(relation))
}

/**
 * The prompt heading and detail. Prefers the CLI's own prompt sentence, then a
 * tool-specific summary.
 */
export function approvalReason(
  toolName: string,
  input: Record<string, unknown>,
  options: {
    readonly title?: string | undefined
    readonly displayName?: string | undefined
    readonly decisionReason?: string | undefined
  },
): string {
  const command = stringField(input, 'command')
  const path = targetPath(input)
  const url = stringField(input, 'url')
  const target = command !== undefined ? `$ ${clipLine(command)}` : path ?? url
  const heading = options.title !== undefined && options.title.length > 0
    ? options.title
    : stringField(input, 'description') ?? `Claude Code · ${options.displayName ?? toolName}`
  const lines = [heading]
  if (target !== undefined && !heading.includes(target)) lines.push(target)
  if (options.decisionReason !== undefined && options.decisionReason.length > 0) lines.push(options.decisionReason)
  return lines.join('\n')
}

/** `Tool(content)` permission-rule strings, the form `allowedTools` accepts. */
export function ruleString(rule: { readonly toolName: string; readonly ruleContent?: string }): string {
  return rule.ruleContent === undefined || rule.ruleContent.length === 0 ? rule.toolName : `${rule.toolName}(${rule.ruleContent})`
}

/**
 * The rules an "always allow" answer grants: the CLI's own suggestion when it
 * offers one, else the narrowest rule that covers this exact call.
 */
export function alwaysRules(
  toolName: string,
  input: Record<string, unknown>,
  suggestions: readonly PermissionUpdate[] | undefined,
): string[] {
  const suggested = (suggestions ?? []).flatMap(update => update.type === 'addRules' && update.behavior === 'allow'
    ? update.rules.map(ruleString)
    : [])
  if (suggested.length > 0) return [...new Set(suggested)]
  const command = stringField(input, 'command')
  if ((toolName === 'Bash' || toolName === 'PowerShell') && command !== undefined) return [`${toolName}(${command})`]
  return [toolName]
}

/** Parse `Tool(content)` back into a CLI permission rule. */
function parseRule(rule: string): { toolName: string; ruleContent?: string } {
  const match = /^([^()]+)\((.*)\)$/s.exec(rule)
  return match === null ? { toolName: rule } : { toolName: match[1] as string, ruleContent: match[2] as string }
}

/** What happens to one permission request before anyone is asked. */
export function preDecision(
  toolName: string,
  input: Record<string, unknown>,
  context: { readonly cwd: string; readonly mode: DecisionMode; readonly policy: 'ask' | 'never' },
): 'allow' | 'deny-read-only' | 'deny-policy' | 'ask' {
  const path = targetPath(input)
  if (EDIT_TOOLS.has(toolName)) {
    if (context.mode === 'read-only') return 'deny-read-only'
    if (context.mode === 'danger-full-access') return 'allow'
    if (context.mode === 'workspace-write' && path !== undefined && insideWorkspace(context.cwd, path)) return 'allow'
  } else if (context.mode === 'danger-full-access') {
    return 'allow'
  }
  return context.policy === 'never' ? 'deny-policy' : 'ask'
}

function deny(message: string, toolUseID: string, interrupt = false): PermissionResult {
  return { behavior: 'deny', message, toolUseID, ...(interrupt ? { interrupt: true } : {}) }
}

/**
 * Build the SDK `canUseTool` callback.
 * @param prompter - reaches the user through DSH.
 * @param context - live access mode and approval policy.
 * @param denied - receives tool_use ids that did not run, so their cards settle as `denied`.
 * @param onGrant - persists rules granted with "always allow".
 */
export function createCanUseTool(
  prompter: Prompter,
  context: PermissionContext,
  denied: Set<string>,
  onGrant: (rules: readonly string[]) => void,
): CanUseTool {
  return async (toolName, input, options) => {
    const toolUseID = options.toolUseID
    if (toolName === 'AskUserQuestion') {
      const questions = Array.isArray(input.questions) ? input.questions as ClaudeQuestion[] : []
      const answers = await prompter.ask(questions, options.signal).catch(() => 'unavailable' as const)
      if (answers === 'cancelled') return deny('The user dismissed the question.', toolUseID, true)
      if (answers === 'unavailable') {
        return deny('Nobody is available to answer questions here; make a reasonable choice and state it.', toolUseID)
      }
      return { behavior: 'allow', updatedInput: { ...input, answers }, toolUseID }
    }

    const decision = preDecision(toolName, input, {
      cwd: context.cwd,
      mode: context.accessMode(),
      policy: context.approvalPolicy(),
    })
    switch (decision) {
      case 'allow':
        return { behavior: 'allow', updatedInput: input, toolUseID }
      case 'deny-read-only':
        denied.add(toolUseID)
        return deny('DeepSeek Harness is in read-only access mode, so files cannot be changed. Describe the change instead.', toolUseID)
      case 'deny-policy':
        denied.add(toolUseID)
        return deny('DeepSeek Harness approval policy rejects actions that need permission in this session.', toolUseID)
      case 'ask':
        break
    }

    const rules = alwaysRules(toolName, input, options.suggestions)
    const reason = approvalReason(toolName, input, options)
    const [heading, ...rest] = reason.split('\n')
    let answer: ApprovalDecision
    try {
      answer = await prompter.approve({
        heading: heading ?? toolName,
        detail: rest.length > 0 ? rest.join('\n') : (heading ?? toolName),
        alwaysRules: rules,
        signal: options.signal,
      })
    } catch {
      answer = { kind: 'unavailable' }
    }
    switch (answer.kind) {
      case 'once':
        return { behavior: 'allow', updatedInput: input, toolUseID }
      case 'always':
        onGrant(rules)
        return {
          behavior: 'allow',
          updatedInput: input,
          updatedPermissions: [{ type: 'addRules', rules: rules.map(parseRule), behavior: 'allow', destination: 'session' }],
          toolUseID,
        }
      case 'reject':
        denied.add(toolUseID)
        return deny(
          answer.feedback === undefined
            ? 'The user rejected this action in DeepSeek Harness.'
            : `The user rejected this action and said: ${answer.feedback}`,
          toolUseID,
        )
      case 'cancelled':
        denied.add(toolUseID)
        return deny('The approval was cancelled; the turn is stopping.', toolUseID, true)
      case 'unavailable':
        denied.add(toolUseID)
        return deny(
          'No approver is available in DeepSeek Harness (for example a headless run), so this action was not run.',
          toolUseID,
        )
    }
  }
}
