import { describe, expect, it } from 'vitest'
import type { RequestMessage } from '@deepseek-ai/dsh-llm'
import { ActivityRecorder } from '../src/recorder.ts'
import type { ActivityRecord } from '../src/records.ts'
import type { ApprovalDecision, DecisionMode, Prompter } from '../src/interaction.ts'
import { codexSandbox, handleCodexRequest, type CodexRequestContext } from '../src/codex/approval.ts'
import { appServerInvocation, assertSupportedVersion, codexVersion } from '../src/codex/connection.ts'
import { codexTurnInput } from '../src/codex/history.ts'
import { completedCodexItem, diffHunks, displayCommand, presentCodexItem } from '../src/codex/present.ts'
import { CodexRunTranslator, codexUsage } from '../src/codex/translate.ts'
import { replayEnvelope } from '../src/history.ts'
import { CODEX_AGENT_PROVIDER } from '../src/codex/adapter.ts'

describe('command display', () => {
  it('unwraps the shell wrapper Codex adds', () => {
    expect(displayCommand(`"C:\\\\Windows\\\\System32\\\\WindowsPowerShell\\\\v1.0\\\\powershell.exe" -Command 'npm.cmd test'`)).toBe('npm.cmd test')
    expect(displayCommand(`powershell.exe -Command 'Write-Output ''hi'''`)).toBe("Write-Output 'hi'")
    expect(displayCommand(`/bin/bash -lc 'ls -la'`)).toBe('ls -la')
    expect(displayCommand('git status')).toBe('git status')
    expect(displayCommand('powershell.exe -Command "node -e \\"console.log(1)\\""')).toBe('node -e "console.log(1)"')
  })
})

describe('diff hunks', () => {
  it('splits a unified diff into old and new text per hunk', () => {
    const diff = '@@ -3,3 +3,3 @@\n   let total = 0\n-  for (let i = 1; i < n; i++) total += i\n+  for (let i = 1; i <= n; i++) total += i\n   return total\n'
    expect(diffHunks('math.js', diff)).toEqual([{
      path: 'math.js',
      oldText: '  let total = 0\n  for (let i = 1; i < n; i++) total += i\n  return total\n',
      newText: '  let total = 0\n  for (let i = 1; i <= n; i++) total += i\n  return total\n',
    }])
  })

  it('treats an added file as new text only', () => {
    expect(diffHunks('a.txt', '+hello\n+world')).toEqual([{ path: 'a.txt', oldText: null, newText: 'hello\nworld' }])
  })
})

describe('item presentation', () => {
  it('maps command, file change and MCP items to cards', () => {
    expect(presentCodexItem({ type: 'commandExecution', command: `powershell.exe -Command 'npm test'` }))
      .toEqual({ card: 'terminal', title: 'Shell · npm test', command: 'npm test' })
    const change = presentCodexItem({ type: 'fileChange', changes: [{ path: 'D:/w/a.js', kind: { type: 'update' }, diff: '@@ -1 +1 @@\n-a\n+b' }] })
    expect(change).toMatchObject({ card: 'diff', title: 'Edit · D:/w/a.js', diffs: [{ oldText: 'a', newText: 'b' }] })
    expect(presentCodexItem({ type: 'mcpToolCall', server: 'gh', tool: 'issue', arguments: { n: 1 } }))
      .toMatchObject({ card: 'generic', title: 'gh · issue' })
  })

  it('reports exit codes and declined items', () => {
    expect(completedCodexItem({ type: 'commandExecution', status: 'completed', exitCode: 0, aggregatedOutput: 'ok' })).toEqual({ status: 'ok', output: 'ok' })
    expect(completedCodexItem({ type: 'commandExecution', status: 'failed', exitCode: 2, aggregatedOutput: 'boom' })).toEqual({ status: 'error', output: 'Exit code 2\nboom' })
    expect(completedCodexItem({ type: 'fileChange', status: 'declined' })).toEqual({ status: 'denied' })
  })
})

describe('turn translation', () => {
  function run(denied: Set<string> = new Set()) {
    const written: ActivityRecord[] = []
    const recorder = new ActivityRecorder({ append: record => { written.push(record) }, records: () => written }, 'codex', 'run')
    let clock = 0
    const translator = new CodexRunTranslator(recorder, 'th', denied, undefined, () => (clock += 300))
    return { written, translator }
  }

  it('streams commentary as notes, cards tools, and keeps the final answer as the reply', () => {
    const { written, translator } = run()
    const send = (method: string, params: Record<string, unknown>) => translator.handle(method, { threadId: 'th', ...params })
    send('turn/started', { turn: { id: 't1' } })
    send('item/started', { item: { type: 'agentMessage', id: 'm1', phase: 'commentary', text: '' } })
    send('item/agentMessage/delta', { itemId: 'm1', delta: 'Checking ' })
    send('item/agentMessage/delta', { itemId: 'm1', delta: 'the tests.' })
    send('item/completed', { item: { type: 'agentMessage', id: 'm1', phase: 'commentary', text: 'Checking the tests.' } })
    send('item/started', { item: { type: 'commandExecution', id: 'c1', command: 'npm test', status: 'inProgress' } })
    send('item/completed', { item: { type: 'commandExecution', id: 'c1', command: 'npm test', status: 'completed', exitCode: 0, aggregatedOutput: 'pass' } })
    send('item/started', { item: { type: 'agentMessage', id: 'm2', phase: 'final_answer', text: '' } })
    send('item/agentMessage/delta', { itemId: 'm2', delta: 'All green.' })
    send('item/completed', { item: { type: 'agentMessage', id: 'm2', phase: 'final_answer', text: 'All green.' } })
    send('thread/tokenUsage/updated', { tokenUsage: { last: { inputTokens: 1000, cachedInputTokens: 800, outputTokens: 50, reasoningOutputTokens: 0 } } })
    send('turn/completed', { turn: { id: 't1', status: 'completed', error: null } })

    const notes = written.filter(record => record.phase === 'start' && record.kind === 'text').map(record => record.id)
    expect(notes).toHaveLength(2)
    expect(written.filter(record => record.phase === 'end' && record.status === 'superseded').map(record => record.id)).toEqual([notes[1]])
    expect(written.some(record => record.phase === 'end' && record.id === 'c1' && record.status === 'ok')).toBe(true)
    expect(translator.result).toEqual({
      answer: 'All green.',
      threadId: 'th',
      turnId: 't1',
      usage: { inputTokens: 200, outputTokens: 50, cacheReadTokens: 800 },
      error: undefined,
      interrupted: false,
    })
  })

  it('ignores other threads, marks user-declined items, and reports failures', () => {
    const { written, translator } = run(new Set(['c1']))
    translator.handle('item/started', { threadId: 'other', item: { type: 'commandExecution', id: 'x', command: 'ls' } })
    translator.handle('item/started', { threadId: 'th', item: { type: 'commandExecution', id: 'c1', command: 'rm -rf /' } })
    translator.handle('item/completed', { threadId: 'th', item: { type: 'commandExecution', id: 'c1', status: 'failed' } })
    translator.handle('turn/completed', { threadId: 'th', turn: { id: 't', status: 'failed', error: { message: 'usage limit reached' } } })
    expect(written.filter(record => record.phase === 'start').map(record => record.id)).toEqual(['c1'])
    expect(written.at(-1)).toMatchObject({ id: 'c1', status: 'denied' })
    expect(translator.result?.error).toBe('usage limit reached')
  })

  it('falls back to the last message when none is marked final', () => {
    const { translator } = run()
    translator.handle('item/completed', { threadId: 'th', item: { type: 'agentMessage', id: 'm', phase: null, text: 'Short title' } })
    translator.handle('turn/completed', { threadId: 'th', turn: { id: 't', status: 'completed' } })
    expect(translator.result?.answer).toBe('Short title')
  })

  it('converts Codex usage to DSH usage', () => {
    expect(codexUsage({ last: { inputTokens: 10, cachedInputTokens: 0, outputTokens: 2, reasoningOutputTokens: 1 } }))
      .toEqual({ inputTokens: 10, outputTokens: 2, reasoningTokens: 1 })
    expect(codexUsage(undefined)).toBeUndefined()
  })
})

describe('sandbox mapping', () => {
  it('maps DSH access modes to Codex sandbox and approval policy', () => {
    expect(codexSandbox('read-only', 'ask')).toEqual({ sandbox: 'read-only', approvalPolicy: 'on-request' })
    expect(codexSandbox('workspace-write', 'ask')).toEqual({ sandbox: 'workspace-write', approvalPolicy: 'on-request' })
    expect(codexSandbox('ask', 'ask')).toEqual({ sandbox: 'workspace-write', approvalPolicy: 'untrusted' })
    expect(codexSandbox('danger-full-access', 'ask')).toEqual({ sandbox: 'danger-full-access', approvalPolicy: 'never' })
    expect(codexSandbox('workspace-write', 'never').approvalPolicy).toBe('never')
  })
})

describe('server requests', () => {
  const signal = new AbortController().signal

  function context(decision: ApprovalDecision, mode: DecisionMode = 'workspace-write', items: Record<string, Record<string, unknown>> = {}) {
    const asked: string[] = []
    const granted: string[][] = []
    const steered: string[] = []
    const prompter: Prompter = {
      approve: async (prompt) => { asked.push(prompt.detail); return decision },
      ask: async questions => Object.fromEntries(questions.map(question => [question.question, 'Use SQLite'])),
    }
    const ctx: CodexRequestContext = {
      prompter,
      permissions: { cwd: '/w', accessMode: () => mode, approvalPolicy: () => 'ask' },
      item: id => items[id],
      grants: new Set(),
      grant: (rules) => { granted.push([...rules]); for (const rule of rules) ctx.grants.add(rule) },
      denied: new Set(),
      steer: (text) => { steered.push(text) },
    }
    return { ctx, asked, granted, steered }
  }

  it('asks for a command and remembers an always-allow', async () => {
    const { ctx, asked, granted } = context({ kind: 'always' })
    const params = { itemId: 'c1', command: `powershell.exe -Command 'npm test'` }
    expect(await handleCodexRequest(ctx, 'item/commandExecution/requestApproval', params, signal)).toEqual({ decision: 'acceptForSession' })
    expect(asked).toEqual(['$ npm test'])
    expect(granted).toEqual([['Shell(npm test)']])
    expect(await handleCodexRequest(ctx, 'item/commandExecution/requestApproval', { ...params, itemId: 'c2' }, signal)).toEqual({ decision: 'accept' })
    expect(asked).toHaveLength(1)
  })

  it('declines a rejected command and marks it denied', async () => {
    const { ctx, steered } = context({ kind: 'reject' })
    expect(await handleCodexRequest(ctx, 'item/commandExecution/requestApproval', { itemId: 'c1', command: 'rm x' }, signal)).toEqual({ decision: 'decline' })
    expect(ctx.denied.has('c1')).toBe(true)
    expect(steered).toEqual([])
  })

  it('passes rejection feedback to the running turn', async () => {
    const { ctx, steered } = context({ kind: 'reject', feedback: 'use built-ins instead' })
    await handleCodexRequest(ctx, 'item/commandExecution/requestApproval', { itemId: 'c1', command: 'npm i lodash' }, signal)
    expect(steered).toEqual(['The user rejected that action and said: use built-ins instead'])
  })

  it('follows the access mode for file changes', async () => {
    const items = { f1: { changes: [{ path: '/w/a.js' }] }, f2: { changes: [{ path: '/etc/hosts' }] } }
    expect(await handleCodexRequest(context({ kind: 'reject' }, 'workspace-write', items).ctx, 'item/fileChange/requestApproval', { itemId: 'f1' }, signal))
      .toEqual({ decision: 'accept' })
    expect(await handleCodexRequest(context({ kind: 'once' }, 'read-only', items).ctx, 'item/fileChange/requestApproval', { itemId: 'f1' }, signal))
      .toEqual({ decision: 'decline' })
    const outside = context({ kind: 'always' }, 'workspace-write', items)
    expect(await handleCodexRequest(outside.ctx, 'item/fileChange/requestApproval', { itemId: 'f2' }, signal)).toEqual({ decision: 'acceptForSession' })
    expect(outside.granted).toEqual([['Edit(/etc)']])
  })

  it('answers Codex questions through DSH and declines MCP elicitation', async () => {
    const { ctx } = context({ kind: 'once' })
    expect(await handleCodexRequest(ctx, 'item/tool/requestUserInput', {
      questions: [{ id: 'db', question: 'Which DB?', header: 'DB', options: [{ label: 'Use SQLite' }] }],
    }, signal)).toEqual({ answers: { db: { answers: ['Use SQLite'] } } })
    expect(await handleCodexRequest(ctx, 'mcpServer/elicitation/request', {}, signal)).toMatchObject({ action: 'decline' })
  })
})

describe('connection helpers', () => {
  it('wraps a Windows npm shim through cmd.exe without putting the path in the command tail', () => {
    const invocation = appServerInvocation('C:/npm/codex.cmd', {}, 'win32', 'C:/Windows/cmd.exe')
    expect(invocation.argv).toEqual(['C:/Windows/cmd.exe', '/d', '/v:off', '/s', '/c', '%DSH_CODEX_APP_SERVER_EXECUTABLE%', 'app-server', '--stdio'])
    expect(invocation.env).toMatchObject({ DSH_CODEX_APP_SERVER_EXECUTABLE: '"C:/npm/codex.cmd"', CODEX_INTERNAL_ORIGINATOR_OVERRIDE: 'agents-plugin-dsh' })
    expect(appServerInvocation('/usr/bin/codex', {}, 'linux').argv).toEqual(['/usr/bin/codex', 'app-server', '--stdio'])
  })

  it('checks the Codex version from the user agent', () => {
    expect(codexVersion('agents-plugin-dsh/0.174.0 (Windows 10.0; x86_64)')).toEqual([0, 174, 0])
    expect(() => assertSupportedVersion('x/0.100.0 (Linux)')).toThrow(/older/)
    expect(() => assertSupportedVersion('something else')).not.toThrow()
  })
})

describe('codex checkpoints', () => {
  it('forks from the stored thread and turn', () => {
    const checkpoint = replayEnvelope({ kind: 'codex-agent', version: 1, threadId: 'th', turnId: 't1', cwd: '/w' })
    const messages = [
      { role: 'user', id: 'u1', source: { kind: 'user' }, content: [{ type: 'text', text: 'one' }] },
      { role: 'assistant', id: 'a1', source: { kind: 'model', provider: CODEX_AGENT_PROVIDER, model: 'm', replayState: checkpoint }, content: [{ type: 'text', text: 'done' }] },
      { role: 'user', id: 'u2', source: { kind: 'user' }, content: [{ type: 'text', text: 'two' }] },
    ] as unknown as RequestMessage[]
    expect(codexTurnInput(messages, CODEX_AGENT_PROVIDER, '/w')).toEqual({ prompt: 'two', images: [], consumed: ['u2'], resume: checkpoint.response })
    expect(codexTurnInput(messages, CODEX_AGENT_PROVIDER, '/w', false).handoff).toContain('Assistant:\ndone')
  })

  it('forks a stopped run through its interrupted turn and sends only the new message', () => {
    const checkpoint = replayEnvelope({ kind: 'codex-agent', version: 1, threadId: 'th', turnId: 't1', cwd: '/w' })
    const messages = [
      { role: 'user', id: 'u1', source: { kind: 'user' }, content: [{ type: 'text', text: 'one' }] },
      { role: 'assistant', id: 'a1', source: { kind: 'model', provider: CODEX_AGENT_PROVIDER, model: 'm', replayState: checkpoint }, content: [{ type: 'text', text: 'done' }] },
      { role: 'user', id: 'u2', source: { kind: 'user' }, content: [{ type: 'text', text: 'plan' }] },
      { role: 'user', id: 'u3', source: { kind: 'user' }, content: [{ type: 'text', text: 'continue' }] },
    ] as unknown as RequestMessage[]
    const stopped = { session: 'th2', turn: 't2', cwd: '/w', base: 'th@t1', consumed: ['u2'] }
    const input = codexTurnInput(messages, CODEX_AGENT_PROVIDER, '/w', true, [stopped])
    expect(input).toEqual({
      prompt: 'continue', images: [], consumed: ['u3'], stopped: true, stoppedRequest: 'plan',
      resume: { kind: 'codex-agent', version: 1, threadId: 'th2', turnId: 't2', cwd: '/w' },
    })
    // Without a turn id there is no point to fork at, so the run starts over from the checkpoint.
    const { turn: _turn, ...noTurn } = stopped
    expect(codexTurnInput(messages, CODEX_AGENT_PROVIDER, '/w', true, [noTurn]).resume?.threadId).toBe('th')
  })
})
