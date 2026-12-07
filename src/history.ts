/**
 * Turn input and continuity shared by native agent routes.
 *
 * A native agent owns its own conversation (tool calls, results, compaction), so
 * a continuing turn resumes the agent's session instead of replaying DSH
 * history. Each turn forks from the exact checkpoint DSH recorded, so DSH edits
 * and regenerations continue from the matching point rather than the agent's latest.
 */

import type { ContentBlock, ImageBlock, RequestMessage } from '@deepseek-ai/dsh-llm'

/** Durable image reference owned by the DSH attachment service. */
export type ImageAttachmentRef = ImageBlock['attachment']

/** Fields every route checkpoint carries. */
export interface Checkpoint {
  /** Agent sessions are stored per working directory; a different cwd cannot resume. */
  readonly cwd: string
  /** The turn ended because the user sent a steering message while it ran. */
  readonly steered?: true
}

/** Wrap a checkpoint in the envelope a `finish` chunk carries. */
export function replayEnvelope<S extends Checkpoint>(state: S): { readonly response: S } {
  return { response: state }
}

/** The checkpoint object inside a stored replay envelope, if any. */
export function envelopeResponse(value: unknown): Record<string, unknown> | undefined {
  if (value === null || typeof value !== 'object') return undefined
  const response = (value as Record<string, unknown>).response
  return response === null || typeof response !== 'object' ? undefined : response as Record<string, unknown>
}

/**
 * Find the newest assistant message that carries a usable checkpoint. Stopped or
 * failed turns have none, so the search continues past them.
 * @returns its index and checkpoint, or undefined when no turn here can be resumed.
 */
export function latestCheckpoint<S extends Checkpoint>(
  messages: readonly RequestMessage[],
  provider: string,
  parse: (replayState: unknown) => S | undefined,
): { readonly index: number; readonly state: S } | undefined {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (message?.role !== 'assistant') continue
    const source = message.source
    if (source.kind !== 'model' || source.provider !== provider) continue
    const state = parse(source.replayState)
    if (state !== undefined) return { index, state }
  }
  return undefined
}

/** A user-authored message, as opposed to a harness-injected reminder or context. */
function isUserAuthored(message: RequestMessage): boolean {
  if (message.role !== 'user') return false
  const source = (message as { readonly source?: { readonly kind?: string } }).source
  return source === undefined || source.kind === 'user'
}

function blockText(block: ContentBlock): string {
  switch (block.type) {
    case 'text':
      return block.text
    case 'image':
      return '[earlier image omitted]'
    case 'tool-call':
      return `[called tool ${block.name}]`
    default:
      return ''
  }
}

function messageText(message: RequestMessage): string {
  return message.content.map(block => blockText(block as ContentBlock)).filter(text => text.length > 0).join('\n')
}

function render(message: RequestMessage): string | undefined {
  switch (message.role) {
    case 'user':
      return isUserAuthored(message) ? `User:\n${messageText(message)}` : undefined
    case 'assistant': {
      const text = message.content
        .filter(block => block.type === 'text' || block.type === 'tool-call')
        .map(block => blockText(block as ContentBlock))
        .join('\n')
      return text.length === 0 ? undefined : `Assistant:\n${text}`
    }
    case 'tool': {
      const text = messageText(message)
      return `Tool result:\n${text.length > 2_000 ? `${text.slice(0, 2_000)}…` : text}`
    }
    default:
      return undefined
  }
}

/** What the CLI receives for one DSH turn. */
export interface TurnInput<S extends Checkpoint = Checkpoint> {
  /** The user's new message(s) for this turn. */
  readonly prompt: string
  /** Images attached to the new message(s), sent to the CLI as image blocks. */
  readonly images: readonly ImageAttachmentRef[]
  /** Ids of the DSH messages that make up {@link prompt}. */
  readonly consumed: readonly string[]
  /** Earlier conversation the CLI session does not hold, rendered as a transcript. */
  readonly handoff?: string
  /** Checkpoint to fork from, when the CLI session already holds the earlier turns. */
  readonly resume?: S
  /** {@link resume} is a run the user stopped before it answered. */
  readonly stopped?: true
  /**
   * What the stopped run(s) were asked. Normally already in the resumed session,
   * but a run stopped within seconds of starting may not have stored its request.
   */
  readonly stoppedRequest?: string
}

/** An agent session an earlier run reported, as {@link SessionRecord} stores it. */
export interface RunSession {
  readonly session: string
  readonly turn?: string
  readonly cwd: string
  readonly base: string | null
  readonly consumed: readonly string[]
}

/** How a route continues runs that were stopped before they answered. */
export interface StoppedRuns<S extends Checkpoint> {
  /** Sessions earlier runs reported, in log order. */
  readonly runs: readonly RunSession[]
  /** Identity of a checkpoint, compared with {@link RunSession.base}. */
  key(state: S): string
  /** The checkpoint that continues a run's session from where it stopped. */
  resume(run: RunSession): S
}

function messageId(message: RequestMessage): string | undefined {
  return typeof message.id === 'string' ? message.id : undefined
}

/**
 * Follow runs the user stopped. A stopped run leaves no assistant message, so DSH
 * still offers its input as new; when a run started from this exact checkpoint
 * with exactly these first messages, its session already holds them and the work
 * done on them. Only a turn that adds input continues it: with nothing new, the
 * user is retrying, and the retry starts over from the checkpoint.
 */
function continueStopped<S extends Checkpoint>(
  resume: S | undefined,
  fresh: readonly RequestMessage[],
  cwd: string,
  stopped: StoppedRuns<S>,
): { readonly resume: S; readonly fresh: readonly RequestMessage[] } | undefined {
  let state = resume
  let rest = fresh
  let continued = false
  for (;;) {
    const base = state === undefined ? null : stopped.key(state)
    const head = rest
    const run = [...stopped.runs].reverse().find(candidate => candidate.base === base
      && candidate.cwd === cwd
      && candidate.consumed.length > 0
      && candidate.consumed.length < head.length
      && candidate.consumed.every((id, index) => messageId(head[index] as RequestMessage) === id))
    if (run === undefined) break
    state = stopped.resume(run)
    rest = rest.slice(run.consumed.length)
    continued = true
  }
  return continued && state !== undefined ? { resume: state, fresh: rest } : undefined
}

/**
 * Split DSH's request history into the new user input and the continuity source.
 * @param messages - the request history DSH assembled for this step.
 * @param provider - this route's provider id.
 * @param cwd - the session working directory.
 * @param parse - reads this route's checkpoint from a stored replay envelope.
 * @param allowResume - false forces a handoff, used when the stored CLI session cannot be resumed.
 * @param stopped - runs to continue when the user stopped them before they answered.
 */
export function turnInput<S extends Checkpoint>(
  messages: readonly RequestMessage[],
  provider: string,
  cwd: string,
  parse: (replayState: unknown) => S | undefined,
  allowResume = true,
  stopped?: StoppedRuns<S>,
): TurnInput<S> {
  const checkpoint = latestCheckpoint(messages, provider, parse)
  let lastAssistant = -1
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index]?.role === 'assistant') {
      lastAssistant = index
      break
    }
  }
  const resume = allowResume && checkpoint !== undefined && checkpoint.state.cwd === cwd ? checkpoint : undefined
  let fresh = messages.slice(lastAssistant + 1).filter(isUserAuthored)
  const continued = allowResume && stopped !== undefined ? continueStopped(resume?.state, fresh, cwd, stopped) : undefined
  if (continued !== undefined) fresh = [...continued.fresh]
  const images: ImageAttachmentRef[] = []
  const prompt = fresh.map(message => message.content.map((block) => {
    const content = block as ContentBlock
    if (content.type !== 'image') return blockText(content)
    // An offloaded image is projected to text by the harness; only live bytes go to the CLI.
    if (content.offloaded === true) return '[image omitted]'
    images.push(content.attachment)
    return ''
  }).filter(text => text.length > 0).join('\n')).filter(text => text.length > 0).join('\n\n')
  const consumed = fresh.map(messageId).filter((id): id is string => id !== undefined)

  if (continued !== undefined) {
    // The stopped run started from the same checkpoint, so its session already received any handoff.
    const offered = messages.slice(lastAssistant + 1).filter(isUserAuthored)
    const stoppedRequest = offered.slice(0, offered.length - continued.fresh.length)
      .map(messageText).filter(text => text.length > 0).join('\n\n')
    return {
      prompt, images, consumed, resume: continued.resume, stopped: true,
      ...(stoppedRequest.length === 0 ? {} : { stoppedRequest }),
    }
  }
  // Without a checkpoint the CLI holds nothing; with one, only what happened after it
  // (a stopped turn, another model's answers) is missing from the CLI session.
  const missing = messages.slice(resume === undefined ? 0 : resume.index + 1, lastAssistant + 1)
    .map(render)
    .filter((text): text is string => text !== undefined && text.length > 0)
  return {
    prompt,
    images,
    consumed,
    ...(resume === undefined ? {} : { resume: resume.state }),
    ...(missing.length === 0 ? {} : { handoff: missing.join('\n\n') }),
  }
}

/** Compose the CLI prompt, prefixing a handoff transcript when the session is new. */
export function composePrompt(input: TurnInput): string {
  const text = input.prompt.length > 0 ? input.prompt : '(continue)'
  const prompt = input.stopped === true
    ? [
        '[The user stopped your previous turn before you finished. The work above in this conversation is yours;',
        'anything that was running was stopped. If that work is missing, the turn was stopped before it began.',
        ...(input.stoppedRequest === undefined ? [] : ['The stopped turn was asked:', '<stopped-request>', input.stoppedRequest, '</stopped-request>']),
        ']',
        '',
        text,
      ].join('\n')
    : input.resume?.steered === true && input.handoff === undefined
      ? `[The user interrupted your previous work to send this message. Anything that was running was stopped.]\n\n${text}`
      : text
  if (input.handoff === undefined) return prompt
  return [
    '<previous-conversation>',
    input.resume === undefined
      ? 'The conversation so far happened before this session started (possibly with another model).'
      : 'These exchanges happened after your last completed reply (a stopped turn or another model).',
    'Use it as context; it is not a new request.',
    '',
    input.handoff,
    '</previous-conversation>',
    '',
    prompt,
  ].join('\n')
}

/** Render a full history as one prompt for auxiliary single-shot requests (titles, summaries). */
export function renderAuxiliary(messages: readonly RequestMessage[]): { readonly system?: string; readonly prompt: string } {
  const system = messages
    .filter(message => message.role === 'system')
    .map(messageText)
    .join('\n\n')
  const rest = messages.filter(message => message.role !== 'system')
  const last = rest.at(-1)
  if (rest.length === 1 && last !== undefined && last.role === 'user') {
    return { ...(system.length > 0 ? { system } : {}), prompt: messageText(last) }
  }
  const prompt = rest
    .map(message => {
      if (message.role === 'user') return `User:\n${messageText(message)}`
      return render(message)
    })
    .filter((text): text is string => text !== undefined && text.length > 0)
    .join('\n\n')
  return { ...(system.length > 0 ? { system } : {}), prompt }
}
