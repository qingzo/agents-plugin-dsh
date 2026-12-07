/**
 * Codex App Server process and JSON-RPC connection.
 *
 * The invocation, originator identity and version check follow
 * codex-plugin-dsh by wingoo (MIT): https://github.com/wingoo/codex-plugin-dsh
 */

import { extname } from 'node:path'
import { createInterface } from 'node:readline'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-subprocess'
import type { SubprocessHandle } from '@deepseek-ai/dsh-subprocess'

/** Client identity sent in `initialize` and as the Codex originator. */
export const CODEX_CLIENT_NAME = 'agents-plugin-dsh'
export const CODEX_CLIENT_VERSION = '0.1.0'

/** Oldest Codex CLI whose App Server protocol this driver was verified against. */
export const MINIMUM_CODEX_VERSION = '0.147.0'

/** Codex reads its originator from this variable at process start. */
const ORIGINATOR_ENV = 'CODEX_INTERNAL_ORIGINATOR_OVERRIDE'
const WINDOWS_EXECUTABLE_ENV = 'DSH_CODEX_APP_SERVER_EXECUTABLE'
const VERSION_PATTERN = /\/v?(\d+)\.(\d+)\.(\d+)(?:-[0-9A-Za-z.-]+)?(?=[\s(]|$)/u

/** One server-initiated request; the returned value is its result. */
export type ServerRequestHandler = (method: string, params: Record<string, unknown>) => Promise<unknown>

/** One server notification. */
export interface ServerNotification {
  readonly method: string
  readonly params: Record<string, unknown>
}

/** JSON-RPC error returned by the server. */
export class CodexRpcError extends Error {
  constructor(readonly method: string, readonly code: number | undefined, message: string) {
    super(`agents-plugin-dsh: Codex ${method} failed: ${message}`)
  }
}

/**
 * Build the App Server command. A Windows `.cmd`/`.bat` npm shim runs through
 * cmd.exe with the shim path carried in the environment, so configured text
 * never reaches the command tail.
 */
export function appServerInvocation(
  executable: string,
  env: Readonly<Record<string, string>>,
  platform: NodeJS.Platform = process.platform,
  commandInterpreter = 'cmd.exe',
): { readonly argv: readonly string[]; readonly env: Readonly<Record<string, string>> } {
  const identity = { ...env, [ORIGINATOR_ENV]: CODEX_CLIENT_NAME }
  const extension = extname(executable).toLowerCase()
  if (platform !== 'win32' || (extension !== '.cmd' && extension !== '.bat')) {
    return { argv: [executable, 'app-server', '--stdio'], env: identity }
  }
  return {
    argv: [commandInterpreter, '/d', '/v:off', '/s', '/c', `%${WINDOWS_EXECUTABLE_ENV}%`, 'app-server', '--stdio'],
    env: { ...identity, [WINDOWS_EXECUTABLE_ENV]: `"${executable}"` },
  }
}

/** Read `major.minor.patch` from the `initialize` user agent. */
export function codexVersion(userAgent: unknown): readonly [number, number, number] | undefined {
  if (typeof userAgent !== 'string') return undefined
  const match = VERSION_PATTERN.exec(userAgent)
  return match === null ? undefined : [Number(match[1]), Number(match[2]), Number(match[3])]
}

/** Reject a Codex CLI older than {@link MINIMUM_CODEX_VERSION}; an unknown format passes. */
export function assertSupportedVersion(userAgent: unknown): void {
  const version = codexVersion(userAgent)
  if (version === undefined) return
  const minimum = MINIMUM_CODEX_VERSION.split('.').map(Number)
  for (let index = 0; index < 3; index += 1) {
    const actual = version[index] as number
    const required = minimum[index] as number
    if (actual > required) return
    if (actual < required) {
      throw new Error(`agents-plugin-dsh: Codex CLI ${version.join('.')} is older than ${MINIMUM_CODEX_VERSION}; upgrade Codex`)
    }
  }
}

/** One App Server child speaking newline-delimited JSON-RPC. */
export class CodexConnection {
  private nextId = 0
  private readonly pending = new Map<number, { resolve(value: unknown): void; reject(error: Error): void; method: string }>()
  private readonly listeners = new Set<(notification: ServerNotification) => void>()
  private readonly exitWaiters = new Set<(error: Error) => void>()
  private closed = false
  private exitError: Error | undefined

  private constructor(private readonly child: SubprocessHandle, private readonly onRequest: ServerRequestHandler) {
    if (child.stdout === undefined || child.stdin === undefined) {
      throw new Error('agents-plugin-dsh: the Codex App Server needs piped stdin and stdout')
    }
    createInterface({ input: child.stdout }).on('line', line => this.receive(line))
    void child.done.then(
      outcome => this.exited(new Error(`agents-plugin-dsh: Codex App Server exited (code ${String(outcome.exitCode)})${this.stderrSuffix()}`)),
      error => this.exited(error instanceof Error ? error : new Error(String(error))),
    )
  }

  /** Spawn `codex app-server` in `cwd` and complete the `initialize` handshake. */
  static async open(
    ctx: Context,
    options: {
      readonly executable: string
      readonly env: Readonly<Record<string, string>>
      readonly cwd: string
      readonly graceMs: number
      readonly stderrMaxBytes: number
      readonly signal: AbortSignal | undefined
      readonly onRequest: ServerRequestHandler
    },
  ): Promise<CodexConnection> {
    const executable = await ctx.subprocess.resolveExecutable(options.executable, options.env, options.signal)
    const shim = process.platform === 'win32' && ['.cmd', '.bat'].includes(extname(executable).toLowerCase())
    const interpreter = shim ? await ctx.subprocess.resolveExecutable('cmd.exe', options.env, options.signal) : undefined
    const invocation = appServerInvocation(executable, options.env, process.platform, interpreter)
    const child = ctx.subprocess.spawn({
      argv: [...invocation.argv],
      cwd: options.cwd,
      stdio: { stdin: 'pipe', stdout: 'pipe', stderr: { maxBytes: options.stderrMaxBytes } },
      graceMs: options.graceMs,
      env: invocation.env,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    })
    const connection = new CodexConnection(child, options.onRequest)
    try {
      const init = await connection.request('initialize', {
        clientInfo: { name: CODEX_CLIENT_NAME, title: 'Agents Plugin for DeepSeek Harness', version: CODEX_CLIENT_VERSION },
        capabilities: { experimentalApi: true },
      })
      assertSupportedVersion(init.userAgent)
      connection.notify('initialized', {})
      return connection
    } catch (error) {
      await connection.close()
      throw error
    }
  }

  request(method: string, params: object): Promise<Record<string, unknown>> {
    if (this.exitError !== undefined) return Promise.reject(this.exitError)
    const id = ++this.nextId
    return new Promise((resolve, reject) => {
      this.pending.set(id, {
        resolve: value => resolve(value !== null && typeof value === 'object' ? value as Record<string, unknown> : {}),
        reject,
        method,
      })
      this.write({ jsonrpc: '2.0', id, method, params })
    })
  }

  notify(method: string, params: object): void {
    this.write({ jsonrpc: '2.0', method, params })
  }

  /** Observe notifications; returns the disposer. */
  onNotification(listener: (notification: ServerNotification) => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  /** Resolves never; rejects when the process exits while still in use. */
  exited$(): Promise<never> {
    if (this.exitError !== undefined) return Promise.reject(this.exitError)
    return new Promise((_resolve, reject) => { this.exitWaiters.add(reject) })
  }

  /** Terminate the process tree and wait for it. Idempotent. */
  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    try { this.child.stdin?.end() } catch { /* already closed */ }
    this.child.terminate()
    await this.child.waitForExit().catch(() => false)
    await this.child.done.catch(() => {})
  }

  private write(message: object): void {
    try {
      this.child.stdin?.write(`${JSON.stringify(message)}\n`)
    } catch {
      // A dead pipe surfaces through the exit path.
    }
  }

  private receive(line: string): void {
    let message: Record<string, unknown>
    try {
      message = JSON.parse(line) as Record<string, unknown>
    } catch {
      return
    }
    const id = message.id
    const method = typeof message.method === 'string' ? message.method : undefined
    const params = message.params !== null && typeof message.params === 'object' ? message.params as Record<string, unknown> : {}
    if (method === undefined && typeof id === 'number') {
      const waiter = this.pending.get(id)
      if (waiter === undefined) return
      this.pending.delete(id)
      const error = message.error as { code?: number; message?: string } | undefined
      if (error !== undefined && error !== null) waiter.reject(new CodexRpcError(waiter.method, error.code, error.message ?? 'error'))
      else waiter.resolve(message.result)
      return
    }
    if (method === undefined) return
    if (id !== undefined && id !== null) {
      this.onRequest(method, params).then(
        result => this.write({ jsonrpc: '2.0', id, result }),
        (error: unknown) => this.write({ jsonrpc: '2.0', id, error: { code: -32000, message: error instanceof Error ? error.message : String(error) } }),
      )
      return
    }
    for (const listener of [...this.listeners]) {
      try { listener({ method, params }) } catch { /* contained */ }
    }
  }

  private exited(error: Error): void {
    if (this.exitError !== undefined) return
    this.exitError = error
    for (const waiter of this.pending.values()) waiter.reject(error)
    this.pending.clear()
    if (this.closed) return
    for (const waiter of this.exitWaiters) waiter(error)
    this.exitWaiters.clear()
  }

  private stderrSuffix(): string {
    const text = this.child.collected.stderr?.readFrom(0)?.text.trim()
    return text === undefined || text.length === 0 ? '' : `: ${text.slice(-2_000)}`
  }
}
