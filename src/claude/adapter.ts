/**
 * Native Claude Code route: one DSH model step runs one complete Claude Code
 * turn with its own tools, approvals bridged to DSH, and its tool activity
 * recorded as Chat cards. The DSH assistant message carries only the final answer.
 */

import { existsSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { dirname, extname, join } from 'node:path'
import {
  LlmAdapter,
  LlmError,
  ReasoningEffortId,
  resolveRetryPolicy,
  type GenerateOptions,
  type LlmModelInfo,
  type LlmProviderInfo,
  type LlmResolvedModelInfo,
  type ResolvedRetryPolicy,
  type StreamChunk,
  type TokenUsage,
} from '@deepseek-ai/dsh-llm'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-subprocess'
import { query, type EffortLevel, type Options, type SDKMessage, type SDKUserMessage } from '@anthropic-ai/claude-agent-sdk'
import type { HostAgent, HostImageRef, HostServices, HostSession } from '../host.ts'
import {
  STEERED_ANSWER,
  activitySink,
  createPrompter,
  permissionContext,
  watchSteering,
  type PermissionPolicy,
} from '../interaction.ts'
import { ActivityRecorder } from '../recorder.ts'
import type { ClipLimits } from '../records.ts'
import { createCanUseTool } from './approval.ts'
import { composePrompt, renderAuxiliary, replayEnvelope, replayKey, turnInput, type TurnInput } from './history.ts'
import { assertRelayConfig, relayEnvironment, resolveRelay, type RelayConfig, type RelaySettings } from './relay.ts'
import { readUserSettingsEnv } from './settings.ts'
import { createSubprocessSpawner, type DshSpawner } from './spawn.ts'
import { ClaudeRunTranslator, toTokenUsage, type RunOutcome } from './translate.ts'

/** Provider route registered in the DSH model catalog. */
export const CLAUDE_AGENT_PROVIDER = 'claude-code-agent'

/** Identity declared in the CLI's User-Agent. */
export const CLIENT_APP = 'agents-plugin-dsh/0.1.0'

export type { PermissionPolicy } from '../interaction.ts'

/** Per-turn host state shared by one or two run attempts. */
interface TurnContext {
  readonly session: HostSession
  readonly cwd: string
  readonly relay: RelaySettings
  readonly agent: HostAgent | undefined
  readonly recorder: ActivityRecorder
}

export interface ClaudeAgentConfig extends RelayConfig {
  readonly executable: string
  readonly models: readonly string[]
  readonly permissionMode: PermissionPolicy
  /** Permission rules allowed without asking, in Claude Code form (`Bash(npm test:*)`, `WebFetch`). */
  readonly allowedTools: readonly string[]
  /** Context window DSH sees for this route; Claude Code compacts its own context, so it only gates DSH history. */
  readonly contextWindow: number
  /** Load the user's, project's and local Claude settings (CLAUDE.md, hooks, MCP servers). */
  readonly nativeSettings: boolean
  readonly turnTimeoutMs: number
  readonly disposeGraceMs: number
  readonly stderrMaxBytes: number
  readonly limits: ClipLimits
}

/**
 * A native agent step changes files and runs commands, so the harness must never
 * re-run it on a transient failure: a retry would repeat every side effect.
 */
const NO_RETRY: ResolvedRetryPolicy = resolveRetryPolicy({ mode: 'normal', maxRetries: 0 }, 'agents-plugin-dsh retryPolicy')

/**
 * Effort levels offered in the DSH selector. No default is declared: with no
 * pick, DSH sends none and Claude Code keeps the user's own effort setting.
 * Claude Code lowers a level the selected model does not support.
 */
const CLAUDE_EFFORTS: readonly EffortLevel[] = ['low', 'medium', 'high', 'xhigh', 'max']

/** The SDK effort for a DSH selection, or undefined to leave Claude Code's own setting. */
export function claudeEffort(selected: string | undefined): EffortLevel | undefined {
  return CLAUDE_EFFORTS.find(level => level === selected)
}

/** Error text the CLI produces when a stored session cannot be resumed. */
const RESUME_FAILURE = /no conversation found|session .*not found|could not (find|resume)/i

/**
 * On Windows the SDK spawns the exact path it is given and does not resolve a
 * `.cmd`/`.ps1` shim. The npm package ships a native executable next to it.
 */
export function nativeClaudePath(path: string): string {
  if (process.platform !== 'win32') return path
  const extension = extname(path).toLowerCase()
  if (extension !== '.cmd' && extension !== '.bat' && extension !== '.ps1') return path
  const candidate = join(dirname(path), 'node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe')
  return existsSync(candidate) ? candidate : path
}

function classify(error: unknown, signal: AbortSignal | undefined): LlmError {
  if (error instanceof LlmError) return error
  if (signal?.aborted) return new LlmError('agents-plugin-dsh: Claude Code turn aborted', 'ABORTED')
  const message = error instanceof Error ? error.message : String(error)
  if (/authentication|invalid api key|\b401\b|\b403\b/i.test(message)) {
    return new LlmError(`agents-plugin-dsh: the relay rejected the credential. ${message}`, 'AUTH')
  }
  if (/\b404\b|model_not_found|model.*(not exist|not found)/i.test(message)) {
    return new LlmError(`agents-plugin-dsh: the relay does not serve this model. ${message}`, 'UNKNOWN_MODEL')
  }
  return new LlmError(`agents-plugin-dsh: Claude Code failed: ${message}`, 'UNKNOWN')
}

function* textChunks(text: string, usage: TokenUsage | undefined): Generator<StreamChunk> {
  yield { type: 'block-start', index: 0, blockType: 'text' }
  yield { type: 'text-delta', index: 0, text }
  yield { type: 'block-end', index: 0, block: { type: 'text', text } }
  if (usage !== undefined) yield { type: 'usage', usage }
}

export class ClaudeAgentAdapter extends LlmAdapter {
  private readonly settingsEnv: Promise<Record<string, string>>
  private readonly active = new Set<AbortController>()

  constructor(
    private readonly ctx: Context,
    private readonly host: HostServices,
    private readonly config: ClaudeAgentConfig,
  ) {
    super()
    this.settingsEnv = readUserSettingsEnv()
  }

  override providerInfo(provider: string): LlmProviderInfo {
    return { id: provider, name: 'Claude Code Agent (local)' }
  }

  override providerRetryPolicy(_provider: string): ResolvedRetryPolicy {
    return NO_RETRY
  }

  override async listModels(provider: string): Promise<readonly LlmModelInfo[]> {
    return this.config.models.map(id => this.modelInfo(provider, id))
  }

  override async resolveModel(provider: string, modelId: string): Promise<LlmResolvedModelInfo> {
    return this.modelInfo(provider, modelId)
  }

  private modelInfo(provider: string, id: string): LlmResolvedModelInfo {
    return {
      provider,
      id,
      name: id,
      inputModalities: ['text', 'image'],
      context: { contextWindow: this.config.contextWindow },
      reasoning: { efforts: CLAUDE_EFFORTS.map(level => ({ id: ReasoningEffortId(level), name: level })) },
    }
  }

  /** Prompt text plus the new message's images as Anthropic image blocks. */
  private async promptContent(input: TurnInput, signal: AbortSignal | undefined): Promise<SDKUserMessage['message']['content']> {
    const blocks: Array<Record<string, unknown>> = [{ type: 'text', text: composePrompt(input) }]
    for (const ref of input.images) {
      const stored = await this.host.attachments.readImage(ref as HostImageRef, signal)
      blocks.push({
        type: 'image',
        source: { type: 'base64', media_type: stored.ref.mediaType, data: Buffer.from(stored.data).toString('base64') },
      })
    }
    return blocks as unknown as SDKUserMessage['message']['content']
  }

  /**
   * Explicit plugin relay settings must win over `~/.claude/settings.json`, which the CLI
   * applies on top of its environment when native settings load. Flag settings outrank it.
   */
  private relayOverride(): Partial<Options> {
    if (!this.config.nativeSettings) return {}
    const env: Record<string, string> = {}
    if (this.config.baseUrl.trim().length > 0) env.ANTHROPIC_BASE_URL = this.config.baseUrl.trim().replace(/\/+$/, '')
    if (this.config.authToken.trim().length > 0) env.ANTHROPIC_AUTH_TOKEN = this.config.authToken.trim()
    else if (this.config.apiKey.trim().length > 0) env.ANTHROPIC_API_KEY = this.config.apiKey.trim()
    return Object.keys(env).length === 0 ? {} : { settings: { env } }
  }

  async dispose(): Promise<void> {
    for (const abort of [...this.active]) abort.abort(new Error('provider disposed'))
    this.active.clear()
  }

  override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    if (options.provider !== CLAUDE_AGENT_PROVIDER) {
      throw new LlmError(`agents-plugin-dsh: unexpected provider ${JSON.stringify(options.provider)}`, 'INVALID_CONFIG')
    }
    // Titles, compaction summaries and other helper requests share the route; they
    // must be plain text generations, never a tool-running agent turn.
    if (options.purpose !== undefined) {
      yield* this.auxiliary(options)
      return
    }
    yield* this.agentTurn(options)
  }

  private async *agentTurn(options: GenerateOptions): AsyncGenerator<StreamChunk> {
    const sessionId = options.sessionId === undefined ? undefined : String(options.sessionId)
    const session = sessionId === undefined ? undefined : this.host.sessions.get(sessionId)
    if (sessionId === undefined || session === undefined) {
      throw new LlmError('agents-plugin-dsh: the native agent route needs a live DSH session', 'INVALID_REQUEST')
    }
    const cwd = session.header.cwd
    if (cwd === undefined || cwd.length === 0) {
      throw new LlmError('agents-plugin-dsh: the DSH session has no working directory', 'INVALID_REQUEST')
    }
    const relay = await this.relay()
    assertRelayConfig(relay)
    const logger = this.ctx.logger('agents-plugin-dsh')
    const turn: TurnContext = {
      session,
      cwd,
      relay,
      agent: this.host.agents.get(sessionId),
      recorder: new ActivityRecorder(await activitySink(this.ctx, session), 'claude', randomUUID(), (error) => {
        logger.warn('activity record failed: %s', error instanceof Error ? error.message : String(error))
      }),
    }
    turn.recorder.recoverInterrupted()

    let input = turnInput(options.messages, CLAUDE_AGENT_PROVIDER, cwd, true, turn.recorder.sessions())
    let outcome: RunOutcome
    const recorder = turn.recorder
    try {
      try {
        outcome = await this.runTurn(options, turn, input)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        const retryable = input.resume !== undefined
          && !(error instanceof StartedError)
          && !options.signal?.aborted
          && RESUME_FAILURE.test(message)
        if (!retryable) throw error
        // The stored Claude session is gone (deleted, other machine): continue from DSH history instead.
        input = turnInput(options.messages, CLAUDE_AGENT_PROVIDER, cwd, false)
        outcome = await this.runTurn(options, turn, input)
      }
    } catch (error) {
      recorder.settleAll('interrupted')
      throw classify(error instanceof StartedError ? error.cause : error, options.signal)
    }
    recorder.settleAll('interrupted')

    if (outcome.error !== undefined) {
      throw classify(new Error(outcome.error), options.signal)
    }
    const answer = outcome.answer.length > 0 ? outcome.answer : 'Done.'
    yield* textChunks(answer, outcome.usage)
    yield {
      type: 'finish',
      reason: { kind: 'stop' },
      ...(outcome.sessionId === undefined
        ? {}
        : {
            replayState: replayEnvelope({
              kind: 'claude-code-agent',
              version: 1,
              claudeSessionId: outcome.sessionId,
              cwd,
              ...(outcome.assistantUuid === undefined ? {} : { assistantUuid: outcome.assistantUuid }),
              ...(outcome.steered === true ? { steered: true } : {}),
            }),
          }),
    }
  }

  /** Run one Claude Code turn to its result message. */
  private async runTurn(options: GenerateOptions, turn: TurnContext, input: TurnInput): Promise<RunOutcome> {
    const { cwd, recorder } = turn
    const abort = new AbortController()
    this.active.add(abort)
    const onAbort = (): void => abort.abort(options.signal?.reason)
    options.signal?.addEventListener('abort', onAbort, { once: true })
    const timer = setTimeout(() => abort.abort(new Error('agents-plugin-dsh: turn timeout')), this.config.turnTimeoutMs)
    timer.unref?.()

    const denied = new Set<string>()
    const translator = new ClaudeRunTranslator(recorder, denied, this.config.limits)
    let release: () => void = () => {}
    const finished = new Promise<void>(resolve => { release = resolve })

    let spawner: DshSpawner | undefined
    let stopWatching: () => void = () => {}
    try {
      const content = await this.promptContent(input, options.signal)
      // Streaming input keeps stdin open, which the permission control protocol needs.
      const prompt = (async function* (): AsyncGenerator<SDKUserMessage> {
        yield { type: 'user', message: { role: 'user', content }, parent_tool_use_id: null }
        await finished
      })()
      const executable = await this.resolveExecutable(options.signal)
      spawner = createSubprocessSpawner(this.ctx, options.signal, {
        graceMs: this.config.disposeGraceMs,
        stderrMaxBytes: this.config.stderrMaxBytes,
      })
      const bypass = this.config.permissionMode === 'bypassPermissions'
      // Bypass mode never consults canUseTool, so the callback is only installed when it can decide.
      const permission: Partial<Options> = bypass
        ? { permissionMode: 'bypassPermissions', allowDangerouslySkipPermissions: true }
        : {
            permissionMode: 'default',
            canUseTool: createCanUseTool(
              createPrompter(this.host, turn.agent, abort.signal, 'Claude Code'),
              permissionContext(this.host, turn.session, turn.cwd, this.config.permissionMode),
              denied,
              rules => recorder.grant(rules),
            ),
          }
      const allowedTools = [...new Set([...this.config.allowedTools, ...recorder.grants()])]
      const effort = claudeEffort(options.reasoningEffort)
      const q = query({
        prompt,
        options: {
          pathToClaudeCodeExecutable: executable,
          spawnClaudeCodeProcess: spawner.spawn,
          env: { ...process.env, ...relayEnvironment(turn.relay, CLIENT_APP) },
          ...this.relayOverride(),
          cwd,
          model: options.model,
          ...(effort === undefined ? {} : { effort }),
          systemPrompt: { type: 'preset', preset: 'claude_code' },
          tools: { type: 'preset', preset: 'claude_code' },
          settingSources: this.config.nativeSettings ? ['user', 'project', 'local'] : [],
          ...permission,
          ...(allowedTools.length === 0 ? {} : { allowedTools }),
          // Questions need someone to answer them; bypass mode is for unattended runs.
          ...(bypass ? { disallowedTools: ['AskUserQuestion'] } : {}),
          includePartialMessages: true,
          persistSession: true,
          ...(input.resume === undefined
            ? {}
            : {
                resume: input.resume.claudeSessionId,
                forkSession: true,
                ...(input.resume.assistantUuid === undefined ? {} : { resumeSessionAt: input.resume.assistantUuid }),
              }),
          abortController: abort,
        },
      })
      // Steering typed while the agent works interrupts this Claude turn; DSH then runs
      // the steering as its next step, which resumes the same Claude session.
      let steered = false
      stopWatching = watchSteering(this.ctx, turn.agent, () => {
        if (steered || translator.result !== undefined) return
        steered = true
        translator.interrupting()
        void q.interrupt().catch(() => {})
      })
      try {
        for await (const message of q as AsyncIterable<SDKMessage>) {
          // Recorded up front: a run the user stops never reaches the finish checkpoint.
          if (message.type === 'system' && message.subtype === 'init') {
            recorder.session(message.session_id, cwd, input.resume === undefined ? null : replayKey(input.resume), input.consumed)
          }
          translator.handle(message)
          if (message.type === 'result') release()
        }
      } catch (error) {
        if (steered) return { ...translator.partial(), answer: STEERED_ANSWER, error: undefined, steered: true }
        if (translator.result !== undefined) return translator.result
        throw translator.started ? new StartedError(error) : error
      }
      if (steered) return { ...translator.partial(), answer: STEERED_ANSWER, error: undefined, steered: true }
      const outcome = translator.result
      if (outcome === undefined) {
        const reason = abort.signal.aborted ? abort.signal.reason : new Error('Claude Code exited without a result')
        throw translator.started ? new StartedError(reason) : reason
      }
      return outcome
    } finally {
      stopWatching()
      release()
      clearTimeout(timer)
      options.signal?.removeEventListener('abort', onAbort)
      this.active.delete(abort)
      abort.abort()
      spawner?.terminate()
    }
  }

  /** A single-shot text generation without tools, for helper requests. */
  private async *auxiliary(options: GenerateOptions): AsyncGenerator<StreamChunk> {
    const relay = await this.relay()
    assertRelayConfig(relay)
    const { system, prompt } = renderAuxiliary(options.messages)
    const abort = new AbortController()
    const onAbort = (): void => abort.abort(options.signal?.reason)
    options.signal?.addEventListener('abort', onAbort, { once: true })
    let spawner: DshSpawner | undefined
    let answer = ''
    let usage: TokenUsage | undefined
    let failure: string | undefined
    try {
      const executable = await this.resolveExecutable(options.signal)
      spawner = createSubprocessSpawner(this.ctx, options.signal, {
        graceMs: this.config.disposeGraceMs,
        stderrMaxBytes: this.config.stderrMaxBytes,
      })
      const q = query({
        prompt: prompt.length > 0 ? prompt : '(empty)',
        options: {
          pathToClaudeCodeExecutable: executable,
          spawnClaudeCodeProcess: spawner.spawn,
          env: { ...process.env, ...relayEnvironment(relay, CLIENT_APP) },
          model: options.model,
          ...(system === undefined ? {} : { systemPrompt: { type: 'custom' as const, prompt: system } }),
          tools: [],
          settingSources: [],
          strictMcpConfig: true,
          permissionMode: 'dontAsk',
          persistSession: false,
          maxTurns: 1,
          abortController: abort,
        },
      })
      for await (const message of q as AsyncIterable<SDKMessage>) {
        if (message.type !== 'result') continue
        usage = toTokenUsage(message.usage)
        if (message.subtype === 'success' && message.is_error !== true) answer = message.result
        else failure = message.subtype === 'success' ? message.result : message.subtype
      }
    } catch (error) {
      throw classify(error, options.signal)
    } finally {
      options.signal?.removeEventListener('abort', onAbort)
      abort.abort()
      spawner?.terminate()
    }
    if (failure !== undefined) throw classify(new Error(failure), options.signal)
    yield* textChunks(answer, usage)
    yield { type: 'finish', reason: { kind: 'stop' } }
  }

  private async relay(): Promise<RelaySettings> {
    return resolveRelay({ config: this.config, processEnv: process.env, settingsEnv: await this.settingsEnv })
  }

  private async resolveExecutable(signal: AbortSignal | undefined): Promise<string> {
    try {
      return nativeClaudePath(await this.ctx.subprocess.resolveExecutable(this.config.executable, this.config.env, signal))
    } catch (error) {
      throw new LlmError(
        `agents-plugin-dsh: cannot find the Claude Code executable (${this.config.executable}). `
        + (error instanceof Error ? error.message : String(error)),
        'INVALID_CONFIG',
      )
    }
  }
}

/** A failure after the model already acted; it must not be retried as a fresh turn. */
class StartedError extends Error {
  constructor(override readonly cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause))
  }
}
