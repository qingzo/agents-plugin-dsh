import { describe, expect, it } from 'vitest'
import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk'
import type { RequestMessage } from '@deepseek-ai/dsh-llm'
import { accessModeOf } from '../src/host.ts'
import { ActivityRecorder } from '../src/recorder.ts'
import { grantedRules, type ActivityRecord } from '../src/records.ts'
import {
  APPROVAL_LABELS,
  alwaysRules,
  answerText,
  approvalReason,
  createCanUseTool,
  decisionFromAnswer,
  insideWorkspace,
  preDecision,
  type ApprovalDecision,
  type DecisionMode,
  type Prompter,
} from '../src/claude/approval.ts'
import { composePrompt, turnInput } from '../src/claude/history.ts'
import { ClaudeRunTranslator, contextUsage } from '../src/claude/translate.ts'
import { CLAUDE_AGENT_PROVIDER } from '../src/claude/adapter.ts'

function recorderInto(written: ActivityRecord[]): ActivityRecorder {
  return new ActivityRecorder({ append: record => { written.push(record) }, records: () => written }, 'claude', 'run')
}

function message(fields: Record<string, unknown>): SDKMessage {
  return fields as unknown as SDKMessage
}

describe('streamed answers', () => {
  it('streams narration into notes and hides the note that became the answer', () => {
    const written: ActivityRecord[] = []
    let clock = 0
    const run = new ClaudeRunTranslator(recorderInto(written), new Set(), undefined, () => clock)
    const event = (payload: unknown) => run.handle(message({ type: 'stream_event', event: payload, parent_tool_use_id: null, uuid: 'x', session_id: 's' }))
    const textBlock = (text: string) => {
      event({ type: 'content_block_start', content_block: { type: 'text' } })
      for (const piece of text.split(' ')) {
        clock += 300
        event({ type: 'content_block_delta', delta: { type: 'text_delta', text: `${piece} ` } })
      }
      event({ type: 'content_block_stop' })
    }
    const assistant = (content: unknown[], uuid: string) =>
      run.handle(message({ type: 'assistant', message: { content }, parent_tool_use_id: null, uuid, session_id: 's' }))

    textBlock('checking the tests')
    assistant([{ type: 'text', text: 'checking the tests' }], 'a1')
    assistant([{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'npm test' } }], 'a2')
    run.handle(message({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] }, parent_tool_use_id: null }))
    textBlock('all green')
    assistant([{ type: 'text', text: 'all green' }], 'a3')
    run.handle(message({ type: 'result', subtype: 'success', is_error: false, result: 'all green', session_id: 's2', usage: {} }))

    const narration = written.find(record => record.phase === 'start' && record.kind === 'text')
    const streamedText = written.flatMap(record => record.phase === 'delta' && record.id === narration?.id ? [record.text] : []).join('')
    expect(streamedText).toBe('checking the tests ')
    const superseded = written.flatMap(record => record.phase === 'end' && record.status === 'superseded' ? [record.id] : [])
    expect(superseded).toHaveLength(1)
    expect(superseded[0]).not.toBe(narration?.id)
    expect(run.result?.answer).toBe('all green')
  })
})

describe('turn input images', () => {
  it('sends new images as attachments and keeps offloaded ones as text', () => {
    const attachment = { id: 'img1', mediaType: 'image/png' }
    const user = {
      role: 'user', id: 'u', source: { kind: 'user' },
      content: [{ type: 'text', text: 'what is this' }, { type: 'image', attachment }, { type: 'image', attachment, offloaded: true }],
    } as unknown as RequestMessage
    const input = turnInput([user], CLAUDE_AGENT_PROVIDER, '/w')
    expect(input.images).toEqual([attachment])
    expect(input.prompt).toBe('what is this\n[image omitted]')
  })
})

describe('permission decisions', () => {
  const base = { cwd: '/w', policy: 'ask' as const }

  it('follows the DSH access mode for edits', () => {
    expect(preDecision('Edit', { file_path: '/w/a.ts' }, { ...base, mode: 'read-only' })).toBe('deny-read-only')
    expect(preDecision('Edit', { file_path: '/w/a.ts' }, { ...base, mode: 'workspace-write' })).toBe('allow')
    expect(preDecision('Edit', { file_path: '/etc/hosts' }, { ...base, mode: 'workspace-write' })).toBe('ask')
    expect(preDecision('Write', { file_path: '/etc/hosts' }, { ...base, mode: 'danger-full-access' })).toBe('allow')
    expect(preDecision('Edit', { file_path: '/w/a.ts' }, { ...base, mode: 'ask' })).toBe('ask')
  })

  it('asks for commands unless full access, and honors a never policy', () => {
    expect(preDecision('Bash', { command: 'ls' }, { ...base, mode: 'workspace-write' })).toBe('ask')
    expect(preDecision('Bash', { command: 'ls' }, { ...base, mode: 'danger-full-access' })).toBe('allow')
    expect(preDecision('Bash', { command: 'ls' }, { cwd: '/w', mode: 'workspace-write', policy: 'never' })).toBe('deny-policy')
  })

  it('treats paths outside the workspace as outside', () => {
    expect(insideWorkspace('/w', 'a/b.ts')).toBe(true)
    expect(insideWorkspace('/w', '/w')).toBe(true)
    expect(insideWorkspace('/w', '../x')).toBe(false)
    expect(insideWorkspace('/w', '/w2/x')).toBe(false)
  })

  it('grants the CLI suggestion, else the narrowest rule', () => {
    expect(alwaysRules('Bash', { command: 'npm test' }, [
      { type: 'addRules', rules: [{ toolName: 'Bash', ruleContent: 'npm test:*' }], behavior: 'allow', destination: 'session' },
    ])).toEqual(['Bash(npm test:*)'])
    expect(alwaysRules('Bash', { command: 'npm test' }, undefined)).toEqual(['Bash(npm test)'])
    expect(alwaysRules('WebFetch', { url: 'https://x' }, [])).toEqual(['WebFetch'])
  })

  it('maps question answers to decisions', () => {
    expect(decisionFromAnswer([APPROVAL_LABELS.once], undefined)).toEqual({ kind: 'once' })
    expect(decisionFromAnswer([APPROVAL_LABELS.always], undefined)).toEqual({ kind: 'always' })
    expect(decisionFromAnswer([APPROVAL_LABELS.reject], undefined)).toEqual({ kind: 'reject' })
    expect(decisionFromAnswer([], 'use pnpm instead')).toEqual({ kind: 'reject', feedback: 'use pnpm instead' })
    expect(answerText(['A', 'B'], ' more ')).toBe('A, B, more')
    expect(answerText([], undefined)).toBe('(skipped)')
  })

  it('builds the approval sentence from the CLI title and the command', () => {
    expect(approvalReason('Bash', { command: 'rm -rf build' }, { title: 'Claude wants to run a command' }))
      .toBe('Claude wants to run a command\n$ rm -rf build')
    expect(approvalReason('Bash', { command: 'npm test', description: 'Run tests' }, {})).toBe('Run tests\n$ npm test')
    expect(approvalReason('Edit', { file_path: 'a.ts' }, { displayName: 'Edit file' })).toBe('Claude Code · Edit file\na.ts')
  })
})

describe('canUseTool bridge', () => {
  const signal = new AbortController().signal
  const options = { signal, toolUseID: 't1', requestId: 'r1' }

  function bridge(decision: ApprovalDecision, mode: DecisionMode = 'workspace-write') {
    const asked: string[] = []
    const granted: string[][] = []
    const denied = new Set<string>()
    const prompter: Prompter = {
      approve: async (prompt) => { asked.push(prompt.heading); return decision },
      ask: async questions => Object.fromEntries(questions.map(question => [question.question, 'Option A'])),
    }
    const canUseTool = createCanUseTool(
      prompter,
      { cwd: '/w', accessMode: () => mode, approvalPolicy: () => 'ask' },
      denied,
      rules => { granted.push([...rules]) },
    )
    return { canUseTool, asked, granted, denied }
  }

  it('lets workspace edits through without asking', async () => {
    const { canUseTool, asked } = bridge({ kind: 'reject' })
    expect((await canUseTool('Edit', { file_path: '/w/a.ts' }, options))?.behavior).toBe('allow')
    expect(asked).toEqual([])
  })

  it('records an always-allow grant and passes it to the CLI session', async () => {
    const { canUseTool, granted } = bridge({ kind: 'always' })
    expect(await canUseTool('Bash', { command: 'npm test' }, options)).toMatchObject({
      behavior: 'allow',
      updatedPermissions: [{ type: 'addRules', rules: [{ toolName: 'Bash', ruleContent: 'npm test' }] }],
    })
    expect(granted).toEqual([['Bash(npm test)']])
  })

  it('passes rejection feedback to the model and marks the card denied', async () => {
    const { canUseTool, denied } = bridge({ kind: 'reject', feedback: 'use pnpm' })
    expect(await canUseTool('Bash', { command: 'npm i' }, options))
      .toMatchObject({ behavior: 'deny', message: expect.stringContaining('use pnpm') })
    expect(denied.has('t1')).toBe(true)
  })

  it('refuses edits in read-only mode without asking', async () => {
    const { canUseTool, asked, denied } = bridge({ kind: 'once' }, 'read-only')
    expect((await canUseTool('Write', { file_path: '/w/a.ts' }, options))?.behavior).toBe('deny')
    expect(asked).toEqual([])
    expect(denied.has('t1')).toBe(true)
  })

  it('answers AskUserQuestion through DSH questions', async () => {
    const { canUseTool } = bridge({ kind: 'once' })
    expect(await canUseTool('AskUserQuestion', { questions: [{ question: 'Which DB?', header: 'DB', options: [] }] }, options))
      .toMatchObject({ behavior: 'allow', updatedInput: { answers: { 'Which DB?': 'Option A' } } })
  })

  it('fails closed when the prompter throws', async () => {
    const denied = new Set<string>()
    const prompter: Prompter = { approve: async () => { throw new Error('boom') }, ask: async () => 'unavailable' }
    const canUseTool = createCanUseTool(prompter, { cwd: '/w', accessMode: () => 'workspace-write', approvalPolicy: () => 'ask' }, denied, () => {})
    expect((await canUseTool('Bash', { command: 'ls' }, options))?.behavior).toBe('deny')
    expect(denied.has('t1')).toBe(true)
  })
})

describe('steering', () => {
  it('settles the tool a steer interrupted as interrupted, not as an error', () => {
    const written: ActivityRecord[] = []
    const run = new ClaudeRunTranslator(recorderInto(written), new Set())
    run.handle(message({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'sleep 60' } }] }, parent_tool_use_id: null, uuid: 'a1', session_id: 's' }))
    run.interrupting()
    run.handle(message({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'Interrupted', is_error: true }] }, parent_tool_use_id: null }))
    expect(written.at(-1)).toMatchObject({ id: 't1', phase: 'end', status: 'interrupted' })
    expect(run.partial()).toMatchObject({ assistantUuid: 'a1', error: undefined })
  })

  it('tells the resumed session that the user interrupted it', () => {
    const steeredCheckpoint = { response: { kind: 'claude-code-agent', version: 1, claudeSessionId: 'c', cwd: '/w', steered: true } }
    const history = [
      { role: 'user', id: 'u1', source: { kind: 'user' }, content: [{ type: 'text', text: 'run it' }] },
      { role: 'assistant', id: 'a1', source: { kind: 'model', provider: CLAUDE_AGENT_PROVIDER, model: 'm', replayState: steeredCheckpoint }, content: [{ type: 'text', text: 'paused' }] },
      { role: 'user', id: 'u2', source: { kind: 'user' }, content: [{ type: 'text', text: 'stop, count lines instead' }] },
    ] as unknown as RequestMessage[]
    const input = turnInput(history, CLAUDE_AGENT_PROVIDER, '/w')
    expect(input.resume?.steered).toBe(true)
    expect(composePrompt(input)).toMatch(/^\[The user interrupted your previous work/)
    expect(composePrompt(input).endsWith('stop, count lines instead')).toBe(true)
  })
})

describe('context usage', () => {
  it('reports the last call as context fill and the whole turn as output', () => {
    expect(contextUsage(
      { input_tokens: 5, cache_read_input_tokens: 40_000, cache_creation_input_tokens: 2_000, output_tokens: 50 },
      { input_tokens: 30, cache_read_input_tokens: 160_000, cache_creation_input_tokens: 9_000, output_tokens: 900 },
    )).toEqual({ inputTokens: 5, cacheReadTokens: 40_000, cacheWriteTokens: 2_000, outputTokens: 900 })
    expect(contextUsage(undefined, { input_tokens: 3, output_tokens: 4 })).toEqual({ inputTokens: 3, outputTokens: 4 })
  })
})

describe('grants and session state', () => {
  it('collects always-allow rules per agent', () => {
    expect(grantedRules([
      { v: 1, id: 'g1', phase: 'start', kind: 'grant', agent: 'claude', rules: ['Bash(npm test)'] },
      { v: 1, id: 'g2', phase: 'start', kind: 'grant', agent: 'codex', rules: ['x'] },
      { v: 1, id: 'g3', phase: 'start', kind: 'grant', agent: 'claude', rules: ['Bash(npm test)', 'WebFetch'] },
    ], 'claude')).toEqual(['Bash(npm test)', 'WebFetch'])
  })

  it('reads the newest access mode from the session log', () => {
    const events = [
      { type: 'sandbox/mode', data: { mode: 'workspace-write' } },
      { type: 'turn/start', data: {} },
      { type: 'sandbox/mode', data: { mode: 'read-only' } },
    ]
    const session = { header: {}, seq: events.length, eventAt: (seq: number) => events[seq], ownEvents: () => events }
    expect(accessModeOf(session)).toBe('read-only')
    expect(accessModeOf({ ...session, seq: 2 })).toBe('workspace-write')
    expect(accessModeOf({ ...session, seq: 0 })).toBeUndefined()
  })

  it('degrades to no cards when the log cannot be read', () => {
    const failures: unknown[] = []
    const recorder = new ActivityRecorder(
      { append: () => {}, records: () => { throw new Error('gone') } },
      'claude',
      'run',
      error => { failures.push(error) },
    )
    expect(recorder.recoverInterrupted()).toBe(0)
    expect(recorder.grants()).toEqual([])
    expect(failures).toHaveLength(1)
  })
})
