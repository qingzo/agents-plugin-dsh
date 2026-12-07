/**
 * Access to host-owned DSH services that an external plugin cannot import.
 *
 * `appendPluginRecord` only works with the host's own `@deepseek-ai/dsh-session`
 * module instance (it reaches a private field of the host's Session class), so a
 * copy installed next to this plugin would fail. The host module is resolved from
 * the running harness entry instead, and its identity is checked against a live
 * Session before the first write.
 */

import { createRequire } from 'node:module'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { RECORD_TYPE, asActivityRecord, type ActivityRecord } from './records.ts'

/** The Session surface this plugin uses. */
export interface HostSession {
  readonly header: { readonly cwd?: string | undefined }
  /** Next event sequence number (the log length, including inherited events). */
  readonly seq: number
  eventAt(seq: number): { readonly type: string; readonly data: unknown } | undefined
  ownEvents(): readonly unknown[]
}

/** One question in the DSH user-questions vocabulary. */
export interface HostQuestion {
  readonly id: string
  readonly question: string
  readonly detail?: string
  readonly header?: string
  readonly options?: readonly { readonly label: string; readonly description?: string }[]
  readonly multiSelect?: boolean
  readonly intent?: {
    readonly kind: 'approval'
    readonly approve: string
    readonly reject: string
    readonly always?: string
    readonly subject?: { readonly name: string }
  }
}

export interface HostAnswer {
  readonly answers: readonly { readonly id: string; readonly selected: readonly string[]; readonly custom?: string }[]
}

/** Image bytes owned by the DSH attachment service. */
export interface HostImageRef {
  readonly mediaType: string
}

/** One pending inbox message. */
export interface HostInboxMessage {
  readonly id: string
  readonly source?: { readonly kind?: string } | undefined
}

/** The Agent identity the approval service requires, plus its pending input. */
export interface HostAgent {
  readonly session: HostSession
  readonly inbox?: { readonly nextStep: readonly HostInboxMessage[] } | undefined
}

/** Subscribe to a host event; returns the disposer. */
export type HostOn = (
  name: 'agent/inbox/inserted',
  listener: (payload: { readonly agent: HostAgent; readonly message: HostInboxMessage }) => void,
) => () => void

export type ApprovalOutcome = 'allowed-once' | 'rejected' | 'cancelled' | 'unavailable'

/** Host services injected into this plugin, typed locally to avoid a dependency on their packages. */
export interface HostServices {
  readonly sessions: { get(id: string): HostSession | undefined }
  readonly agents: { get(id: string): HostAgent | undefined }
  readonly approval: {
    request(request: {
      readonly agent: HostAgent
      readonly toolName: string
      readonly reason?: string
      readonly signal?: AbortSignal
    }): Promise<ApprovalOutcome>
  }
  readonly userQuestions: {
    ask(request: {
      readonly questions: readonly HostQuestion[]
      readonly agent?: HostAgent
      readonly signal?: AbortSignal
    }): Promise<HostAnswer>
  }
  readonly attachments: {
    readImage(ref: HostImageRef, signal?: AbortSignal): Promise<{ readonly ref: HostImageRef; readonly data: Uint8Array }>
  }
}

/** DSH approval policy for a session; `never` rejects every ask without prompting. */
export function approvalPolicy(services: HostServices, session: HostSession): 'ask' | 'never' {
  // The service keeps the session fold private; read it defensively and assume `ask`.
  const service = services.approval as unknown as { effectivePolicy?: (session: HostSession) => unknown }
  try {
    return service.effectivePolicy?.call(services.approval, session) === 'never' ? 'never' : 'ask'
  } catch {
    return 'ask'
  }
}

/** DSH workspace access mode chosen in the composer. */
export type AccessMode = 'read-only' | 'workspace-write' | 'danger-full-access'

/** The session's current access mode: the newest `sandbox/mode` event, inherited events included. */
export function accessModeOf(session: HostSession): AccessMode | undefined {
  for (let seq = session.seq - 1; seq >= 0; seq -= 1) {
    const event = session.eventAt(seq)
    if (event?.type !== 'sandbox/mode') continue
    const mode = (event.data as { readonly mode?: unknown } | null)?.mode
    if (mode === 'read-only' || mode === 'workspace-write' || mode === 'danger-full-access') return mode
    return undefined
  }
  return undefined
}

interface SessionModule {
  readonly Session: abstract new (...args: never[]) => unknown
  readonly appendPluginRecord: (session: HostSession, type: string, data: unknown) => number
  readonly pluginRecordOf: (event: unknown) => { readonly type: string; readonly data: unknown } | undefined
}

let sessionModule: Promise<SessionModule> | undefined

function isSessionModule(value: unknown): value is SessionModule {
  if (value === null || typeof value !== 'object') return false
  const module = value as Record<string, unknown>
  return typeof module.appendPluginRecord === 'function'
    && typeof module.pluginRecordOf === 'function'
    && typeof module.Session === 'function'
}

async function loadSessionModule(): Promise<SessionModule> {
  const spec = '@deepseek-ai/dsh-session'
  // Electron sets resourcesPath; the desktop app's harness lives in app.asar/dsh.
  const resources = (process as { readonly resourcesPath?: string }).resourcesPath
  const bases = [
    process.argv[1],
    resources === undefined ? undefined : join(resources, 'app.asar', 'dsh', 'package.json'),
  ].filter((base): base is string => base !== undefined && base.length > 0)
  const failures: string[] = []
  for (const base of bases) {
    try {
      const module: unknown = await import(pathToFileURL(createRequire(base).resolve(spec)).href)
      if (isSessionModule(module)) return module
      failures.push(`${base}: missing appendPluginRecord`)
    } catch (error) {
      failures.push(`${base}: ${error instanceof Error ? error.message.split('\n')[0] : String(error)}`)
    }
  }
  throw new Error(`agents-plugin-dsh: cannot resolve the host ${spec} (${failures.join(' | ')})`)
}

function hostSessionModule(): Promise<SessionModule> {
  sessionModule ??= loadSessionModule()
  return sessionModule
}

/** Writes this plugin's activity records into one live Session. */
export class ActivityLog {
  private constructor(
    private readonly module: SessionModule,
    private readonly session: HostSession,
  ) {}

  /**
   * Bind to a live Session after proving the resolved module owns its class.
   * @throws when the host module cannot be resolved or belongs to another harness copy.
   */
  static async open(session: HostSession): Promise<ActivityLog> {
    const module = await hostSessionModule()
    if (!(session instanceof module.Session)) {
      throw new Error('agents-plugin-dsh: the resolved @deepseek-ai/dsh-session is not the host instance')
    }
    return new ActivityLog(module, session)
  }

  append(record: ActivityRecord): void {
    this.module.appendPluginRecord(this.session, RECORD_TYPE, record)
  }

  /** This plugin's records in log order, including ones written by earlier runs. */
  records(): ActivityRecord[] {
    const records: ActivityRecord[] = []
    for (const event of this.session.ownEvents()) {
      const record = this.module.pluginRecordOf(event)
      if (record?.type !== RECORD_TYPE) continue
      const activity = asActivityRecord(record.data)
      if (activity !== undefined) records.push(activity)
    }
    return records
  }
}
