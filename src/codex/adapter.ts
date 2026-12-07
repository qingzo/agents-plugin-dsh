/**
 * Native Codex route: one DSH model step runs one complete Codex turn through
 * the local App Server, with Codex's own tools and sandbox. Its approvals and
 * questions are answered through DSH, and its work is recorded as Chat cards.
 */

import { homedir } from 'node:os'
import { randomUUID } from 'node:crypto'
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
import { composePrompt, renderAuxiliary, replayEnvelope, type TurnInput } from '../history.ts'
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
import { codexSandbox, handleCodexRequest, type CodexRequestContext } from './approval.ts'
import { CodexConnection, CodexRpcError } from './connection.ts'
import { codexReplayKey, codexTurnInput, type CodexReplay } from './history.ts'
import { CodexRunTranslator, type CodexOutcome } from './translate.ts'

/** Provider route registered in the DSH model catalog. */
export const CODEX_AGENT_PROVIDER = 'codex-agent'

export interface CodexAgentConfig {
  readonly executable: string
  readonly env: Record<string, string>
  /** Model ids to offer; empty lists what the Codex account offers. */
  readonly models: readonly string[]
  readonly permissionMode: PermissionPolicy
  readonly turnTimeoutMs: number
  readonly disposeGraceMs: number
  readonly stderrMaxBytes: number
  readonly contextWindow: number
  readonly limits: ClipLimits
}

interface CatalogModel {
  readonly id: string
  readonly name: string
  readonly description?: string
  readonly inputModalities: readonly ('text' | 'image')[]
  readonly efforts: readonly string[]
  readonly defaultEffort?: string
}

/** A Codex step changes files and runs commands; the harness must never re-run it. */
const NO_RETRY: ResolvedRetryPolicy = resolveRetryPolicy({ mode: 'normal', maxRetries: 0 }, 'agents-plugin-dsh codex retryPolicy')
const CATALOG_TTL_MS = 5 * 60_000

function classify(error: unknown, signal: AbortSignal | undefined): LlmError {
  if (error instanceof LlmError) return error
  if (signal?.aborted) return new LlmError('agents-plugin-dsh: Codex turn aborted', 'ABORTED')
  const message = error instanceof Error ? error.message : String(error)
  if (/not logged in|login|unauthori[sz]ed|\b401\b/i.test(message)) {
    return new LlmError(`agents-plugin-dsh: Codex is not signed in; run \`codex login\`. ${message}`, 'AUTH')
  }
  if (/usage limit|rate limit|quota/i.test(message)) return new LlmError(`agents-plugin-dsh: ${message}`, 'RATE_LIMIT')
  return new LlmError(`agents-plugin-dsh: Codex failed: ${message}`, 'UNKNOWN')
}

function catalogModel(value: unknown): CatalogModel | undefined {
  if (value === null || typeof value !== 'object') return undefined
  const raw = value as Record<string, unknown>
  if (typeof raw.id !== 'string' || raw.id.length === 0 || raw.hidden === true) return undefined
  const efforts = Array.isArray(raw.supportedReasoningEfforts)
    ? raw.supportedReasoningEfforts.flatMap((effort: unknown) => {
        const id = (effort as { reasoningEffort?: unknown } | null)?.reasoningEffort
        return typeof id === 'string' && id.length > 0 ? [id] : []
      })
    : []
  const modalities = Array.isArray(raw.inputModalities)
    ? raw.inputModalities.filter((item: unknown): item is 'text' | 'image' => item === 'text' || item === 'image')
    : []
  return {
    id: raw.id,
    name: typeof raw.displayName === 'string' && raw.displayName.length > 0 ? raw.displayName : raw.id,
    ...typeof raw.description === 'string' && raw.description.length > 0 ? { description: raw.description } : {},
    inputModalities: modalities.length > 0 ? modalities : ['text'],
    efforts,
    ...typeof raw.defaultReasoningEffort === 'string' ? { defaultEffort: raw.defaultReasoningEffort } : {},
  }
}

interface TurnContext {
  readonly session: HostSession
  readonly cwd: string
  readonly agent: HostAgent | undefined
  readonly recorder: ActivityRecorder
}

/** A failure after Codex already acted; it must not be retried as a fresh turn. */
class StartedError extends Error {
  constructor(override readonly cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause))
  }
}

export class CodexAgentAdapter extends LlmAdapter {
  private readonly active = new Set<AbortController>()
  private catalog: { readonly at: number; readonly models: readonly CatalogModel[] } | undefined
  private pendingCatalog: Promise<readonly CatalogModel[]> | undefined

  constructor(
    private readonly ctx: Context,
    private readonly host: HostServices,
    private readonly config: CodexAgentConfig,
  ) {
    super()
  }

  override providerInfo(provider: string): LlmProviderInfo {
    return { id: provider, name: 'Codex Agent (local)' }
  }

  override providerRetryPolicy(_provider: string): ResolvedRetryPolicy {
    return NO_RETRY
  }

  override async listModels(provider: string): Promise<readonly LlmModelInfo[]> {
    return (await this.models()).map(model => this.modelInfo(provider, model))
  }

  override async resolveModel(provider: string, modelId: string): Promise<LlmResolvedModelInfo> {
    const model = (await this.models().catch(() => [])).find(candidate => candidate.id === modelId)
    return this.modelInfo(provider, model ?? { id: modelId, name: modelId, inputModalities: ['text', 'image'], efforts: [] })
  }

  async dispose(): Promise<void> {
    for (const abort of [...this.active]) abort.abort(new Error('provider disposed'))
    this.active.clear()
  }

  override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    if (options.provider !== CODEX_AGENT_PROVIDER) {
      throw new LlmError(`agents-plugin-dsh: unexpected provider ${JSON.stringify(options.provider)}`, 'INVALID_CONFIG')
    }
    if (options.purpose !== undefined) {
      yield* this.auxiliary(options)
      return
    }
    yield* this.agentTurn(options)
  }

  private modelInfo(provider: string, model: CatalogModel): LlmResolvedModelInfo {
    return {
      provider,
      id: model.id,
      name: model.name,
      ...model.description === undefined ? {} : { description: model.description },
      inputModalities: [...model.inputModalities],
      context: { contextWindow: this.config.contextWindow },
      ...model.efforts.length === 0 ? {} : {
        reasoning: {
          efforts: model.efforts.map(id => ({ id: ReasoningEffortId(id), name: id })),
          ...model.defaultEffort === undefined ? {} : { defaultEffort: ReasoningEffortId(model.defaultEffort) },
        },
      },
    }
  }

  private async models(): Promise<readonly CatalogModel[]> {
    if (this.config.models.length > 0) {
      return this.config.models.map(id => ({ id, name: id, inputModalities: ['text', 'image'], efforts: [] }))
    }
    if (this.catalog !== undefined && Date.now() - this.catalog.at < CATALOG_TTL_MS) return this.catalog.models
    this.pendingCatalog ??= this.loadCatalog().finally(() => { this.pendingCatalog = undefined })
    return this.pendingCatalog
  }

  private async loadCatalog(): Promise<readonly CatalogModel[]> {
    const connection = await this.connect(homedir(), undefined, async () => { throw new Error('no requests expected') })
    try {
      const models: CatalogModel[] = []
      let cursor: string | null = null
      for (let page = 0; page < 10; page += 1) {
        const response: Record<string, unknown> = await connection.request('model/list', { limit: 100, ...(cursor === null ? {} : { cursor }) })
        for (const entry of Array.isArray(response.data) ? response.data : []) {
          const model = catalogModel(entry)
          if (model !== undefined) models.push(model)
        }
        cursor = typeof response.nextCursor === 'string' && response.nextCursor.length > 0 ? response.nextCursor : null
        if (cursor === null) break
      }
      this.catalog = { at: Date.now(), models }
      return models
    } finally {
      await connection.close()
    }
  }

  private connect(cwd: string, signal: AbortSignal | undefined, onRequest: (method: string, params: Record<string, unknown>) => Promise<unknown>) {
    return CodexConnection.open(this.ctx, {
      executable: this.config.executable,
      env: this.config.env,
      cwd,
      graceMs: this.config.disposeGraceMs,
      stderrMaxBytes: this.config.stderrMaxBytes,
      signal,
      onRequest,
    })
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
    const logger = this.ctx.logger('agents-plugin-dsh')
    const turn: TurnContext = {
      session,
      cwd,
      agent: this.host.agents.get(sessionId),
      recorder: new ActivityRecorder(await activitySink(this.ctx, session), 'codex', randomUUID(), (error) => {
        logger.warn('activity record failed: %s', error instanceof Error ? error.message : String(error))
      }),
    }
    turn.recorder.recoverInterrupted()

    let input = codexTurnInput(options.messages, CODEX_AGENT_PROVIDER, cwd, true, turn.recorder.sessions())
    let outcome: CodexOutcome & { readonly steered?: boolean }
    try {
      try {
        outcome = await this.runTurn(options, turn, input)
      } catch (error) {
        const forkFailed = input.resume !== undefined
          && !(error instanceof StartedError)
          && !options.signal?.aborted
          && error instanceof CodexRpcError
          && error.method === 'thread/fork'
        if (!forkFailed) throw error
        // The stored Codex thread is gone (deleted, other machine): continue from DSH history instead.
        input = codexTurnInput(options.messages, CODEX_AGENT_PROVIDER, cwd, false)
        outcome = await this.runTurn(options, turn, input)
      }
    } catch (error) {
      turn.recorder.settleAll('interrupted')
      throw classify(error instanceof StartedError ? error.cause : error, options.signal)
    }
    turn.recorder.settleAll('interrupted')

    if (outcome.error !== undefined) throw classify(new Error(outcome.error), options.signal)
    if (outcome.interrupted && outcome.steered !== true) {
      throw new LlmError('agents-plugin-dsh: Codex turn aborted', 'ABORTED')
    }
    const answer = outcome.steered === true ? STEERED_ANSWER : outcome.answer.length > 0 ? outcome.answer : 'Done.'
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text: answer }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: answer } }
    if (outcome.usage !== undefined) yield { type: 'usage', usage: outcome.usage }
    yield {
      type: 'finish',
      reason: { kind: 'stop' },
      ...(outcome.turnId === undefined
        ? {}
        : {
            replayState: replayEnvelope<CodexReplay>({
              kind: 'codex-agent',
              version: 1,
              threadId: outcome.threadId,
              turnId: outcome.turnId,
              cwd,
              ...(outcome.steered === true ? { steered: true } : {}),
            }),
          }),
    }
  }

  /** Run one Codex turn to `turn/completed`. */
  private async runTurn(
    options: GenerateOptions,
    turn: TurnContext,
    input: TurnInput<CodexReplay>,
  ): Promise<CodexOutcome & { readonly steered?: boolean }> {
    const abort = new AbortController()
    this.active.add(abort)
    const onAbort = (): void => abort.abort(options.signal?.reason)
    options.signal?.addEventListener('abort', onAbort, { once: true })
    const timer = setTimeout(() => abort.abort(new Error('agents-plugin-dsh: turn timeout')), this.config.turnTimeoutMs)
    timer.unref?.()

    const { recorder } = turn
    const permissions = permissionContext(this.host, turn.session, turn.cwd, this.config.permissionMode)
    const grants = new Set(recorder.grants())
    const denied = new Set<string>()
    let translator: CodexRunTranslator | undefined
    const requests: CodexRequestContext = {
      prompter: createPrompter(this.host, turn.agent, abort.signal, 'Codex'),
      permissions,
      item: id => translator?.item(id),
      grants,
      grant: (rules) => {
        for (const rule of rules) grants.add(rule)
        recorder.grant(rules)
      },
      denied,
      // Bound once the turn starts; a rejection can only happen inside a running turn.
      steer: text => steer(text),
    }
    let steer: (text: string) => void = () => {}

    let connection: CodexConnection | undefined
    let stopWatching: () => void = () => {}
    let stopListening: () => void = () => {}
    try {
      const content = await this.promptContent(input, options.signal)
      connection = await this.connect(turn.cwd, options.signal, (method, params) => handleCodexRequest(requests, method, params, abort.signal))
      const { sandbox, approvalPolicy } = codexSandbox(permissions.accessMode(), permissions.approvalPolicy())
      const threadParams = { cwd: turn.cwd, sandbox, approvalPolicy, model: options.model }
      const response = input.resume === undefined
        ? await connection.request('thread/start', threadParams)
        : await connection.request('thread/fork', { ...threadParams, threadId: input.resume.threadId, lastTurnId: input.resume.turnId })
      const threadId = (response.thread as { id?: unknown } | undefined)?.id
      if (typeof threadId !== 'string') throw new Error('Codex did not return a thread id')
      const run = new CodexRunTranslator(recorder, threadId, denied, this.config.limits)
      translator = run

      const completed = new Promise<void>((resolve) => {
        stopListening = connection!.onNotification(({ method, params }) => {
          run.handle(method, params)
          if (method === 'turn/completed' && params.threadId === threadId) resolve()
        })
      })
      const started = await connection.request('turn/start', {
        threadId,
        input: content,
        ...(options.reasoningEffort === undefined ? {} : { effort: options.reasoningEffort }),
      })
      const turnId = (started.turn as { id?: unknown } | undefined)?.id
      const activeTurn = typeof turnId === 'string' ? turnId : run.activeTurn
      // Recorded up front: a turn the user stops never reaches the finish checkpoint.
      if (activeTurn !== undefined) {
        recorder.session(threadId, turn.cwd, input.resume === undefined ? null : codexReplayKey(input.resume), input.consumed, activeTurn)
      }
      steer = (text) => {
        if (activeTurn === undefined || connection === undefined) return
        void connection.request('turn/steer', {
          threadId,
          expectedTurnId: activeTurn,
          input: [{ type: 'text', text, text_elements: [] }],
        }).catch(() => {})
      }

      // Steering typed while Codex works interrupts this turn; DSH then runs the
      // steering as its next step, which forks the thread after this turn.
      let steered = false
      const interrupt = (): void => {
        if (activeTurn === undefined || connection === undefined) return
        void connection.request('turn/interrupt', { threadId, turnId: activeTurn }).catch(() => {})
      }
      stopWatching = watchSteering(this.ctx, turn.agent, () => {
        if (steered || run.result !== undefined) return
        steered = true
        run.interrupting()
        interrupt()
      })
      const aborted = new Promise<never>((_resolve, reject) => {
        const fail = (): void => { interrupt(); reject(abort.signal.reason) }
        if (abort.signal.aborted) fail()
        else abort.signal.addEventListener('abort', fail, { once: true })
      })
      try {
        await Promise.race([completed, connection.exited$(), aborted])
      } catch (error) {
        throw run.started ? new StartedError(error) : error
      }
      const outcome = run.result
      if (outcome === undefined) throw new StartedError(new Error('Codex ended without a result'))
      return steered ? { ...outcome, steered: true, error: undefined } : outcome
    } finally {
      stopWatching()
      stopListening()
      clearTimeout(timer)
      options.signal?.removeEventListener('abort', onAbort)
      this.active.delete(abort)
      abort.abort()
      await connection?.close()
    }
  }

  /** Prompt text plus the new message's images as data URLs. */
  private async promptContent(input: TurnInput<CodexReplay>, signal: AbortSignal | undefined): Promise<object[]> {
    const content: object[] = [{ type: 'text', text: composePrompt(input), text_elements: [] }]
    for (const ref of input.images) {
      const stored = await this.host.attachments.readImage(ref as HostImageRef, signal)
      content.push({ type: 'image', url: `data:${stored.ref.mediaType};base64,${Buffer.from(stored.data).toString('base64')}` })
    }
    return content
  }

  /** A single tool-free generation for helper requests (titles, summaries). */
  private async *auxiliary(options: GenerateOptions): AsyncGenerator<StreamChunk> {
    const { system, prompt } = renderAuxiliary(options.messages)
    let connection: CodexConnection | undefined
    let answer = ''
    let usage: TokenUsage | undefined
    try {
      connection = await this.connect(homedir(), options.signal, async () => ({ decision: 'decline' }))
      const response = await connection.request('thread/start', {
        cwd: homedir(),
        sandbox: 'read-only',
        approvalPolicy: 'never',
        ephemeral: true,
        model: options.model,
        developerInstructions: [
          'Answer the request directly in plain text. Do not run commands, read files, or call any tool.',
          ...(system === undefined ? [] : [system]),
        ].join('\n\n'),
      })
      const threadId = (response.thread as { id?: unknown } | undefined)?.id
      if (typeof threadId !== 'string') throw new Error('Codex did not return a thread id')
      const recorder = new ActivityRecorder({ append: () => {}, records: () => [] }, 'codex', randomUUID())
      const run = new CodexRunTranslator(recorder, threadId)
      const completed = new Promise<void>((resolve) => {
        connection!.onNotification(({ method, params }) => {
          run.handle(method, params)
          if (method === 'turn/completed') resolve()
        })
      })
      await connection.request('turn/start', { threadId, input: [{ type: 'text', text: prompt.length > 0 ? prompt : '(empty)', text_elements: [] }] })
      await Promise.race([completed, connection.exited$()])
      const outcome = run.result
      if (outcome?.error !== undefined) throw new Error(outcome.error)
      answer = outcome?.answer ?? ''
      usage = outcome?.usage
    } catch (error) {
      throw classify(error, options.signal)
    } finally {
      await connection?.close()
    }
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text: answer }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: answer } }
    if (usage !== undefined) yield { type: 'usage', usage }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}
