import { describe, expect, it } from 'vitest'
import type { ResolvedSettings } from '@anthropic-ai/claude-agent-sdk'
import { readUserSettingsEnv } from '../src/claude/settings.ts'

function resolved(env: Record<string, unknown> | undefined): ResolvedSettings {
  return {
    effective: { env } as unknown as ResolvedSettings['effective'],
    provenance: {},
    sources: [],
  }
}

describe('readUserSettingsEnv', () => {
  it('returns the user settings env block', async () => {
    const env = await readUserSettingsEnv(async () => resolved({
      ANTHROPIC_BASE_URL: 'https://relay.example.com',
      ANTHROPIC_AUTH_TOKEN: 'sk-settings',
    }))
    expect(env).toEqual({
      ANTHROPIC_BASE_URL: 'https://relay.example.com',
      ANTHROPIC_AUTH_TOKEN: 'sk-settings',
    })
  })

  it('drops non-string and empty values', async () => {
    const env = await readUserSettingsEnv(async () => resolved({
      A: 'value',
      B: '',
      C: 42,
      D: undefined,
    }))
    expect(env).toEqual({ A: 'value' })
  })

  it('returns an empty object when the settings file is missing', async () => {
    const env = await readUserSettingsEnv(async () => resolved(undefined))
    expect(env).toEqual({})
  })

  it('swallows resolver failures', async () => {
    const env = await readUserSettingsEnv(async () => {
      throw new Error('broken settings')
    })
    expect(env).toEqual({})
  })
})
