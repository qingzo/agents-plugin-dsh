/** Run-scoped activity writer that guarantees every opened tool card is settled. */

import {
  grantedRules,
  openToolIds,
  sessionRecords,
  type ActivityRecord,
  type ActivityStatus,
  type SessionRecord,
  type ToolPresentation,
} from './records.ts'

/** Where records go; a thin seam so the recorder is testable without a host. */
export interface RecordSink {
  append(record: ActivityRecord): void
  records(): readonly ActivityRecord[]
}

/** A sink that keeps nothing, used when the host record API is unavailable. */
export const NULL_SINK: RecordSink = { append: () => {}, records: () => [] }

export class ActivityRecorder {
  private readonly open = new Set<string>()
  private notes = 0
  private recordedSession: string | undefined
  private failure: unknown

  constructor(
    private readonly sink: RecordSink,
    private readonly agent: string,
    private readonly runId: string,
    private readonly onFailure: (error: unknown) => void = () => {},
  ) {}

  /**
   * Settle tool runs a previous process left open (host crash, killed process).
   * @returns the number of runs closed.
   */
  recoverInterrupted(): number {
    const ids = openToolIds(this.read())
    for (const id of ids) this.write({ v: 1, id, phase: 'end', status: 'interrupted' })
    return ids.length
  }

  /** Rules the user granted with "always allow" earlier in this session. */
  grants(): string[] {
    return grantedRules(this.read(), this.agent)
  }

  /** Agent sessions earlier runs in this DSH session reported, in log order. */
  sessions(): SessionRecord[] {
    return sessionRecords(this.read(), this.agent)
  }

  /** Record the agent session this run writes to; repeating the same session writes nothing. */
  session(session: string, cwd: string, base: string | null, consumed: readonly string[], turn?: string): void {
    if (this.recordedSession === session) return
    this.recordedSession = session
    this.write({
      v: 1, id: this.nextId('session'), phase: 'start', kind: 'session', agent: this.agent,
      session, ...(turn === undefined ? {} : { turn }), cwd, base, consumed: [...consumed],
    })
  }

  grant(rules: readonly string[]): void {
    if (rules.length === 0) return
    this.write({ v: 1, id: this.nextId('grant'), phase: 'start', kind: 'grant', agent: this.agent, rules: [...rules] })
  }

  toolStart(id: string, tool: string, presentation: ToolPresentation, parent?: string): void {
    if (this.open.has(id)) return
    this.open.add(id)
    this.write({
      v: 1,
      id,
      phase: 'start',
      kind: 'tool',
      agent: this.agent,
      tool,
      ...presentation,
      ...(parent === undefined ? {} : { parent }),
    })
  }

  toolEnd(id: string, status: Exclude<ActivityStatus, 'running'>, output?: string): void {
    if (!this.open.delete(id)) return
    this.write({ v: 1, id, phase: 'end', status, ...(output === undefined || output.length === 0 ? {} : { output }) })
  }

  /** A complete note; blank text writes nothing. */
  note(kind: 'text' | 'thinking', text: string, parent?: string): void {
    if (text.trim().length === 0) return
    this.write({
      v: 1,
      id: this.nextId(kind),
      phase: 'start',
      kind,
      agent: this.agent,
      text,
      ...(parent === undefined ? {} : { parent }),
    })
  }

  /** Open an empty note that grows through {@link noteDelta}. @returns its id. */
  streamNote(): string {
    const id = this.nextId('text')
    this.write({ v: 1, id, phase: 'start', kind: 'text', agent: this.agent, text: '' })
    return id
  }

  noteDelta(id: string, text: string): void {
    if (text.length > 0) this.write({ v: 1, id, phase: 'delta', text })
  }

  /** Hide a streamed note whose text became the assistant answer. */
  supersede(id: string): void {
    this.write({ v: 1, id, phase: 'end', status: 'superseded' })
  }

  /** Close every still-open tool run; called on every terminal path. */
  settleAll(status: Exclude<ActivityStatus, 'running' | 'ok'>): void {
    for (const id of [...this.open]) this.toolEnd(id, status)
  }

  get openCount(): number {
    return this.open.size
  }

  private nextId(kind: string): string {
    this.notes += 1
    return `${this.runId}:${kind}:${this.notes}`
  }

  private read(): readonly ActivityRecord[] {
    try {
      return this.sink.records()
    } catch (error) {
      this.report(error)
      return []
    }
  }

  /**
   * Records are presentation only: a failed write is reported once and must not
   * abort agent work that is already changing files.
   */
  private write(record: ActivityRecord): void {
    try {
      this.sink.append(record)
    } catch (error) {
      this.report(error)
    }
  }

  private report(error: unknown): void {
    if (this.failure !== undefined) return
    this.failure = error
    this.onFailure(error)
  }
}
