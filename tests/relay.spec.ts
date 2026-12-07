import { describe, expect, it } from 'vitest'
import { assertRelayConfig, relayEnvironment, resolveRelay, type RelayConfig } from '../src/claude/relay.ts'

const config: RelayConfig = {
  baseUrl: ' https://relay.example.com/ ',
  authToken: 'sk-test',
  apiKey: '',
  env: {},
  discovery: true,
}

function resolve(overrides: {
  config?: Partial<RelayConfig>
  processEnv?: NodeJS.ProcessEnv
  settingsEnv?: Record<string, string>
} = {}) {
  return resolveRelay({
    config: { ...config, ...overrides.config },
    processEnv: overrides.processEnv ?? {},
    settingsEnv: overrides.settingsEnv ?? {},
  })
}

describe('resolveRelay precedence', () => {
  it('uses the plugin configuration first', () => {
    const relay = resolve({
      processEnv: { ANTHROPIC_BASE_URL: 'https://process.example.com', ANTHROPIC_AUTH_TOKEN: 'process' },
      settingsEnv: { ANTHROPIC_BASE_URL: 'https://settings.example.com' },
    })
    expect(relay.baseUrl).toBe('https://relay.example.com/')
    expect(relay.authToken).toBe('sk-test')
  })

  it('falls back to the host environment', () => {
    const relay = resolve({
      config: { baseUrl: '', authToken: '', env: {} },
      processEnv: { ANTHROPIC_BASE_URL: 'https://process.example.com', ANTHROPIC_AUTH_TOKEN: 'process-token' },
    })
    expect(relay.baseUrl).toBe('https://process.example.com')
    expect(relay.authToken).toBe('process-token')
  })

  it('falls back to the user Claude Code settings env', () => {
    const relay = resolve({
      config: { baseUrl: '', authToken: '', env: {} },
      settingsEnv: { ANTHROPIC_BASE_URL: 'https://settings.example.com', ANTHROPIC_AUTH_TOKEN: 'settings-token' },
    })
    expect(relay.baseUrl).toBe('https://settings.example.com')
    expect(relay.authToken).toBe('settings-token')
  })

  it('lets plugin env entries act as explicit configuration', () => {
    const relay = resolve({
      config: { baseUrl: '', authToken: '', env: { ANTHROPIC_BASE_URL: 'https://env.example.com' } },
      processEnv: { ANTHROPIC_BASE_URL: 'https://process.example.com' },
    })
    expect(relay.baseUrl).toBe('https://env.example.com')
  })

  it('accepts an API key instead of a bearer token', () => {
    const relay = resolve({ config: { authToken: '', apiKey: 'sk-key' } })
    expect(relay.apiKey).toBe('sk-key')
    expect(relay.authToken).toBe('')
  })
})

describe('assertRelayConfig', () => {
  it('accepts a complete relay', () => {
    expect(() => assertRelayConfig(resolve())).not.toThrow()
  })

  it('explains how to supply a missing base URL', () => {
    const relay = resolve({ config: { baseUrl: '', env: {} } })
    expect(() => assertRelayConfig(relay)).toThrow(/ANTHROPIC_BASE_URL/)
  })

  it('explains how to supply a missing credential', () => {
    const relay = resolve({ config: { authToken: '', env: {} } })
    expect(() => assertRelayConfig(relay)).toThrow(/AUTH_TOKEN|API_KEY/)
  })
})

describe('relayEnvironment', () => {
  it('normalizes the base URL and sends the bearer token', () => {
    const env = relayEnvironment(resolve(), 'agents-plugin-dsh/0.1.0')
    expect(env.ANTHROPIC_BASE_URL).toBe('https://relay.example.com')
    expect(env.ANTHROPIC_AUTH_TOKEN).toBe('sk-test')
    expect(env.ANTHROPIC_API_KEY).toBeUndefined()
  })

  it('sends x-api-key credentials when no bearer token is set', () => {
    const env = relayEnvironment(resolve({ config: { authToken: '', apiKey: 'sk-key' } }), 'app/1')
    expect(env.ANTHROPIC_AUTH_TOKEN).toBeUndefined()
    expect(env.ANTHROPIC_API_KEY).toBe('sk-key')
  })

  it('sets discovery, identity, and hygiene variables', () => {
    const env = relayEnvironment(resolve(), 'agents-plugin-dsh/0.1.0')
    expect(env.CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY).toBe('1')
    expect(env.CLAUDE_AGENT_SDK_CLIENT_APP).toBe('agents-plugin-dsh/0.1.0')
    expect(env.ENABLE_CLAUDEAI_MCP_SERVERS).toBe('false')
    expect(env.CLAUDE_CODE_AUTO_CONNECT_IDE).toBe('0')
  })

  it('merges settings env and lets plugin env override it', () => {
    const env = relayEnvironment(resolve({
      config: { env: { CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS: '1' } },
      settingsEnv: { SOME_SETTING: 'from-settings', CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS: '0' },
    }), 'app/1')
    expect(env.SOME_SETTING).toBe('from-settings')
    expect(env.CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS).toBe('1')
  })

  it('never lets settings-file ANTHROPIC_* values override the resolved relay', () => {
    const env = relayEnvironment(resolve({
      settingsEnv: {
        ANTHROPIC_BASE_URL: 'http://wrong.example.com',
        ANTHROPIC_AUTH_TOKEN: 'wrong-token',
        ANTHROPIC_API_KEY: 'wrong-key',
      },
    }), 'app/1')
    expect(env.ANTHROPIC_BASE_URL).toBe('https://relay.example.com')
    expect(env.ANTHROPIC_AUTH_TOKEN).toBe('sk-test')
    expect(env.ANTHROPIC_API_KEY).toBeUndefined()
  })
})
