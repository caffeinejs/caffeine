import { createApplication, newConfiguration } from '@caffeinejs/application'
import { InlineConfigSource } from '@caffeinejs/application/config/inline'
import { $t, type InferSchema } from '@caffeinejs/application/schema'
import { CaffeineIoC, DeferredCtor, ErrScopeMismatch, Scopes } from '@caffeinejs/di'
import { formatDuration, MAX_TIMER_DELAY } from '@caffeinejs/std/duration'
import { afterEach, describe, expect, it } from 'vitest'

import { DistLockConfigSchema } from './_spectypes/index.js'
import { DistLockBackend } from './backend.js'
import { MemoryLockBackend } from './backend/memory/index.js'
import type { DistLockBuilder } from './builder.js'
import { DistLock } from './distlock.js'
import { ErrDistLockConfiguration } from './errors.js'
import { DistributedLock } from './plugin.js'

/** Counts the attempts made on it, so a test can tell which backend a lock runs on. */
class CountingBackend extends MemoryLockBackend {
  attempts = 0

  override tryAcquire(
    ...args: Parameters<MemoryLockBackend['tryAcquire']>
  ): ReturnType<MemoryLockBackend['tryAcquire']> {
    this.attempts++
    return super.tryAcquire(...args)
  }
}

const opened: Array<() => Promise<unknown>> = []

afterEach(async () => {
  for (const close of opened.splice(0)) {
    await close()
  }
})

const appConfigSchema = $t.Object(
  { app: $t.Object({ distlock: $t.Object(DistLockConfigSchema.properties, { default: {} }) }, { default: {} }) },
  { default: {} },
)

type AppConfig = InferSchema<typeof appConfigSchema>

/** Builds an application that installs distributed locking with the given fluent settings. */
function newApp(configure: (d: DistLockBuilder<AppConfig>) => void) {
  const conf = newConfiguration(appConfigSchema).source(new InlineConfigSource({})).build().config

  return createApplication({ container: new CaffeineIoC({ decorators: false }), config: conf }).install(
    DistributedLock<AppConfig>(d => configure(d.backend(new MemoryLockBackend()))),
  )
}

describe('distlock builder', () => {
  // A timer longer than the range fires after 1 ms, so a retry delay past it turns every pause into a spin.
  it('refuses a retryDelay longer than a timer can wait', async () => {
    const booting = newApp(d => d.retryDelay(MAX_TIMER_DELAY + 1)).bootstrap()

    await expect(booting).rejects.toBeInstanceOf(ErrDistLockConfiguration)
    await expect(booting).rejects.toThrow(
      `Cannot install distributed locking: retry delay "${formatDuration(MAX_TIMER_DELAY + 1)}" is longer than a timer can wait ("${formatDuration(MAX_TIMER_DELAY)}")`,
    )
  })

  it('accepts a retryDelay of exactly what a timer can wait', async () => {
    const app = newApp(d => d.retryDelay(MAX_TIMER_DELAY))

    await expect(app.bootstrap()).resolves.toBeUndefined()
    opened.push(() => app.close())
  })
})

describe('distlock builder backendTimeout', () => {
  it.each([0, -1, Number.NaN, MAX_TIMER_DELAY + 1])('refuses a backendTimeout of %s', async timeout => {
    const booting = newApp(d => d.backendTimeout(timeout)).bootstrap()

    await expect(booting).rejects.toBeInstanceOf(ErrDistLockConfiguration)
  })

  it('accepts a backendTimeout of exactly what a timer can wait', async () => {
    const app = newApp(d => d.backendTimeout(MAX_TIMER_DELAY))

    await expect(app.bootstrap()).resolves.toBeUndefined()
    opened.push(() => app.close())
  })
})

describe('DistLockBuilder.backend given a key', () => {
  // The backend is a declared dependency of the lock, so start-up orders it whatever the order of the bindings.
  it('starts an async component that needs the lock when the backend is async and bound after it', async () => {
    class Warmup {
      constructor(readonly lock: DistLock) {}
    }
    const container = new CaffeineIoC({ decorators: false })
    container.bind(Warmup, t => t.toAsyncFactory(async (lock: DistLock) => new Warmup(lock), [DistLock]))
    container.bind(DistLockBackend, t => t.toAsyncFactory(async () => new MemoryLockBackend()))
    const app = createApplication({ container }).install(DistributedLock(d => d.backend(DistLockBackend)))

    await app.bootstrap()
    opened.push(() => app.close())

    expect(container.get(Warmup).lock).toBe(container.get(DistLock))
  })

  // Held by a singleton for the life of the process, it would be neither rebuilt nor released.
  it('refuses to start with a transient backend', async () => {
    const container = new CaffeineIoC({ decorators: false })
    container.bind(DistLockBackend, t => t.toFunction(() => new MemoryLockBackend()).lifetime(Scopes.TRANSIENT))
    const app = createApplication({ container }).install(DistributedLock(d => d.backend(DistLockBackend)))

    await expect(app.bootstrap()).rejects.toBeInstanceOf(ErrScopeMismatch)
  })

  it('resolves a backend given as a deferred key', async () => {
    const backend = new CountingBackend()
    const container = new CaffeineIoC({ decorators: false })
    container.bind(CountingBackend, t => t.toValue(backend))
    const app = createApplication({ container }).install(
      DistributedLock(d => d.backend(new DeferredCtor(() => CountingBackend))),
    )
    await app.bootstrap()
    opened.push(() => app.close())

    await container.get(DistLock).tryAcquire('k')

    expect(backend.attempts).toBe(1)
  })
})
