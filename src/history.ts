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
  /** Earlier conversation the CLI session does not hold, rendered as a transcript. */
  readonly handoff?: string
  /** Checkpoint to fork from, when the CLI session already holds the earlier turns. */
  readonly resume?: S
}

/**
 * Split DSH's request history into the new user input and the continuity source.
 * @param messages - the request history DSH assembled for this step.
 * @param provider - this route's provider id.
 * @param cwd - the session working directory.
 * @param parse - reads this route's checkpoint from a stored replay envelope.
 * @param allowResume - false forces a handoff, used when the stored CLI session cannot be resumed.
 */
export function turnInput<S extends Checkpoint>(
  messages: readonly RequestMessage[],
  provider: string,
  cwd: string,
  parse: (replayState: unknown) => S | undefined,
  allowResume = true,
): TurnInput<S> {
  const checkpoint = latestCheckpoint(messages, provider, parse)
  let lastAssistant = -1
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index]?.role === 'assistant') {
      lastAssistant = index
      break
    }
  }
  const fresh = messages.slice(lastAssistant + 1).filter(isUserAuthored)
  const images: ImageAttachmentRef[] = []
  const prompt = fresh.map(message => message.content.map((block) => {
    const content = block as ContentBlock
    if (content.type !== 'image') return blockText(content)
    // An offloaded image is projected to text by the harness; only live bytes go to the CLI.
    if (content.offloaded === true) return '[image omitted]'
    images.push(content.attachment)
    return ''
  }).filter(text => text.length > 0).join('\n')).filter(text => text.length > 0).join('\n\n')

  const resume = allowResume && checkpoint !== undefined && checkpoint.state.cwd === cwd ? checkpoint : undefined
  // Without a checkpoint the CLI holds nothing; with one, only what happened after it
  // (a stopped turn, another model's answers) is missing from the CLI session.
  const missing = messages.slice(resume === undefined ? 0 : resume.index + 1, lastAssistant + 1)
    .map(render)
    .filter((text): text is string => text !== undefined && text.length > 0)
  return {
    prompt,
    images,
    ...(resume === undefined ? {} : { resume: resume.state }),
    ...(missing.length === 0 ? {} : { handoff: missing.join('\n\n') }),
  }
}

/** Compose the CLI prompt, prefixing a handoff transcript when the session is new. */
export function composePrompt(input: TurnInput): string {
  const text = input.prompt.length > 0 ? input.prompt : '(continue)'
  const prompt = input.resume?.steered === true && input.handoff === undefined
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
