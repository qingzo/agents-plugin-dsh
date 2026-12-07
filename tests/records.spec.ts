import { describe, expect, it } from 'vitest'
import { ActivityRecorder, type RecordSink } from '../src/recorder.ts'
import { clip, openToolIds, presentClaudeTool, toolResultText, type ActivityRecord } from '../src/records.ts'

function memorySink(initial: ActivityRecord[] = []): RecordSink & { readonly written: ActivityRecord[] } {
  const written: ActivityRecord[] = []
  return {
    written,
    append: record => { written.push(record) },
    records: () => [...initial, ...written],
  }
}

describe('presentClaudeTool', () => {
  it('maps Bash to a terminal card titled by its description', () => {
    expect(presentClaudeTool('Bash', { command: 'npm test', description: 'Run tests' }))
      .toEqual({ card: 'terminal', title: 'Run tests', command: 'npm test' })
  })

  it('maps the Windows PowerShell tool to a terminal card', () => {
    expect(presentClaudeTool('PowerShell', { command: 'npm test' }))
      .toEqual({ card: 'terminal', title: 'PowerShell · npm test', command: 'npm test' })
  })

  it('maps Edit, MultiEdit and Write to diff cards', () => {
    expect(presentClaudeTool('Edit', { file_path: 'a.ts', old_string: 'x', new_string: 'y' }).diffs)
      .toEqual([{ path: 'a.ts', oldText: 'x', newText: 'y' }])
    expect(presentClaudeTool('MultiEdit', { file_path: 'a.ts', edits: [{ old_string: '1', new_string: '2' }, null] }).diffs)
      .toEqual([{ path: 'a.ts', oldText: '1', newText: '2' }])
    expect(presentClaudeTool('Write', { file_path: 'b.ts', content: 'new' }).diffs)
      .toEqual([{ path: 'b.ts', oldText: null, newText: 'new' }])
  })

  it('maps Read to a read card and MCP tools to generic cards', () => {
    expect(presentClaudeTool('Read', { file_path: 'c.ts' })).toEqual({ card: 'read', title: 'Read · c.ts', path: 'c.ts' })
    const mcp = presentClaudeTool('mcp__github__create_issue', { title: 't' })
    expect(mcp.card).toBe('generic')
    expect(mcp.title).toBe('github · create_issue')
  })

  it('falls back to a generic card when an edit lacks its path', () => {
    expect(presentClaudeTool('Edit', {}).card).toBe('generic')
  })

  it('summarizes todos as a checklist', () => {
    const todos = presentClaudeTool('TodoWrite', { todos: [{ content: 'a', status: 'completed' }, { content: 'b', status: 'pending' }] })
    expect(todos.input).toBe('[x] a\n[ ] b')
  })
})

describe('clip and toolResultText', () => {
  it('keeps head and tail of long text', () => {
    const clipped = clip('a'.repeat(60) + 'b'.repeat(60), 100)
    expect(clipped.startsWith('a'.repeat(60))).toBe(true)
    expect(clipped.endsWith('b'.repeat(40))).toBe(true)
    expect(clipped).toContain('[20 characters omitted]')
    expect(clip('short', 100)).toBe('short')
  })

  it('flattens tool_result content blocks', () => {
    expect(toolResultText('plain')).toBe('plain')
    expect(toolResultText([{ type: 'text', text: 'one' }, { type: 'image' }, { type: 'text', text: 'two' }])).toBe('one\n[image]\ntwo')
    expect(toolResultText(undefined)).toBe('')
  })
})

describe('ActivityRecorder', () => {
  it('settles every open tool run on a terminal path', () => {
    const sink = memorySink()
    const recorder = new ActivityRecorder(sink, 'claude', 'run')
    recorder.toolStart('t1', 'Bash', { card: 'terminal', title: 'x' })
    recorder.toolStart('t2', 'Read', { card: 'read', title: 'y' })
    recorder.toolEnd('t1', 'ok', 'done')
    recorder.settleAll('interrupted')
    expect(openToolIds(sink.records())).toEqual([])
    expect(sink.written.at(-1)).toEqual({ v: 1, id: 't2', phase: 'end', status: 'interrupted' })
  })

  it('records each agent session a run reports once, readable by later runs of the same agent', () => {
    const sink = memorySink()
    const recorder = new ActivityRecorder(sink, 'claude', 'run')
    recorder.session('s1', '/w', 'c1@u9', ['m1'])
    recorder.session('s1', '/w', 'c1@u9', ['m1'])
    recorder.session('s2', '/w', null, ['m1'])
    expect(new ActivityRecorder(sink, 'claude', 'next').sessions()).toMatchObject([
      { session: 's1', cwd: '/w', base: 'c1@u9', consumed: ['m1'] },
      { session: 's2', cwd: '/w', base: null, consumed: ['m1'] },
    ])
    expect(new ActivityRecorder(sink, 'codex', 'next').sessions()).toEqual([])
    expect(openToolIds(sink.records())).toEqual([])
  })

  it('ignores duplicate starts and ends', () => {
    const sink = memorySink()
    const recorder = new ActivityRecorder(sink, 'claude', 'run')
    recorder.toolStart('t1', 'Bash', { card: 'terminal', title: 'x' })
    recorder.toolStart('t1', 'Bash', { card: 'terminal', title: 'x' })
    recorder.toolEnd('t1', 'ok')
    recorder.toolEnd('t1', 'error')
    expect(sink.written).toHaveLength(2)
  })

  it('closes runs a crashed process left open in the log', () => {
    const sink = memorySink([
      { v: 1, id: 'old', phase: 'start', kind: 'tool', agent: 'claude', tool: 'Bash', card: 'terminal', title: 'x' },
      { v: 1, id: 'done', phase: 'start', kind: 'tool', agent: 'claude', tool: 'Bash', card: 'terminal', title: 'y' },
      { v: 1, id: 'done', phase: 'end', status: 'ok' },
    ])
    const recorder = new ActivityRecorder(sink, 'claude', 'run')
    expect(recorder.recoverInterrupted()).toBe(1)
    expect(sink.written).toEqual([{ v: 1, id: 'old', phase: 'end', status: 'interrupted' }])
  })

  it('reports a failing sink once and keeps running', () => {
    const failures: unknown[] = []
    const recorder = new ActivityRecorder({
      append: () => { throw new Error('session closed') },
      records: () => [],
    }, 'claude', 'run', error => { failures.push(error) })
    recorder.toolStart('t1', 'Bash', { card: 'terminal', title: 'x' })
    recorder.note('text', 'hello')
    recorder.settleAll('interrupted')
    expect(failures).toHaveLength(1)
  })

  it('skips blank notes and numbers the rest per run', () => {
    const sink = memorySink()
    const recorder = new ActivityRecorder(sink, 'claude', 'run')
    recorder.note('text', '  ')
    recorder.note('thinking', 'hmm')
    expect(sink.written).toEqual([{ v: 1, id: 'run:thinking:1', phase: 'start', kind: 'thinking', agent: 'claude', text: 'hmm' }])
  })
})
