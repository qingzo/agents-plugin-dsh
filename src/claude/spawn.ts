/**
 * Adapt DSH's `ctx.subprocess` handle to the Claude Agent SDK's
 * `SpawnedProcess` contract.
 *
 * The SDK expects an EventEmitter-shaped child (`on`/`once`/`off`/
 * `addListener`/`removeListener` plus `killed`, `exitCode`, `signalCode`,
 * `kill`). DSH's handle exposes a managed process range instead, so this is the
 * only translation layer between them.
 */

import type { SpawnOptions, SpawnedProcess } from '@anthropic-ai/claude-agent-sdk'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-subprocess'
import type { SubprocessHandle } from '@deepseek-ai/dsh-subprocess'

/** Process and stream limits for one spawned Claude CLI. */
export interface SpawnerConfig {
  readonly graceMs: number
  readonly stderrMaxBytes: number
}

type ExitListener = (code: number | null, signal: NodeJS.Signals | null) => void
type ErrorListener = (error: Error) => void

class DshSpawnedProcess implements SpawnedProcess {
  readonly stdin: NonNullable<SpawnedProcess['stdin']>
  readonly stdout: SpawnedProcess['stdout']
  private exitCodeValue: number | null = null
  private signalCodeValue: NodeJS.Signals | null = null
  private killedValue = false
  private settled = false
  private readonly exitListeners: ExitListener[] = []
  private readonly errorListeners: ErrorListener[] = []

  constructor(private readonly handle: SubprocessHandle) {
    this.stdin = handle.stdin as NonNullable<SpawnedProcess['stdin']>
    this.stdout = handle.stdout as SpawnedProcess['stdout']
    handle.done.then(
      outcome => {
        this.exitCodeValue = outcome.exitCode
        this.signalCodeValue = outcome.signal
        this.emitExit()
      },
      error => {
        for (const listener of this.errorListeners.splice(0)) {
          try { listener(error instanceof Error ? error : new Error(String(error))) } catch { /* contained */ }
        }
        this.emitExit()
      },
    )
  }

  get killed(): boolean {
    return this.killedValue
  }

  get exitCode(): number | null {
    return this.exitCodeValue
  }

  get signalCode(): NodeJS.Signals | null {
    return this.signalCodeValue
  }

  kill(): boolean {
    this.killedValue = true
    this.handle.terminate()
    return true
  }

  on(event: 'exit', listener: ExitListener): void
  on(event: 'error', listener: ErrorListener): void
  on(event: 'exit' | 'error', listener: ExitListener | ErrorListener): void {
    if (event === 'exit') this.exitListeners.push(listener as ExitListener)
    else this.errorListeners.push(listener as ErrorListener)
  }

  addListener(event: 'exit', listener: ExitListener): void
  addListener(event: 'error', listener: ErrorListener): void
  addListener(event: 'exit' | 'error', listener: ExitListener | ErrorListener): void {
    this.on(event as 'exit', listener as ExitListener)
  }

  off(event: 'exit', listener: ExitListener): void
  off(event: 'error', listener: ErrorListener): void
  off(event: 'exit' | 'error', listener: ExitListener | ErrorListener): void {
    const list: unknown[] = event === 'exit' ? this.exitListeners : this.errorListeners
    const index = list.indexOf(listener)
    if (index >= 0) list.splice(index, 1)
  }

  removeListener(event: 'exit', listener: ExitListener): void
  removeListener(event: 'error', listener: ErrorListener): void
  removeListener(event: 'exit' | 'error', listener: ExitListener | ErrorListener): void {
    this.off(event as 'exit', listener as ExitListener)
  }

  once(event: 'exit', listener: ExitListener): void
  once(event: 'error', listener: ErrorListener): void
  once(event: 'exit' | 'error', listener: ExitListener | ErrorListener): void {
    const wrapped = (...args: unknown[]): void => {
      this.off(event as 'exit', wrapped as ExitListener)
      ;(listener as (...values: unknown[]) => void)(...args)
    }
    this.on(event as 'exit', wrapped as ExitListener)
  }

  private emitExit(): void {
    if (this.settled) return
    this.settled = true
    for (const listener of this.exitListeners.splice(0)) {
      try { listener(this.exitCodeValue, this.signalCodeValue) } catch { /* contained */ }
    }
  }
}

/** A spawn function plus a handle to every process it created. */
export interface DshSpawner {
  readonly spawn: (options: SpawnOptions) => SpawnedProcess
  /** Terminate every process this spawner created (idempotent). */
  readonly terminate: () => void
}

/**
 * Build the SDK spawn function backed by the DSH managed-subprocess service.
 *
 * @param ctx - host context providing `subprocess`.
 * @param turnSignal - the DSH turn signal; passing it lets DSH terminate the
 *   process range immediately on abort instead of waiting for the SDK's
 *   graceful shutdown (~9s in practice).
 * @param config - grace period and stderr cap.
 * @returns a `spawnClaudeCodeProcess` function plus a terminate handle.
 */
export function createSubprocessSpawner(
  ctx: Context,
  turnSignal: AbortSignal | undefined,
  config: SpawnerConfig,
): DshSpawner {
  const handles: SubprocessHandle[] = []
  return {
    spawn: options => {
      const handle = ctx.subprocess.spawn({
        argv: [options.command, ...options.args],
        cwd: options.cwd ?? process.cwd(),
        stdio: {
          stdin: 'pipe',
          stdout: 'pipe',
          stderr: { maxBytes: config.stderrMaxBytes },
        },
        graceMs: config.graceMs,
        ...(turnSignal === undefined ? {} : { signal: turnSignal }),
        env: options.env,
      })
      handles.push(handle)
      return new DshSpawnedProcess(handle)
    },
    terminate: () => {
      for (const handle of handles.splice(0)) {
        try { handle.terminate() } catch { /* already gone */ }
      }
    },
  }
}
