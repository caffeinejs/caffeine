import { createApplication, ErrFeatureAlreadyInstalled, newConfiguration } from '@caffeinejs/application'
import { InlineConfigSource } from '@caffeinejs/application/config/inline'
import { newNoopLogger } from '@caffeinejs/application/logger'
import { $t, type InferSchema } from '@caffeinejs/application/schema'
import { CaffeineIoC, ErrScopeMismatch, Scopes, type OnBootstrap } from '@caffeinejs/di'
import { formatDuration, MAX_TIMER_DELAY, Minute, Second } from '@caffeinejs/std/duration'
import { afterEach, describe, expect, it } from 'vitest'

import { DistLockConfigSchema } from './_spectypes/index.js'
import { DistLockBackend } from './backend.js'
import { track } from './backend.testkit.js'
import { MemoryLockBackend } from './backend/memory/index.js'
import type { DistLockBuilder } from './builder.js'
import { CaffeineDistLock, DistLock, IDistLock } from './distlock.js'
import { ErrDistLockConfiguration } from './errors.js'
import { DEFAULT_DIST_LOCK_OPTIONS } from './options.js'
import { DistributedLock } from './plugin.js'
import { ManualClock } from './testing/index.js'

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

describe('distlock builder durations', () => {
  it.each([
    ...[0, -1 * Second, Number.NaN, Infinity].map(value => ({ setting: 'ttl' as const, value })),
    ...[-1 * Second, Number.NaN, Infinity].map(value => ({ setting: 'wait' as const, value })),
    ...[-1 * Second, Number.NaN, Infinity].map(value => ({ setting: 'retryDelay' as const, value })),
  ])('refuses to start with a $setting of $value', async ({ setting, value }) => {
    const booting = newApp(d => d[setting](value)).bootstrap()

    await expect(booting).rejects.toBeInstanceOf(ErrDistLockConfiguration)
  })

  // The text is the only place that says which setting it was.
  it.each(['ttl', 'wait', 'retryDelay'] as const)('names the %s it refused to start with', async setting => {
    const booting = newApp(d => d[setting](-1 * Second)).bootstrap()

    await expect(booting).rejects.toThrow(`${setting} "-1000ms"`)
  })

  it('accepts a wait and a retryDelay of 0', async () => {
    const app = newApp(d => d.wait(0).retryDelay(0))

    await expect(app.bootstrap()).resolves.toBeUndefined()
    opened.push(() => app.close())
  })

  it('refuses to start with a ttl of 0 from config()', async () => {
    const booting = newApp(d => d.config({ ttl: 0 })).bootstrap()

    await expect(booting).rejects.toBeInstanceOf(ErrDistLockConfiguration)
  })

  it('starts when a setter replaces a duration config() could not run on', async () => {
    const app = newApp(d => d.config({ ttl: 0 }).ttl(1 * Minute))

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
})

describe('named instances', () => {
  const newBareApp = () => createApplication({ container: new CaffeineIoC({ decorators: false }) })

  it('runs each instance on its own backend', async () => {
    const a = new CountingBackend()
    const b = new CountingBackend()
    const app = newBareApp()
      .install(DistributedLock(d => d.backend(a)))
      .install(DistributedLock('reports', d => d.backend(b)))
    await app.bootstrap()
    opened.push(() => app.close())

    await app.container.get(DistLock).tryAcquire('k')

    expect(a.attempts).toBe(1)
    expect(b.attempts).toBe(0)

    await app.container.get(IDistLock('reports')).tryAcquire('k')

    expect(b.attempts).toBe(1)
    expect(app.container.get(DistLock)).not.toBe(app.container.get(IDistLock('reports')))
  })

  it('binds a named instance under its key alone', async () => {
    const app = newBareApp().install(DistributedLock('reports', d => d.backend(new MemoryLockBackend())))
    await app.bootstrap()
    opened.push(() => app.close())

    expect(app.container.has(IDistLock('reports'))).toBe(true)
    expect(app.container.has(DistLock)).toBe(false)
  })

  it('refuses a second instance under the same name', () => {
    const app = newBareApp().install(DistributedLock('reports', d => d.backend(new MemoryLockBackend())))

    expect(() => app.install(DistributedLock('reports', d => d.backend(new MemoryLockBackend())))).toThrow(
      ErrFeatureAlreadyInstalled,
    )
  })

  it("frees a named instance's held key when the application closes", async () => {
    const backend = new MemoryLockBackend()
    const app = newBareApp().install(DistributedLock('reports', d => d.backend(backend)))
    await app.bootstrap()
    const fresh = new CaffeineDistLock(backend, DEFAULT_DIST_LOCK_OPTIONS, newNoopLogger())
    opened.push(() => fresh.onDestroy())

    const held = await app.container.get(IDistLock('reports')).tryAcquire('k')

    expect(held).not.toBe(undefined)
    expect(await fresh.tryAcquire('k')).toBe(undefined)

    await app.close()

    expect(await fresh.tryAcquire('k')).not.toBe(undefined)
  })

  it('names a named instance in its configuration errors', async () => {
    const withoutBackend = newBareApp().install(DistributedLock('reports', d => d))
    const outOfRange = newBareApp().install(
      DistributedLock('reports', d => d.backend(new MemoryLockBackend()).retryJitter(2)),
    )

    for (const app of [withoutBackend, outOfRange]) {
      const err = await app.bootstrap().catch((e: unknown) => e)

      expect(err).toBeInstanceOf(ErrDistLockConfiguration)
      expect((err as ErrDistLockConfiguration).message).toContain('"reports"')
    }
  })

  it('takes the name default as the unnamed instance', () => {
    const app = newBareApp().install(DistributedLock(d => d.backend(new MemoryLockBackend())))

    expect(() => app.install(DistributedLock('default', d => d.backend(new MemoryLockBackend())))).toThrow(
      ErrFeatureAlreadyInstalled,
    )
  })

  it('runs two named instances side by side', async () => {
    const a = new CountingBackend()
    const b = new CountingBackend()
    const app = newBareApp()
      .install(DistributedLock('reports', d => d.backend(a)))
      .install(DistributedLock('orders', d => d.backend(b)))
    await app.bootstrap()
    opened.push(() => app.close())

    await app.container.get(IDistLock('reports')).tryAcquire('k')
    await app.container.get(IDistLock('orders')).tryAcquire('k')

    expect(a.attempts).toBe(1)
    expect(b.attempts).toBe(1)
    expect(app.container.get(IDistLock('reports'))).not.toBe(app.container.get(IDistLock('orders')))
  })

  it('delivers events to the listeners of their own instance', async () => {
    const seen: string[] = []
    const app = newBareApp()
      .install(
        DistributedLock(d => d.backend(new MemoryLockBackend()).on('acquire', ctx => seen.push(`default:${ctx.key}`))),
      )
      .install(
        DistributedLock('reports', d =>
          d.backend(new MemoryLockBackend()).on('acquire', ctx => seen.push(`reports:${ctx.key}`)),
        ),
      )
    await app.bootstrap()
    opened.push(() => app.close())

    await app.container.get(DistLock).tryAcquire('a')
    await app.container.get(IDistLock('reports')).tryAcquire('b')

    expect(seen).toEqual(['default:a', 'reports:b'])
  })
})

describe('clock', () => {
  it("drives the service's leases with the clock it is given", async () => {
    const clock = new ManualClock(0)
    const app = createApplication({ container: new CaffeineIoC({ decorators: false }) }).install(
      DistributedLock(d => d.backend(new MemoryLockBackend({ clock })).clock(clock)),
    )
    await app.bootstrap()
    opened.push(() => app.close())
    const locks = app.container.get(DistLock)

    const lock = await locks.acquire('k', { ttl: 1 * Second, renew: false })
    await clock.advance(1 * Second)

    expect(lock.lost).toBe(true)
  })
})

describe('closing an application', () => {
  // Otherwise a test that replaces the lock service with a fake of its own fails when it closes the application.
  it('closes when a double is bound in place of the lock service', async () => {
    const double = {} as DistLock
    const container = new CaffeineIoC({ decorators: false })
    container.overrides(ops => {
      ops.rebind(DistLock, t => t.toValue(double))
    })
    const app = createApplication({ container, logger: false }).install(
      DistributedLock(d => d.backend(new MemoryLockBackend())),
    )
    await app.run()

    expect(app.container.get(DistLock)).toBe(double)
    await expect(app.close()).resolves.toBeUndefined()
  })
})

describe('the check of the backend at start-up', () => {
  const unusable = new Error('the store cannot be used')

  /** A backend whose store cannot be used. */
  class UnusableBackend extends MemoryLockBackend {
    checkOnStart(): Promise<void> {
      return Promise.reject(unusable)
    }
  }

  const bootstrap = (container: CaffeineIoC, configure: (d: DistLockBuilder) => void): Promise<unknown> =>
    createApplication({ container, logger: false })
      .install(DistributedLock(configure))
      .bootstrap()
      .catch((e: unknown) => e)

  // Nothing has asked for the lock by then, so the container has not created it.
  it('fails start-up in a lazy container too', async () => {
    const container = new CaffeineIoC({ decorators: false, lazy: true })

    expect(await bootstrap(container, d => d.backend(new UnusableBackend()))).toBe(unusable)
  })

  it('fails start-up for a backend given by key', async () => {
    const container = new CaffeineIoC({ decorators: false })
    container.bind(DistLockBackend, t => t.toFunction(() => new UnusableBackend()))

    expect(await bootstrap(container, d => d.backend(DistLockBackend))).toBe(unusable)
  })

  // Bound before the feature, so the order of the bindings alone would start it first.
  it('fails before a component that injects the lock starts', async () => {
    const started: string[] = []
    class Reports implements OnBootstrap {
      constructor(readonly locks: DistLock) {}

      onBootstrap(): void {
        started.push('reports')
      }
    }
    const container = new CaffeineIoC({ decorators: false })
    container.bind(Reports, t => t.toClass(Reports, [DistLock]))

    expect(await bootstrap(container, d => d.backend(new UnusableBackend()))).toBe(unusable)
    expect(started).toEqual([])
  })

  // A store slower than one lock call may be is still usable, so the check waits for as long as the client does.
  it('starts when the check takes longer than backendTimeout', async () => {
    const clock = new ManualClock(0)
    const started = Promise.withResolvers<void>()
    const held = Promise.withResolvers<void>()
    class SlowBackend extends MemoryLockBackend {
      checkOnStart(): Promise<void> {
        started.resolve()

        return held.promise
      }
    }

    const app = createApplication({ container: new CaffeineIoC({ decorators: false }), logger: false }).install(
      DistributedLock(d =>
        d
          .backend(new SlowBackend())
          .clock(clock)
          .backendTimeout(1 * Second),
      ),
    )

    const booting = app.bootstrap()
    const boot = track(booting)
    opened.push(() => app.close())
    await started.promise
    await clock.advance(1 * Minute)
    await new Promise(resolve => setImmediate(resolve))

    expect(boot.settled).toBe(false)

    held.resolve()

    await expect(booting).resolves.toBeUndefined()
  })
})
