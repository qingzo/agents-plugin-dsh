import { describe, expect, it } from 'vitest'
import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk'
import type { RequestMessage } from '@deepseek-ai/dsh-llm'
import { ActivityRecorder } from '../src/recorder.ts'
import type { ActivityRecord } from '../src/records.ts'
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
import { composePrompt, renderAuxiliary, replayEnvelope, turnInput } from '../src/claude/history.ts'
import { ClaudeRunTranslator } from '../src/claude/translate.ts'
import { claudeEffort } from '../src/claude/adapter.ts'
import { CLAUDE_AGENT_PROVIDER } from '../src/claude/adapter.ts'

function translator(denied: Set<string> = new Set()) {
  const written: ActivityRecord[] = []
  const recorder = new ActivityRecorder({ append: record => { written.push(record) }, records: () => written }, 'claude', 'run')
  return { written, recorder, translator: new ClaudeRunTranslator(recorder, denied) }
}

function assistant(content: unknown[], uuid = 'a1', parent: string | null = null): SDKMessage {
  return { type: 'assistant', message: { content }, parent_tool_use_id: parent, uuid, session_id: 's1' } as unknown as SDKMessage
}

function toolResult(id: string, content: unknown, isError = false): SDKMessage {
  return {
    type: 'user',
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content, is_error: isError }] },
    parent_tool_use_id: null,
  } as unknown as SDKMessage
}

function result(fields: Record<string, unknown> = {}): SDKMessage {
  return {
    type: 'result', subtype: 'success', is_error: false, result: 'final', session_id: 's2',
    usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 3 }, ...fields,
  } as unknown as SDKMessage
}

describe('ClaudeRunTranslator', () => {
  it('turns narration before a tool into a note and keeps the last text as the answer', () => {
    const { written, translator: run } = translator()
    run.handle(assistant([{ type: 'text', text: 'Let me run the tests.' }], 'a1'))
    run.handle(assistant([{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'npm test' } }], 'a2'))
    run.handle(toolResult('t1', 'all green'))
    run.handle(assistant([{ type: 'text', text: 'All tests pass.' }], 'a3'))
    run.handle(result())
    expect(written.map(record => record.phase === 'start' ? record.kind : record.phase === 'end' ? `end:${record.status}` : record.phase))
      .toEqual(['text', 'tool', 'end:ok'])
    expect(run.result).toEqual({
      answer: 'All tests pass.',
      sessionId: 's2',
      assistantUuid: 'a3',
      usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 3 },
      error: undefined,
    })
  })

  it('marks denied and failed tool runs', () => {
    const { written, translator: run } = translator(new Set(['t1']))
    run.handle(assistant([
      { type: 'tool_use', id: 't1', name: 'Write', input: { file_path: 'a', content: 'x' } },
      { type: 'tool_use', id: 't2', name: 'Bash', input: { command: 'false' } },
    ]))
    run.handle(toolResult('t1', 'denied', true))
    run.handle(toolResult('t2', 'exit 1', true))
    expect(written.flatMap(record => record.phase === 'end' ? [record.status] : []))
      .toEqual(['denied', 'error'])
  })

  it('records subagent work as nested activity without touching the answer', () => {
    const { written, translator: run } = translator()
    run.handle(assistant([{ type: 'tool_use', id: 'task', name: 'Task', input: { description: 'explore' } }], 'a1'))
    run.handle(assistant([{ type: 'text', text: 'sub narration' }, { type: 'tool_use', id: 'n1', name: 'Grep', input: { pattern: 'x' } }], 'sub', 'task'))
    run.handle(result({ result: 'top answer' }))
    expect(written.flatMap(record => record.phase === 'start' && record.kind !== 'grant' && record.kind !== 'session' ? [record.parent] : []))
      .toEqual([undefined, 'task', 'task'])
    expect(run.result?.answer).toBe('top answer')
  })

  it('reports a failed turn', () => {
    const { translator: run } = translator()
    run.handle(result({ subtype: 'error_max_turns', is_error: true, errors: ['too many turns'] }))
    expect(run.result?.error).toBe('too many turns')
  })
})

function user(text: string, kind: string | undefined = 'user'): RequestMessage {
  return {
    role: 'user', id: `u-${text}`, content: [{ type: 'text', text }],
    ...(kind === undefined ? {} : { source: { kind } }),
  } as unknown as RequestMessage
}

function reply(text: string, provider: string, replayState?: unknown): RequestMessage {
  return {
    role: 'assistant', id: `a-${text}`, content: [{ type: 'text', text }],
    source: { kind: 'model', provider, model: 'm', ...(replayState === undefined ? {} : { replayState }) },
  } as unknown as RequestMessage
}

const system = { role: 'system', id: 's', content: [{ type: 'text', text: 'DSH system' }], source: { kind: 'system-prompt' } } as unknown as RequestMessage
const checkpoint = replayEnvelope({ kind: 'claude-code-agent', version: 1, claudeSessionId: 'c1', assistantUuid: 'u9', cwd: '/w' })

describe('turnInput', () => {
  it('sends only user-authored messages of a first turn, dropping harness reminders', () => {
    expect(turnInput([system, user('fix the bug'), user('<system-reminder>ctx', 'context')], CLAUDE_AGENT_PROVIDER, '/w'))
      .toEqual({ prompt: 'fix the bug', images: [], consumed: ['u-fix the bug'] })
  })

  it('resumes from the checkpoint on the latest assistant message', () => {
    const input = turnInput([system, user('one'), reply('done', CLAUDE_AGENT_PROVIDER, checkpoint), user('two')], CLAUDE_AGENT_PROVIDER, '/w')
    expect(input).toEqual({ prompt: 'two', images: [], consumed: ['u-two'], resume: checkpoint.response })
  })

  it('hands off history when the last answer came from another model', () => {
    const input = turnInput([system, user('one'), reply('from deepseek', 'deepseek'), user('two')], CLAUDE_AGENT_PROVIDER, '/w')
    expect(input.resume).toBeUndefined()
    expect(input.handoff).toBe('User:\none\n\nAssistant:\nfrom deepseek')
    expect(composePrompt(input)).toContain('<previous-conversation>')
    expect(composePrompt(input).endsWith('two')).toBe(true)
  })

  it('resumes past a stopped turn and hands off only what came after the checkpoint', () => {
    const stopped = reply('partial', CLAUDE_AGENT_PROVIDER)
    const input = turnInput(
      [system, user('one'), reply('done', CLAUDE_AGENT_PROVIDER, checkpoint), user('two'), stopped, user('three')],
      CLAUDE_AGENT_PROVIDER,
      '/w',
    )
    expect(input.resume).toEqual(checkpoint.response)
    expect(input.handoff).toBe('User:\ntwo\n\nAssistant:\npartial')
    expect(input.prompt).toBe('three')
    expect(composePrompt(input)).toContain('after your last completed reply')
  })

  it('does not resume in another working directory or when resume is disabled', () => {
    const messages = [user('one'), reply('done', CLAUDE_AGENT_PROVIDER, checkpoint), user('two')]
    expect(turnInput(messages, CLAUDE_AGENT_PROVIDER, '/other').resume).toBeUndefined()
    expect(turnInput(messages, CLAUDE_AGENT_PROVIDER, '/w', false).handoff).toContain('Assistant:\ndone')
  })

  describe('after a stopped run', () => {
    // Turn 2 answered; turn 3 ("plan") was stopped after Claude forked session s3 from turn 2.
    const history = [system, user('one'), reply('done', CLAUDE_AGENT_PROVIDER, checkpoint), user('plan'), user('<system-reminder>ctx', 'context')]
    const stoppedRun = { session: 's3', cwd: '/w', base: 'c1@u9', consumed: ['u-plan'] }

    it('continues the stopped session with only the new message', () => {
      const input = turnInput([...history, user('continue')], CLAUDE_AGENT_PROVIDER, '/w', true, [stoppedRun])
      expect(input).toEqual({
        prompt: 'continue', images: [], consumed: ['u-continue'], stopped: true, stoppedRequest: 'plan',
        resume: { kind: 'claude-code-agent', version: 1, claudeSessionId: 's3', cwd: '/w' },
      })
      const prompt = composePrompt(input)
      expect(prompt).toMatch(/^\[The user stopped your previous turn before you finished\. The work above in this conversation is yours/)
      // Repeated in case the run was stopped before its request was stored.
      expect(prompt).toContain('<stopped-request>\nplan\n</stopped-request>')
      expect(prompt.endsWith('\n\ncontinue')).toBe(true)
    })

    it('follows a chain of stopped runs', () => {
      const again = { session: 's4', cwd: '/w', base: 's3@', consumed: ['u-continue'] }
      const input = turnInput([...history, user('continue'), user('go on')], CLAUDE_AGENT_PROVIDER, '/w', true, [stoppedRun, again])
      expect(input.resume?.claudeSessionId).toBe('s4')
      expect(input.prompt).toBe('go on')
      expect(input.stoppedRequest).toBe('plan\n\ncontinue')
    })

    it('starts over from the checkpoint on a retry with no new message', () => {
      const input = turnInput(history, CLAUDE_AGENT_PROVIDER, '/w', true, [stoppedRun])
      expect(input.resume).toEqual(checkpoint.response)
      expect(input.stopped).toBeUndefined()
      expect(input.prompt).toBe('plan')
    })

    it('ignores a run from another checkpoint, an edited message or another directory', () => {
      const next = [...history, user('continue')]
      for (const run of [
        { ...stoppedRun, base: 'c0@u1' },
        { ...stoppedRun, consumed: ['u-edited plan'] },
        { ...stoppedRun, cwd: '/other' },
      ]) {
        const input = turnInput(next, CLAUDE_AGENT_PROVIDER, '/w', true, [run])
        expect(input.resume).toEqual(checkpoint.response)
        expect(input.prompt).toBe('plan\n\ncontinue')
      }
    })

    it('does not continue when resume is disabled', () => {
      const input = turnInput([...history, user('continue')], CLAUDE_AGENT_PROVIDER, '/w', false, [stoppedRun])
      expect(input.resume).toBeUndefined()
      expect(input.stopped).toBeUndefined()
    })

    it('continues a stopped first turn that had no checkpoint', () => {
      const first = { session: 's1', cwd: '/w', base: null, consumed: ['u-plan'] }
      const input = turnInput([system, user('plan'), user('continue')], CLAUDE_AGENT_PROVIDER, '/w', true, [first])
      expect(input.resume?.claudeSessionId).toBe('s1')
      expect(input.prompt).toBe('continue')
    })
  })

  it('renders auxiliary requests with their system prompt', () => {
    expect(renderAuxiliary([system, user('title this')])).toEqual({ system: 'DSH system', prompt: 'title this' })
  })
})


describe('claudeEffort', () => {
  it('passes a DSH effort pick through and leaves Claude Code its own setting otherwise', () => {
    expect(claudeEffort('xhigh')).toBe('xhigh')
    expect(claudeEffort('max')).toBe('max')
    expect(claudeEffort(undefined)).toBeUndefined()
    expect(claudeEffort('minimal')).toBeUndefined()
  })
})
