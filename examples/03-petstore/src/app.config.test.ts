import { loadConfig } from '@caffeinejs/application/config'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { configuration } from './app.config.js'

// `make` exports the variables of a clone's `.env` to the tests it runs. Empty, a placeholder takes its default.
beforeEach(() => {
  vi.stubEnv('CAFFEINE_EXAMPLES_PETSTORE_PORT', '')
  vi.stubEnv('CAFFEINE_EXAMPLES_PETSTORE_DEVTOOLS_PORT', '')
  vi.stubEnv('CAFFEINE_EXAMPLES_PETSTORE_COLLECTOR_PORT', '')
})

afterEach(() => {
  vi.unstubAllEnvs()
})

async function load(...profiles: string[]) {
  // Only the profiles the test names: the Vitest config sets CAFFEINE_PROFILES=test for every other test.
  vi.stubEnv('CAFFEINE_PROFILES', '')
  const store = await loadConfig(configuration, { profiles, start: false })
  try {
    return store.current
  } finally {
    await store.close()
  }
}

describe('the configuration', () => {
  it('listens on the default ports when no variable is set', async () => {
    const config = await load()

    expect(config.server.port).toBe(9999)
    expect(config.devtools.port).toBe(9090)
    expect(config.auth.github.callbackUrl).toBe('http://localhost:9999/login/github/callback')
    expect(config.telemetry.endpoint).toBe('http://localhost:4318')
  })

  it('moves the server, its GitHub callback, its devtools and its collector with the variables make passes', async () => {
    vi.stubEnv('CAFFEINE_EXAMPLES_PETSTORE_PORT', '19999')
    vi.stubEnv('CAFFEINE_EXAMPLES_PETSTORE_DEVTOOLS_PORT', '19090')
    vi.stubEnv('CAFFEINE_EXAMPLES_PETSTORE_COLLECTOR_PORT', '14318')

    const config = await load()

    expect(config.server.port).toBe(19999)
    expect(config.devtools.port).toBe(19090)
    expect(config.auth.github.callbackUrl).toBe('http://localhost:19999/login/github/callback')
    expect(config.telemetry.endpoint).toBe('http://localhost:14318')
  })
})
