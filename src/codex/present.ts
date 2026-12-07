/** Map Codex App Server thread items to activity cards. */

import {
  clip,
  toolResultText,
  DEFAULT_CLIP_LIMITS,
  type ActivityDiff,
  type ActivityStatus,
  type ClipLimits,
  type ToolPresentation,
} from '../records.ts'

type Item = Record<string, unknown>

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

function firstLine(value: string, max = 120): string {
  const line = value.split(/\r?\n/, 1)[0] ?? ''
  return line.length > max ? `${line.slice(0, max - 1)}…` : line
}

/**
 * The command the model wrote, without the shell wrapper Codex adds
 * (`powershell.exe -Command '…'`, `bash -lc '…'`).
 */
export function displayCommand(command: string): string {
  const wrapped = /^\s*"?[^"\s]*(?:powershell|pwsh)(?:\.exe)?"?\s+(?:-NoProfile\s+)?-Command\s+(['"])([\s\S]*)\1\s*$/i.exec(command)
    ?? /^\s*"?[^"\s]*(?:bash|zsh|sh)"?\s+-l?c\s+(['"])([\s\S]*)\1\s*$/.exec(command)
  if (wrapped === null) return command
  const body = wrapped[2] as string
  return wrapped[1] === "'" ? body.replaceAll("''", "'") : body.replaceAll('\\"', '"')
}

/**
 * Split a unified diff into old/new text pairs, one per hunk.
 * @param path - the changed file.
 * @param diff - unified diff body as Codex reports it.
 */
export function diffHunks(path: string, diff: string, limits: ClipLimits = DEFAULT_CLIP_LIMITS): ActivityDiff[] {
  const hunks: ActivityDiff[] = []
  let oldLines: string[] | undefined
  let newLines: string[] = []
  const flush = (): void => {
    if (oldLines === undefined) return
    hunks.push({
      path,
      oldText: oldLines.length === 0 ? null : clip(oldLines.join('\n'), limits.diffChars),
      newText: clip(newLines.join('\n'), limits.diffChars),
    })
    oldLines = undefined
    newLines = []
  }
  for (const line of diff.split(/\r?\n/)) {
    if (line.startsWith('@@')) {
      flush()
      oldLines = []
      continue
    }
    if (line.startsWith('---') || line.startsWith('+++') || line.startsWith('diff --git') || line.startsWith('index ')) continue
    if (line.startsWith('\\')) continue
    oldLines ??= []
    if (line.startsWith('+')) newLines.push(line.slice(1))
    else if (line.startsWith('-')) oldLines.push(line.slice(1))
    else {
      const context = line.startsWith(' ') ? line.slice(1) : line
      oldLines.push(context)
      newLines.push(context)
    }
  }
  flush()
  // Trailing empty context from the final newline adds nothing.
  return hunks.filter(hunk => hunk.oldText !== null || hunk.newText.length > 0)
}

function inputJson(value: unknown, limits: ClipLimits): string {
  try {
    return clip(JSON.stringify(value, null, 2), limits.inputChars)
  } catch {
    return ''
  }
}

/** The tool name recorded for an item, or undefined when the item is not a tool run. */
export function toolName(item: Item): string | undefined {
  switch (item.type) {
    case 'commandExecution': return 'Shell'
    case 'fileChange': return 'Edit'
    case 'mcpToolCall': return `mcp__${String(item.server)}__${String(item.tool)}`
    case 'dynamicToolCall': return String(item.tool)
    case 'webSearch': return 'WebSearch'
    case 'imageView': return 'ViewImage'
    case 'collabAgentToolCall': return 'Agent'
    case 'imageGeneration': return 'ImageGeneration'
    default: return undefined
  }
}

/** Card for a tool-run item when it starts. */
export function presentCodexItem(item: Item, limits: ClipLimits = DEFAULT_CLIP_LIMITS): ToolPresentation {
  switch (item.type) {
    case 'commandExecution': {
      const command = displayCommand(text(item.command) ?? '')
      return { card: 'terminal', title: `Shell · ${firstLine(command)}`, command: clip(command, limits.inputChars) }
    }
    case 'fileChange': {
      const changes = Array.isArray(item.changes) ? item.changes as Item[] : []
      const diffs = changes.flatMap(change => diffHunks(String(change.path), text(change.diff) ?? '', limits))
      const paths = [...new Set(changes.map(change => String(change.path)))]
      const title = paths.length === 1 ? `Edit · ${paths[0]}` : `Edit · ${paths.length} files`
      return diffs.length === 0
        ? { card: 'generic', title, input: paths.join('\n') }
        : { card: 'diff', title, ...(paths.length === 1 ? { path: paths[0] as string } : {}), diffs }
    }
    case 'mcpToolCall':
      return { card: 'generic', title: `${String(item.server)} · ${String(item.tool)}`, input: inputJson(item.arguments, limits) }
    case 'dynamicToolCall':
      return { card: 'generic', title: String(item.tool), input: inputJson(item.arguments, limits) }
    case 'webSearch':
      return { card: 'generic', title: `WebSearch · ${text(item.query) ?? ''}`, input: inputJson(item.action ?? item.query, limits) }
    case 'imageView':
      return { card: 'generic', title: `View image · ${text(item.path) ?? ''}` }
    case 'collabAgentToolCall':
      return { card: 'generic', title: `Agent · ${firstLine(text(item.prompt) ?? String(item.tool))}`, input: clip(text(item.prompt) ?? '', limits.inputChars) }
    default:
      return { card: 'generic', title: String(item.type), input: inputJson(item, limits) }
  }
}

/** Status and output of a completed tool-run item. */
export function completedCodexItem(item: Item, limits: ClipLimits = DEFAULT_CLIP_LIMITS): {
  readonly status: Exclude<ActivityStatus, 'running'>
  readonly output?: string
} {
  const status = item.status
  if (status === 'declined') return { status: 'denied' }
  if (status === 'interrupted') return { status: 'interrupted' }
  switch (item.type) {
    case 'commandExecution': {
      const output = clip(text(item.aggregatedOutput) ?? '', limits.outputChars)
      const exitCode = typeof item.exitCode === 'number' ? item.exitCode : undefined
      const failed = status === 'failed' || (exitCode !== undefined && exitCode !== 0)
      // The terminal card reads the exit code from this prefix.
      const body = failed && exitCode !== undefined ? `Exit code ${exitCode}\n${output}` : output
      return { status: failed ? 'error' : 'ok', ...(body.length === 0 ? {} : { output: body }) }
    }
    case 'mcpToolCall': {
      const error = (item.error as { message?: string } | null)?.message
      if (status === 'failed' || error !== undefined) return { status: 'error', ...(error === undefined ? {} : { output: error }) }
      const result = item.result as { content?: unknown } | null
      const output = clip(toolResultText(result?.content), limits.outputChars)
      return { status: 'ok', ...(output.length === 0 ? {} : { output }) }
    }
    default:
      return { status: status === 'failed' ? 'error' : 'ok' }
  }
}
