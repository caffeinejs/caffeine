import { createApplication, newConfiguration } from '@caffeinejs/application'
import { ErrConfigValidation, type InferConfig } from '@caffeinejs/application/config'
import { InlineConfigSource } from '@caffeinejs/application/config/inline'
import { $t, type InferSchema } from '@caffeinejs/application/schema'
import { CaffeineIoC, ErrUnresolvableDependencies } from '@caffeinejs/di'
import { Millisecond, Second, type Duration } from '@caffeinejs/std/duration'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { DistLockConfigSchema } from './_spectypes/index.js'
import { DistLockBackend, type LockLease } from './backend.js'
import { StalledBackend } from './backend.testkit.js'
import { MemoryLockBackend } from './backend/memory/index.js'
import type { DistLockBuilder } from './builder.js'
import { DistLock } from './distlock.js'
import { ErrDistLockConfiguration, ErrLockBackendTimeout, ErrLockNotAcquired } from './errors.js'
import { DistributedLock } from './plugin.js'

/**
 * Records the lease duration of every attempt, so a resolved setting can be observed from outside: `ttls[0]`
 * is what `ttl` resolved to, and `ttls.length` is how many times the retry loop came round.
 */
class SpyBackend implements DistLockBackend {
  readonly ttls: number[] = []

  readonly #inner = new MemoryLockBackend()

  tryAcquire(key: string, ttl: Duration): Promise<LockLease | undefined> {
    this.ttls.push(ttl)
    return this.#inner.tryAcquire(key, ttl)
  }

  extend(lease: LockLease, ttl: Duration): Promise<number | undefined> {
    return this.#inner.extend(lease, ttl)
  }

  release(lease: LockLease): Promise<boolean> {
    return this.#inner.release(lease)
  }
}

const opened: Array<() => Promise<unknown>> = []

afterEach(async () => {
  vi.useRealTimers()

  for (const close of opened.splice(0)) {
    await close()
  }
})

const appConfigSchema = $t.Object(
  { app: $t.Object({ distlock: $t.Object(DistLockConfigSchema.properties, { default: {} }) }, { default: {} }) },
  { default: {} },
)

type AppConfig = InferSchema<typeof appConfigSchema>

// The slice as a source writes it, before validation decodes the durations into milliseconds.
interface DistLockTree {
  ttl?: string
  wait?: string
  retryDelay?: string
  retryJitter?: number
  backendTimeout?: string
}

/** Boots an application whose configuration tree carries the given distlock slice. */
async function newLock(
  backend: DistLockBackend,
  tree: DistLockTree,
  fluent?: (d: DistLockBuilder<AppConfig>) => void,
): Promise<DistLock> {
  const conf = newConfiguration(appConfigSchema)
    .source(new InlineConfigSource({ app: { distlock: tree } }))
    .build().config

  const app = createApplication({ container: new CaffeineIoC({ decorators: false }), config: conf }).install(
    DistributedLock<AppConfig>((d, { config }) => {
      d.backend(backend).config(config.app.distlock)
      fluent?.(d)
    }),
  )

  await app.bootstrap()
  opened.push(() => app.close())

  return app.container.get(DistLock)
}

/** Drives the clock over the first pause of an `acquire` on a held key: the second attempt comes `delay` after the first. */
async function expectRetryAfter(delay: Duration, lock: DistLock, backend: SpyBackend): Promise<void> {
  await lock.acquire('k')
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
  backend.ttls.length = 0
  lock.acquire('k').catch(() => undefined)

  await vi.advanceTimersByTimeAsync(delay - 1)
  expect(backend.ttls).toHaveLength(1)

  await vi.advanceTimersByTimeAsync(1)
  expect(backend.ttls).toHaveLength(2)
}

describe('distlock configuration', () => {
  it('reads the lease duration out of the configuration tree', async () => {
    const backend = new SpyBackend()
    const lock = await newLock(backend, { ttl: '45s' })

    await lock.tryAcquire('k')

    expect(backend.ttls).toEqual([45_000])
  })

  // A setting written in code is the last word: configuration retunes what code did not decide, it does not
  // overrule it. Without this a deployment could silently shorten a lease an author pinned on purpose.
  it('lets a fluent method win over the same setting in the tree', async () => {
    const backend = new SpyBackend()
    const lock = await newLock(backend, { ttl: '45s' }, d => d.ttl(10 * Second))

    await lock.tryAcquire('k')

    expect(backend.ttls).toEqual([10_000])
  })

  it('falls back to the built-in default when neither says', async () => {
    const backend = new SpyBackend()
    const lock = await newLock(backend, {})

    await lock.tryAcquire('k')

    expect(backend.ttls).toEqual([30_000])
  })

  // The wait budget is on the error a caller catches, so a deployment that retunes it and a call that does not
  // say are both visible right there.
  it('reads the wait budget out of the configuration tree', async () => {
    const backend = new SpyBackend()
    const lock = await newLock(backend, { wait: '60ms', retryDelay: '5ms' })
    await lock.acquire('k')

    const error = await lock.acquire('k').catch((e: unknown) => e)

    expect((error as ErrLockNotAcquired).wait).toBe(60)
  })

  it('lets a fluent wait win over the same setting in the tree', async () => {
    const backend = new SpyBackend()
    const lock = await newLock(backend, { wait: '60ms', retryDelay: '5ms' }, d => d.wait(30))
    await lock.acquire('k')

    const error = await lock.acquire('k').catch((e: unknown) => e)

    expect((error as ErrLockNotAcquired).wait).toBe(30)
  })

  // The retry delay is only observable in when the loop comes round.
  it('reads the retry delay out of the configuration tree', async () => {
    const backend = new SpyBackend()
    const lock = await newLock(backend, { wait: '200ms', retryDelay: '40ms', retryJitter: 0 })

    await expectRetryAfter(40 * Millisecond, lock, backend)
  })

  it('lets a fluent retry delay win over the same setting in the tree', async () => {
    const backend = new SpyBackend()
    const lock = await newLock(backend, { wait: '200ms', retryDelay: '200ms', retryJitter: 0 }, d =>
      d.retryDelay(40 * Millisecond),
    )

    await expectRetryAfter(40 * Millisecond, lock, backend)
  })

  // The timeout ends up in the error a caller has to read, so a deployment that retunes it is visible right there.
  it('reads the backend timeout out of the configuration tree', async () => {
    const backend = new StalledBackend()
    backend.stalled.add('acquire')
    const lock = await newLock(backend, { backendTimeout: '40ms' })

    try {
      const error = await lock.tryAcquire('k').catch((e: unknown) => e)

      expect(error).toBeInstanceOf(ErrLockBackendTimeout)
      expect((error as ErrLockBackendTimeout).timeout).toBe(40)
    } finally {
      backend.answer('acquire')
    }
  })

  it('lets a fluent backendTimeout win over the same setting in the tree', async () => {
    const backend = new StalledBackend()
    backend.stalled.add('acquire')
    const lock = await newLock(backend, { backendTimeout: '40ms' }, d => d.backendTimeout(20 * Millisecond))

    try {
      const error = await lock.tryAcquire('k').catch((e: unknown) => e)

      expect(error).toBeInstanceOf(ErrLockBackendTimeout)
      expect((error as ErrLockBackendTimeout).timeout).toBe(20)
    } finally {
      backend.answer('acquire')
    }
  })

  // The schema bounds the tree. Nothing bounded the setter, and a jitter above 1 silently stretches every
  // pause past the budget it was supposed to fit inside.
  it('refuses to start when the retry jitter is outside 0..1', async () => {
    const conf = newConfiguration(appConfigSchema).source(new InlineConfigSource({})).build().config

    const app = createApplication({ container: new CaffeineIoC({ decorators: false }), config: conf }).install(
      DistributedLock<AppConfig>(d => d.backend(new MemoryLockBackend()).retryJitter(2)),
    )

    await expect(app.bootstrap()).rejects.toBeInstanceOf(ErrDistLockConfiguration)
  })

  // A bare number names no unit. Read as duration text it was a lease of 0, which lapses as it is granted.
  it('refuses a duration the tree gives as a bare number', async () => {
    const conf = newConfiguration(appConfigSchema)
      .source(new InlineConfigSource({ app: { distlock: { ttl: '30000' } } }))
      .build().config

    const app = createApplication({ container: new CaffeineIoC({ decorators: false }), config: conf }).install(
      DistributedLock<AppConfig>((d, { config }) => d.backend(new MemoryLockBackend()).config(config.app.distlock)),
    )
    const booting = app.bootstrap()

    await expect(booting).rejects.toThrow(ErrConfigValidation)
    await expect(booting).rejects.toThrow('app.distlock.ttl')
  })

  it('refuses to start when a setter replaces a good wait of the tree with a negative one', async () => {
    const booting = newLock(new SpyBackend(), { wait: '5s' }, d => d.wait(-1 * Second))

    await expect(booting).rejects.toBeInstanceOf(ErrDistLockConfiguration)
  })

  // The schema is internal to the package for now; the feature never reads it.
  it('does not export the config schema from the package barrel', async () => {
    const barrel: Record<string, unknown> = await import('./index.js')

    expect(Object.keys(barrel).filter(name => name.endsWith('ConfigSchema'))).toEqual([])
  })

  // Failing at start-up rather than at the first lock: a fleet that booted without a backend has already told
  // its orchestrator it is healthy.
  it('refuses to start without a backend', async () => {
    const app = createApplication({ container: new CaffeineIoC({ decorators: false }) }).install(DistributedLock())

    await expect(app.bootstrap()).rejects.toBeInstanceOf(ErrDistLockConfiguration)
  })

  it('refuses to start when the backend key resolves to nothing', async () => {
    const app = createApplication({ container: new CaffeineIoC({ decorators: false }) }).install(
      DistributedLock(d => d.backend(DistLockBackend)),
    )

    await expect(app.bootstrap()).rejects.toBeInstanceOf(ErrUnresolvableDependencies)
  })

  it('resolves a backend bound under a key', async () => {
    const container = new CaffeineIoC({ decorators: false })
    const backend = new SpyBackend()
    container.bind(DistLockBackend, t => t.toValue(backend))

    const app = createApplication({ container }).install(DistributedLock(d => d.backend(DistLockBackend)))

    await app.bootstrap()
    opened.push(() => app.close())

    await app.container.get(DistLock).tryAcquire('k')

    expect(backend.ttls).toHaveLength(1)
  })
})
