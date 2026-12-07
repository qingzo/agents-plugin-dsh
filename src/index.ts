/**
 * External DSH plugin that runs native coding agents as model routes. The agent
 * owns its tool loop; tool activity becomes Chat cards and permission prompts
 * become DSH approvals.
 */

import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type {} from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-subprocess'
import { CLAUDE_AGENT_PROVIDER, ClaudeAgentAdapter, type PermissionPolicy } from './claude/adapter.ts'
import { CODEX_AGENT_PROVIDER, CodexAgentAdapter } from './codex/adapter.ts'
import type { HostServices } from './host.ts'
import { DEFAULT_CLIP_LIMITS } from './records.ts'

export const name = 'agents-plugin-dsh'
export const inject = ['llm', 'subprocess', 'sessions', 'agents', 'approval', 'userQuestions', 'attachments']

/** Deployment configuration for the native Codex route. */
export interface CodexConfig {
  /** Register the Codex route. */
  enabled?: boolean
  /** Bare command or absolute path of the Codex CLI. */
  executable?: string
  /** Extra child environment entries. */
  env?: Record<string, string>
  /** Model ids offered in the model picker; empty lists what the signed-in Codex account offers. */
  models?: string[]
  /** Same values as the Claude permissionMode. */
  permissionMode?: PermissionPolicy
}

/** Deployment configuration: Claude Code fields at the top level, Codex under `codex`. */
export interface Config {
  /** Register the Claude Code route. */
  claudeEnabled?: boolean
  /** Native Codex route. */
  codex?: CodexConfig
  /** Bare command or absolute path of the Claude Code CLI. */
  executable?: string
  /** Relay base URL; empty falls back to the environment, then ~/.claude/settings.json. */
  baseUrl?: string
  /** Relay bearer token; empty falls back like baseUrl. */
  authToken?: string
  /** Relay x-api-key; used when authToken is empty. */
  apiKey?: string
  /** Extra child environment entries. */
  env?: Record<string, string>
  /** Model ids offered in the model picker. */
  models?: string[]
  /**
   * follow-dsh: the composer's access mode decides; ask: every permission asks;
   * acceptEdits: workspace edits run, the rest asks; bypassPermissions: nothing asks.
   */
  permissionMode?: PermissionPolicy
  /** Permission rules allowed without asking, in Claude Code form (`Bash(npm test:*)`). */
  allowedTools?: string[]
  /** Load user, project and local Claude settings (CLAUDE.md, hooks, MCP servers). */
  nativeSettings?: boolean
  /** Milliseconds one agent turn may run before it is stopped. */
  turnTimeoutMs?: number
  /** Grace between managed subprocess termination tiers. */
  disposeGraceMs?: number
  /** Maximum CLI stderr bytes retained for a failure diagnostic. */
  stderrMaxBytes?: number
  /** Maximum characters of one tool output kept in the session log. */
  outputMaxChars?: number
  /** Context window declared to DSH, in tokens. DSH history holds only final answers; Claude Code manages its own context. */
  contextWindow?: number
}

const CodexConfig: z<CodexConfig> = z.object({
  enabled: z.boolean().default(true),
  executable: z.string().default('codex'),
  env: z.dict(z.string()).default({}),
  models: z.array(z.string()).default([]),
  permissionMode: z.union(['follow-dsh', 'ask', 'acceptEdits', 'bypassPermissions']).default('follow-dsh'),
})

export const Config: z<Config> = z.object({
  claudeEnabled: z.boolean().default(true),
  codex: CodexConfig.default({}),
  executable: z.string().default('claude'),
  baseUrl: z.string().default(''),
  authToken: z.string().role('secret').default(''),
  apiKey: z.string().role('secret').default(''),
  env: z.dict(z.string()).default({}),
  models: z.array(z.string()).default(['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5']),
  permissionMode: z.union(['follow-dsh', 'ask', 'acceptEdits', 'bypassPermissions']).default('follow-dsh'),
  allowedTools: z.array(z.string()).default([]),
  nativeSettings: z.boolean().default(true),
  turnTimeoutMs: z.number().default(60 * 60_000),
  disposeGraceMs: z.number().default(3_000),
  stderrMaxBytes: z.number().default(16_384),
  outputMaxChars: z.number().default(DEFAULT_CLIP_LIMITS.outputChars),
  contextWindow: z.number().default(1_000_000),
})

function positive(value: number, field: string): number {
  if (!Number.isFinite(value) || value <= 0) throw new Error(`agents-plugin-dsh: ${field} must be positive and finite`)
  return value
}

export function apply(ctx: Context, config: Config): void {
  const resolved = config as Required<Config>
  const host = ctx as unknown as HostServices
  const limits = { ...DEFAULT_CLIP_LIMITS, outputChars: positive(resolved.outputMaxChars, 'outputMaxChars') }
  const shared = {
    turnTimeoutMs: positive(resolved.turnTimeoutMs, 'turnTimeoutMs'),
    disposeGraceMs: positive(resolved.disposeGraceMs, 'disposeGraceMs'),
    stderrMaxBytes: positive(resolved.stderrMaxBytes, 'stderrMaxBytes'),
    contextWindow: positive(resolved.contextWindow, 'contextWindow'),
    limits,
  }
  if (resolved.claudeEnabled) applyClaude(ctx, host, resolved, shared)
  const codex = resolved.codex as Required<CodexConfig>
  if (codex.enabled) {
    if (codex.executable.trim().length === 0) throw new Error('agents-plugin-dsh: codex.executable must be non-empty')
    for (const key of Object.keys(codex.env)) {
      if (key.toUpperCase() === 'CODEX_INTERNAL_ORIGINATOR_OVERRIDE') {
        throw new Error(`agents-plugin-dsh: codex.env.${key} is reserved for the plugin client identity`)
      }
    }
    const adapter = new CodexAgentAdapter(ctx, host, {
      ...shared,
      executable: codex.executable,
      env: codex.env,
      models: codex.models.map(id => id.trim()).filter(id => id.length > 0),
      permissionMode: codex.permissionMode,
    })
    ctx.llm.registerAdapter([CODEX_AGENT_PROVIDER], adapter)
    ctx.effect(() => () => adapter.dispose(), 'agents-plugin-dsh: stop active Codex turns')
  }
}

function applyClaude(
  ctx: Context,
  host: HostServices,
  resolved: Required<Config>,
  shared: {
    readonly turnTimeoutMs: number
    readonly disposeGraceMs: number
    readonly stderrMaxBytes: number
    readonly contextWindow: number
    readonly limits: typeof DEFAULT_CLIP_LIMITS
  },
): void {
  const models = resolved.models.map(id => id.trim()).filter(id => id.length > 0)
  if (models.length === 0) throw new Error('agents-plugin-dsh: models must list at least one model id')
  const adapter = new ClaudeAgentAdapter(ctx, host, {
    executable: resolved.executable,
    baseUrl: resolved.baseUrl,
    authToken: resolved.authToken,
    apiKey: resolved.apiKey,
    env: resolved.env,
    discovery: false,
    models,
    permissionMode: resolved.permissionMode,
    allowedTools: resolved.allowedTools.map(rule => rule.trim()).filter(rule => rule.length > 0),
    nativeSettings: resolved.nativeSettings,
    ...shared,
  })
  ctx.llm.registerAdapter([CLAUDE_AGENT_PROVIDER], adapter)
  ctx.effect(() => () => adapter.dispose(), 'agents-plugin-dsh: stop active Claude Code turns')
}

export { CLAUDE_AGENT_PROVIDER, CODEX_AGENT_PROVIDER, ClaudeAgentAdapter, CodexAgentAdapter }
