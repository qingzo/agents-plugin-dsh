/** Read the `env` block of the user's Claude Code settings. */

import { resolveSettings, type ResolvedSettings } from '@anthropic-ai/claude-agent-sdk'

type SettingsResolver = (options: { settingSources: ['user'] }) => Promise<ResolvedSettings>

/**
 * Return the user's Claude Code `env` settings (the same block `claude` reads
 * from `~/.claude/settings.json`).
 *
 * Failures are non-fatal: a missing or malformed settings file simply means no
 * fallback source, and the plugin reports the missing relay configuration when
 * a request or catalog read actually needs it.
 *
 * @param resolve - injectable resolver for tests.
 * @returns the settings `env` mapping, or an empty object.
 */
export async function readUserSettingsEnv(
  resolve: SettingsResolver = resolveSettings as unknown as SettingsResolver,
): Promise<Record<string, string>> {
  try {
    const resolved = await resolve({ settingSources: ['user'] })
    const env = resolved.effective.env
    if (env === undefined || env === null || typeof env !== 'object') return {}
    const entries: Record<string, string> = {}
    for (const [key, value] of Object.entries(env)) {
      if (typeof value === 'string' && value.length > 0) entries[key] = value
    }
    return entries
  } catch {
    return {}
  }
}
