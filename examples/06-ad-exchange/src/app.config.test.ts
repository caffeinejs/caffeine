import { loadConfig } from '@caffeinejs/application/config'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { configuration } from './app.config.js'

// Each profile the example documents loads and passes the schema, with the values that make it what it is.

// `make` exports the variables of a clone's `.env` to the tests it runs. Empty, a placeholder takes its default.
beforeEach(() => {
  vi.stubEnv('CAFFEINE_EXAMPLES_PORT_PREFIX', '')
  vi.stubEnv('CAFFEINE_EXAMPLES_AD_EXCHANGE_PORT', '')
  vi.stubEnv('CAFFEINE_EXAMPLES_AD_EXCHANGE_COLLECTOR_PORT', '')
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
  it('calls the eight local DSPs on the host, with resilience on', async () => {
    const config = await load()

    expect(config.server).toMatchObject({ host: '127.0.0.1', port: 9500 })
    expect(config.exchange.resilience).toBe(true)
    expect(config.dsps.map(dsp => dsp.url)).toEqual([
      'http://127.0.0.1:8101',
      'http://127.0.0.1:8102',
      'http://127.0.0.1:8103',
      'http://127.0.0.1:8104',
      'http://127.0.0.1:8105',
      'http://127.0.0.1:8106',
      'http://127.0.0.1:8107',
      'http://127.0.0.1:8108',
    ])
    expect(config.resilience.defaults.timeLimiter?.timeoutDuration).toBe(80)
    expect(config.telemetry.enabled).toBe(false)
  })

  it('sends telemetry to the collector published on the host under the telemetry profile', async () => {
    const config = await load('telemetry')

    expect(config.telemetry).toEqual({
      enabled: true,
      serviceName: 'ad-exchange',
      endpoint: 'http://127.0.0.1:9503',
    })
  })

  it('moves the exchange, its DSPs and its collector with the variables make passes', async () => {
    vi.stubEnv('CAFFEINE_EXAMPLES_PORT_PREFIX', '1')
    vi.stubEnv('CAFFEINE_EXAMPLES_AD_EXCHANGE_PORT', '29500')
    vi.stubEnv('CAFFEINE_EXAMPLES_AD_EXCHANGE_COLLECTOR_PORT', '29503')

    const config = await load('telemetry')

    expect(config.server.port).toBe(29500)
    expect(config.dsps.map(dsp => dsp.url)).toEqual([
      'http://127.0.0.1:18101',
      'http://127.0.0.1:18102',
      'http://127.0.0.1:18103',
      'http://127.0.0.1:18104',
      'http://127.0.0.1:18105',
      'http://127.0.0.1:18106',
      'http://127.0.0.1:18107',
      'http://127.0.0.1:18108',
    ])
    expect(config.telemetry.endpoint).toBe('http://127.0.0.1:29503')
  })

  it('calls the DSPs by their compose service names under the docker profile', async () => {
    const config = await load('docker')

    expect(config.server.host).toBe('0.0.0.0')
    expect(config.dsps.map(dsp => dsp.url)).toEqual([
      'http://dsp-alpha:8080',
      'http://dsp-bravo:8080',
      'http://dsp-charlie:8080',
      'http://dsp-delta:8080',
      'http://dsp-echo:8080',
      'http://dsp-dead:8080',
      'http://dsp-slow:8080',
      'http://dsp-flaky:8080',
    ])
    expect(config.dsps.find(dsp => dsp.id === 'dsp-echo')?.qps).toBe(500)
    expect(config.telemetry).toMatchObject({ enabled: true, endpoint: 'http://otel-collector:4318' })
  })

  it('turns resilience off under the bare profile, on top of docker', async () => {
    const config = await load('docker', 'bare')

    expect(config.exchange.resilience).toBe(false)
    expect(config.dsps[0]?.url).toBe('http://dsp-alpha:8080')
    expect(config.telemetry.enabled).toBe(true)
  })

  it('shrinks every window under the test profile', async () => {
    const config = await load('test')

    expect(config.server.port).toBe(0)
    expect(config.resilience.defaults.circuitBreaker?.minimumNumberOfCalls).toBe(4)
    expect(config.resilience.presets['win-notice']?.retry?.backoff).toEqual({ type: 'fixed', delay: 1 })
  })
})
