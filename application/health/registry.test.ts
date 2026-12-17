import type { Provider } from '@caffeinejs/di'
import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest'

import { newNoopLogger, type Logger } from '../logger/index.js'
import { HealthIndicator, type HealthGroup, type HealthReport, down, up } from './indicator.js'
import { HealthRegistry } from './registry.js'

const OPTIONS = { indicatorTimeout: 50, probeDeadline: 100, cacheTTL: 1_000 }

const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms))

class Stub extends HealthIndicator {
  calls = 0

  constructor(
    private readonly id: string,
    private readonly report: () => Promise<HealthReport> | HealthReport,
    private readonly groupList?: readonly HealthGroup[],
    private readonly isCritical?: boolean,
  ) {
    super()
  }

  get name(): string {
    return this.id
  }

  override get groups(): readonly HealthGroup[] {
    return this.groupList ?? super.groups
  }

  override get critical(): boolean {
    return this.isCritical ?? super.critical
  }

  check(): Promise<HealthReport> | HealthReport {
    this.calls++
    return this.report()
  }
}

function provide(...indicators: HealthIndicator[]): Provider<HealthIndicator[]> {
  return { get: () => indicators }
}

describe('HealthRegistry', () => {
  it('defaults an indicator to the readiness group only', async () => {
    const registry = new HealthRegistry(provide(new Stub('db', up)), OPTIONS, newNoopLogger())

    expect((await registry.evaluate('readiness')).outcomes.map(o => o.name)).toEqual(['db'])
    expect((await registry.evaluate('liveness')).outcomes).toEqual([])
    expect((await registry.evaluate('startup')).outcomes).toEqual([])
  })

  it('passes when every indicator is up', async () => {
    const registry = new HealthRegistry(provide(new Stub('db', up), new Stub('cache', up)), OPTIONS, newNoopLogger())

    const outcome = await registry.evaluate('readiness')

    expect(outcome.ok).toBe(true)
    expect(outcome.degraded).toBe(false)
    expect(outcome.outcomes.map(o => o.name)).toEqual(['db', 'cache'])
  })

  it('fails the group when a critical indicator is down', async () => {
    const registry = new HealthRegistry(
      provide(new Stub('db', () => down('connection refused'))),
      OPTIONS,
      newNoopLogger(),
    )

    const outcome = await registry.evaluate('readiness')

    expect(outcome.ok).toBe(false)
    expect(outcome.outcomes[0]).toMatchObject({ status: 'down', critical: true, detail: 'connection refused' })
  })

  it('degrades instead of failing when a non-critical indicator is down', async () => {
    const registry = new HealthRegistry(
      provide(new Stub('metrics', () => down('unreachable'), undefined, false)),
      OPTIONS,
      newNoopLogger(),
    )

    const outcome = await registry.evaluate('readiness')

    expect(outcome.ok).toBe(true)
    expect(outcome.degraded).toBe(true)
  })

  it('reports a thrown check as down', async () => {
    const registry = new HealthRegistry(
      provide(
        new Stub('db', () => {
          throw new Error('boom')
        }),
      ),
      OPTIONS,
      newNoopLogger(),
    )

    const outcome = await registry.evaluate('readiness')

    expect(outcome.ok).toBe(false)
    expect(outcome.outcomes[0].detail).toBe('boom')
  })

  it('times out an indicator that ignores its abort signal', async () => {
    const registry = new HealthRegistry(
      provide(
        new Stub('hung', async () => {
          await sleep(5_000)
          return up()
        }),
      ),
      OPTIONS,
      newNoopLogger(),
    )

    const started = Date.now()
    const outcome = await registry.evaluate('readiness')

    expect(outcome.ok).toBe(false)
    expect(outcome.outcomes[0]).toMatchObject({ status: 'down', detail: 'timeout' })
    expect(Date.now() - started).toBeLessThan(1_000)
  })

  it('aborts the signal handed to the indicator when it overruns', async () => {
    let aborted = false

    class Watcher extends HealthIndicator {
      get name(): string {
        return 'watcher'
      }

      check(signal: AbortSignal): Promise<never> {
        signal.addEventListener(
          'abort',
          () => {
            aborted = true
          },
          { once: true },
        )

        return new Promise<never>(() => {})
      }
    }

    const outcome = await new HealthRegistry(provide(new Watcher()), OPTIONS, newNoopLogger()).evaluate('readiness')

    expect(aborted).toBe(true)
    expect(outcome.outcomes[0]).toMatchObject({ status: 'down', detail: 'timeout' })
  })

  it('coalesces concurrent evaluations into one run', async () => {
    const indicator = new Stub('db', async () => {
      await sleep(20)
      return up()
    })
    const registry = new HealthRegistry(provide(indicator), OPTIONS, newNoopLogger())

    await Promise.all([registry.evaluate('readiness'), registry.evaluate('readiness'), registry.evaluate('readiness')])

    expect(indicator.calls).toBe(1)
  })

  it('reuses a cached evaluation within the TTL and re-runs after it', async () => {
    const indicator = new Stub('db', up)
    const registry = new HealthRegistry(provide(indicator), { ...OPTIONS, cacheTTL: 30 }, newNoopLogger())

    await registry.evaluate('readiness')
    await registry.evaluate('readiness')
    expect(indicator.calls).toBe(1)

    await sleep(40)
    await registry.evaluate('readiness')
    expect(indicator.calls).toBe(2)
  })

  it('bypasses the cache when indicators are excluded', async () => {
    const db = new Stub('db', () => down('down'))
    const cache = new Stub('cache', up)
    const registry = new HealthRegistry(provide(db, cache), OPTIONS, newNoopLogger())

    expect((await registry.evaluate('readiness')).ok).toBe(false)

    const filtered = await registry.evaluate('readiness', new Set(['db']))

    expect(filtered.ok).toBe(true)
    expect(filtered.outcomes.map(o => o.name)).toEqual(['cache'])
    expect(cache.calls).toBe(2)
  })

  describe('over a driven clock', () => {
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    })

    afterEach(() => {
      vi.useRealTimers()
    })

    it('evaluates the indicators the provider gives now, once the cached evaluation lapses', async () => {
      let current = new Stub('first', up)
      const registry = new HealthRegistry({ get: () => [current] }, OPTIONS, newNoopLogger())
      const names = async (): Promise<string[]> => (await registry.evaluate('readiness')).outcomes.map(o => o.name)

      expect(await names()).toEqual(['first'])

      current = new Stub('second', up)
      vi.advanceTimersByTime(OPTIONS.cacheTTL - 1)
      expect(await names()).toEqual(['first'])

      vi.advanceTimersByTime(1)
      expect(await names()).toEqual(['second'])
    })

    // A transient indicator is built inside the probe: what that takes is not added to the time the caller waits.
    it('spends the probe deadline on building the indicators too', async () => {
      const slow = new Stub('slow', async () => {
        await sleep(60)
        return up()
      })
      const registry = new HealthRegistry(
        {
          get: () => {
            vi.advanceTimersByTime(60)
            return [slow]
          },
        },
        { indicatorTimeout: 1_000, probeDeadline: 100, cacheTTL: 0 },
        newNoopLogger(),
      )

      const evaluation = registry.evaluate('readiness')
      await vi.advanceTimersByTimeAsync(60)

      expect(await evaluation).toMatchObject({ ok: false, outcomes: [{ name: 'slow', status: 'down' }] })
    })

    it('shares a failure to resolve the indicators until it lapses, then recovers', async () => {
      let resolutions = 0
      const registry = new HealthRegistry(
        {
          get: () => {
            if (++resolutions === 1) {
              throw new Error('unresolvable')
            }
            return [new Stub('db', up)]
          },
        },
        OPTIONS,
        newNoopLogger(),
      )

      const concurrent = await Promise.all([registry.evaluate('readiness'), registry.evaluate('readiness')])
      expect(concurrent.map(outcome => outcome.ok)).toEqual([false, false])

      vi.advanceTimersByTime(OPTIONS.cacheTTL - 1)
      expect((await registry.evaluate('readiness')).ok).toBe(false)
      expect(resolutions).toBe(1)

      vi.advanceTimersByTime(1)
      expect((await registry.evaluate('readiness')).ok).toBe(true)
    })
  })

  // Failing liveness or startup would restart the process over an indicator nobody could build. The cause goes to the
  // log alone: a probe's answer may reach whoever can call it.
  it('fails readiness alone when the indicators cannot be resolved, and logs why for every group', async () => {
    const cause = new Error('unresolvable')
    const logged: unknown[] = []
    const logger: Logger = { ...newNoopLogger(), error: (fields: unknown) => void logged.push(fields) }
    const registry = new HealthRegistry(
      {
        get: () => {
          throw cause
        },
      },
      OPTIONS,
      logger,
    )
    const ignored = { ok: true, degraded: false, outcomes: [] }

    expect(await registry.evaluate('readiness')).toEqual({
      ok: false,
      degraded: false,
      outcomes: [{ name: 'indicators', status: 'down', critical: true, duration: 0 }],
    })
    expect(await registry.evaluate('liveness')).toEqual(ignored)
    expect(await registry.evaluate('startup')).toEqual(ignored)

    expect(logged).toEqual([
      { err: cause, group: 'readiness' },
      { err: cause, group: 'liveness' },
      { err: cause, group: 'startup' },
    ])
    expect(logged.every(fields => (fields as { err: unknown }).err === cause)).toBe(true)
  })

  it('keeps what a caller adds to a failed outcome out of the next evaluation', async () => {
    const registry = new HealthRegistry(
      {
        get: () => {
          throw new Error('unresolvable')
        },
      },
      { ...OPTIONS, cacheTTL: 0 },
      newNoopLogger(),
    )

    const first = await registry.evaluate('readiness')
    first.outcomes[0].detail = 'a note of the caller'

    expect((await registry.evaluate('readiness')).outcomes).toEqual([
      { name: 'indicators', status: 'down', critical: true, duration: 0 },
    ])
  })

  it('returns an empty passing outcome for a group with no indicators', async () => {
    const registry = new HealthRegistry(provide(), OPTIONS, newNoopLogger())

    const outcome = await registry.evaluate('liveness')

    expect(outcome).toEqual({ ok: true, degraded: false, outcomes: [] })
  })
})
