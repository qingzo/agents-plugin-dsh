/** Relay configuration resolution and child environment. */

import { LlmError } from '@deepseek-ai/dsh-llm'

/** Plugin configuration relevant to the relay connection. */
export interface RelayConfig {
  readonly baseUrl: string
  readonly authToken: string
  readonly apiKey: string
  readonly env: Record<string, string>
  readonly discovery: boolean
}

/** Resolved relay endpoints and credentials, whatever source supplied them. */
export interface RelaySettings {
  readonly baseUrl: string
  readonly authToken: string
  readonly apiKey: string
  /** Extra child-environment entries (settings-file env overlaid by plugin env). */
  readonly env: Record<string, string>
  readonly discovery: boolean
}

/** Sources consulted when the plugin configuration leaves a value empty. */
export interface RelaySources {
  readonly config: RelayConfig
  /** The host process environment (shell or system environment). */
  readonly processEnv: NodeJS.ProcessEnv
  /** `env` from the user's Claude Code settings file (`~/.claude/settings.json`). */
  readonly settingsEnv: Readonly<Record<string, string>>
}

function firstNonEmpty(...values: readonly (string | undefined)[]): string {
  for (const value of values) {
    const trimmed = value?.trim()
    if (trimmed !== undefined && trimmed.length > 0) return trimmed
  }
  return ''
}

/**
 * Resolve the relay from plugin configuration, then the host environment, then
 * the user's existing Claude Code settings.
 *
 * A user who already configured a relay in `~/.claude/settings.json` (or in
 * their shell) therefore does not have to paste the URL and key again.
 */
export function resolveRelay(sources: RelaySources): RelaySettings {
  const { config, processEnv, settingsEnv } = sources
  const baseUrl = firstNonEmpty(
    config.baseUrl,
    config.env.ANTHROPIC_BASE_URL,
    processEnv.ANTHROPIC_BASE_URL,
    settingsEnv.ANTHROPIC_BASE_URL,
  )
  const authToken = firstNonEmpty(
    config.authToken,
    config.env.ANTHROPIC_AUTH_TOKEN,
    processEnv.ANTHROPIC_AUTH_TOKEN,
    settingsEnv.ANTHROPIC_AUTH_TOKEN,
  )
  const apiKey = firstNonEmpty(
    config.apiKey,
    config.env.ANTHROPIC_API_KEY,
    processEnv.ANTHROPIC_API_KEY,
    settingsEnv.ANTHROPIC_API_KEY,
  )
  return {
    baseUrl,
    authToken,
    apiKey,
    env: { ...settingsEnv, ...config.env },
    discovery: config.discovery,
  }
}

/** Validate that a usable relay configuration exists. */
export function assertRelayConfig(relay: RelaySettings): void {
  if (relay.baseUrl.length === 0) {
    throw new LlmError(
      'agents-plugin-dsh: no relay base URL found. Set baseUrl in the plugin'
      + ' configuration, ANTHROPIC_BASE_URL in the environment, or env.ANTHROPIC_BASE_URL'
      + ' in ~/.claude/settings.json.',
      'AUTH',
    )
  }
  if (relay.authToken.length === 0 && relay.apiKey.length === 0) {
    throw new LlmError(
      'agents-plugin-dsh: no relay credential found. Set authToken/apiKey, or'
      + ' ANTHROPIC_AUTH_TOKEN/ANTHROPIC_API_KEY in the environment or'
      + ' ~/.claude/settings.json.',
      'AUTH',
    )
  }
}

/**
 * Build the child environment the Claude CLI sees.
 *
 * The TypeScript SDK replaces the child environment instead of merging, so the
 * caller always spreads this over `process.env`.
 *
 * Settings-derived env entries are applied first and the resolved relay values
 * last: a user who configured a *different* relay in `~/.claude/settings.json`
 * must not silently override the plugin's own configured endpoint.
 */
export function relayEnvironment(relay: RelaySettings, clientApp: string): NodeJS.ProcessEnv {
  const {
    ANTHROPIC_BASE_URL: _baseUrl,
    ANTHROPIC_AUTH_TOKEN: _authToken,
    ANTHROPIC_API_KEY: _apiKey,
    ...extras
  } = relay.env
  return {
    ...extras,
    ANTHROPIC_BASE_URL: relay.baseUrl.replace(/\/+$/, ''),
    ...(relay.authToken.length > 0
      ? { ANTHROPIC_AUTH_TOKEN: relay.authToken }
      : { ANTHROPIC_API_KEY: relay.apiKey }),
    ...(relay.discovery ? { CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY: '1' } : {}),
    CLAUDE_AGENT_SDK_CLIENT_APP: clientApp,
    // The CLI must not start unrelated background behaviour of its own.
    ENABLE_CLAUDEAI_MCP_SERVERS: 'false',
    CLAUDE_CODE_AUTO_CONNECT_IDE: '0',
    CLAUDE_CODE_IDE_SKIP_AUTO_INSTALL: '1',
  }
}
