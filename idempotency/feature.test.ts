import { createApplication, ErrFeatureAlreadyInstalled, type Application } from '@caffeinejs/application'
import { newNoopLogger, type Logger } from '@caffeinejs/application/logger'
import { $i, CaffeineIoC, ContextStorage, Scopes, token } from '@caffeinejs/di'
import { Byte } from '@caffeinejs/std/bytes'
import { Second } from '@caffeinejs/std/duration'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { Idempotent } from './aop/aop.js'
import type { IdempotencyBuilder } from './builder.js'
import { IdempotencyContext } from './context.js'
import { ErrIdempotencyConfiguration, ErrIdempotencyInFlight } from './errors.js'
import { Idempotency } from './feature.js'
import { IdempotencyService, IIdempotencyService } from './idempotency.js'
import { IdempotencyStore } from './store.js'
import { MemoryIdempotencyStore } from './store/memory/memory.js'

const opened: Application[] = []

afterEach(async () => {
  vi.useRealTimers()
  for (const app of opened.splice(0)) {
    await app.close()
  }
})

async function boot(configure: (i: IdempotencyBuilder) => void, logger?: Logger): Promise<Application> {
  const app = createApplication({ container: new CaffeineIoC({ decorators: false }), logger }).install(
    Idempotency(configure),
  )
  opened.push(app)
  await app.bootstrap()
  return app
}

/** A logger that records each warning's message, its children included. */
function recordingLogger(warnings: string[]): Logger {
  const logger: Logger = {
    ...newNoopLogger(),
    warn: (...args: unknown[]) => void warnings.push(String(args.at(-1))),
    child: () => logger,
  }
  return logger
}

async function codeOf(promise: Promise<unknown>): Promise<string | undefined> {
  try {
    await promise
  } catch (error) {
    return (error as { code?: string }).code
  }

  return undefined
}

/** The `retryAfter` a duplicate is told while a first call with the key is held. */
async function retryAfterOf(service: IdempotencyService): Promise<number> {
  let release!: () => void
  const gate = new Promise<void>(resolve => {
    release = resolve
  })
  let started!: () => void
  const running = new Promise<void>(resolve => {
    started = resolve
  })
  const first = service.run('k1', async () => {
    started()
    await gate
    return 'v'
  })
  await running

  const error = await service.run('k1', async () => 'v').catch((e: unknown) => e)
  release()
  await first

  return (error as ErrIdempotencyInFlight).retryAfter
}

describe('Idempotency()', () => {
  it('refuses to install without a store', async () => {
    expect(await codeOf(boot(() => {}))).toBe('ERR_IDEMPOTENCY_CONFIGURATION')
  })

  it('refuses a store key that nothing is bound to', async () => {
    const kStore = token<IdempotencyStore>('test:idempotency-store')

    expect(await codeOf(boot(i => i.store(kStore)))).toBe('ERR_IDEMPOTENCY_CONFIGURATION')
  })

  it('binds a working IdempotencyService', async () => {
    const app = await boot(i => i.store(new MemoryIdempotencyStore()))
    const service = app.container.get(IdempotencyService)
    const fn = vi.fn(async () => 'v')

    await service.run('k1', fn)

    expect(await service.run('k1', fn)).toEqual({ value: 'v', replayed: true })
    expect(fn).toHaveBeenCalledTimes(1)
  })

  it('replays an annotated method and hands its context to a singleton in a container whose default scope is transient', async () => {
    const keys: Array<string | undefined> = []
    class Payments {
      constructor(private readonly context: IdempotencyContext) {}

      @Idempotent({ name: 'payments.charge', key: (orderID: string) => orderID })
      async charge(orderID: string): Promise<string> {
        keys.push(this.context.execution?.key)
        return `${orderID}:${keys.length}`
      }
    }
    const app = createApplication({
      container: new CaffeineIoC({ decorators: false, defaultScopeID: Scopes.TRANSIENT }),
    }).install(Idempotency(i => i.store(new MemoryIdempotencyStore())))
    app.container.bind(Payments, t => t.toSelf([IdempotencyContext]).lifetime(Scopes.SINGLETON))
    opened.push(app)
    await app.bootstrap()
    const payments = app.container.get(Payments)

    expect(await payments.charge('o1')).toBe('o1:1')
    expect(await payments.charge('o1')).toBe('o1:1')
    expect(keys).toEqual(['o1'])
  })

  it('uses the store bound under the key it is given', async () => {
    const store = new MemoryIdempotencyStore()
    const acquire = vi.spyOn(store, 'acquire')
    const app = createApplication({ container: new CaffeineIoC({ decorators: false }) }).install(
      Idempotency(i => i.store(IdempotencyStore)),
    )
    app.container.bind(IdempotencyStore, t => t.toValue(store))
    opened.push(app)
    await app.bootstrap()

    await app.container.get(IdempotencyService).run('k1', async () => 'v')

    expect(acquire).toHaveBeenCalledTimes(1)
  })

  it('lets a setter win over the same setting handed through config(...)', async () => {
    const both = await boot(i =>
      i
        .store(new MemoryIdempotencyStore())
        .config({ retryAfter: 9 * Second })
        .retryAfter(2 * Second),
    )
    const configOnly = await boot(i => i.store(new MemoryIdempotencyStore()).config({ retryAfter: 9 * Second }))

    expect(await retryAfterOf(both.container.get(IdempotencyService))).toBe(2 * Second)
    expect(await retryAfterOf(configOnly.container.get(IdempotencyService))).toBe(9 * Second)
  })

  it('applies the ttl and maxLockHold set on the builder', async () => {
    const app = await boot(i =>
      i
        .store(new MemoryIdempotencyStore())
        .ttl(90 * Second)
        .maxLockHold(45 * Second),
    )

    const { options } = app.container.get(IdempotencyService)
    expect([options.ttl, options.maxLockHold]).toEqual([90 * Second, 45 * Second])
  })

  it('writes its warnings to the application logger by default, to the logger given, and nowhere with false', async () => {
    const oversized = async (configure: (i: IdempotencyBuilder) => void, logger: Logger): Promise<void> => {
      const app = await boot(i => configure(i.store(new MemoryIdempotencyStore()).maxOutcomeSize(1 * Byte)), logger)
      await app.container.get(IdempotencyService).run('k1', async () => 'too large')
    }
    const byDefault: string[] = []
    const silenced: string[] = []
    const given: string[] = []
    const beside: string[] = []

    await oversized(() => {}, recordingLogger(byDefault))
    await oversized(i => i.logger(false), recordingLogger(silenced))
    await oversized(i => i.logger(recordingLogger(given)), recordingLogger(beside))

    const warning = 'Cannot store the idempotent outcome: it is larger than maxOutcomeSize; a duplicate will be refused'
    expect(byDefault.filter(message => message === warning)).toEqual([warning])
    expect(silenced.filter(message => message === warning)).toEqual([])
    expect(given).toEqual([warning])
    expect(beside.filter(message => message === warning)).toEqual([])
  })

  it('reads lockTtl from config(...) under the setter name lockTTL', async () => {
    const app = await boot(i => i.store(new MemoryIdempotencyStore()).config({ lockTtl: 18 * Second }))

    expect(app.container.get(IdempotencyService).options.lockTTL).toBe(18 * Second)
  })

  it('hands a listener added with on(...) the event of a duplicate', async () => {
    const replayed = vi.fn()
    const app = await boot(i => i.store(new MemoryIdempotencyStore()).on('replayed', replayed))
    const service = app.container.get(IdempotencyService)

    await service.run('k1', async () => 'v')
    await service.run('k1', async () => 'v')

    expect(replayed).toHaveBeenCalledTimes(1)
    expect(replayed.mock.calls[0]![0].outcome).toBe('value')
  })

  it('is installed under the name idempotency', async () => {
    const app = await boot(i => i.store(new MemoryIdempotencyStore()))

    expect(app.hasFeature('idempotency')).toBe(true)
  })
})

describe('Idempotency() and http', () => {
  // http reads it under its registered name: a route that declares idempotency and that no plugin serves fails
  // start-up rather than running unprotected.
  it('binds its route requirement under the name http checks', async () => {
    const app = await boot(i => i.store(new MemoryIdempotencyStore()))

    const requirements = app.container.getManyOptional(
      token<{ declares: string }>(Symbol.for('@caffeinejs/http:route-requirements')),
    )

    expect(requirements.map(r => r.declares)).toEqual(['idempotency'])
  })
})

describe('Idempotency(name)', () => {
  function plain(): Application {
    const app = createApplication({ container: new CaffeineIoC({ decorators: false }) })
    opened.push(app)
    return app
  }

  it('keeps the records of each instance in its own store', async () => {
    const app = plain()
      .install(Idempotency(i => i.store(new MemoryIdempotencyStore())))
      .install(Idempotency('payments', i => i.store(new MemoryIdempotencyStore())))
    await app.bootstrap()
    const main = app.container.get(IdempotencyService)
    const payments = app.container.get(IIdempotencyService('payments'))

    await main.run('k1', async () => 'main')

    expect(await payments.run('k1', async () => 'payments')).toEqual({ value: 'payments', replayed: false })
    expect(await payments.run('k1', async () => 'payments')).toEqual({ value: 'payments', replayed: true })
  })

  it('binds a named instance under its key alone', async () => {
    const app = plain().install(Idempotency('payments', i => i.store(new MemoryIdempotencyStore())))
    await app.bootstrap()

    expect(app.container.has(IIdempotencyService('payments'))).toBe(true)
    expect(app.container.has(IdempotencyService)).toBe(false)
    expect(app.hasFeature('idempotency:payments')).toBe(true)
    expect(app.hasFeature('idempotency')).toBe(false)
  })

  it('refuses a second instance under the same name, and takes default as the unnamed one', () => {
    const configure = (i: IdempotencyBuilder) => void i.store(new MemoryIdempotencyStore())
    const named = plain().install(Idempotency('payments', configure))
    const unnamed = plain().install(Idempotency(configure))

    expect(() => named.install(Idempotency('payments', configure))).toThrow(ErrFeatureAlreadyInstalled)
    expect(() => unnamed.install(Idempotency('default', configure))).toThrow(ErrFeatureAlreadyInstalled)
  })

  // The message is the only place that says which install failed.
  it('names a named instance in its configuration errors', async () => {
    const kStore = token<IdempotencyStore>('test:idempotency-store')
    const failures: Array<(i: IdempotencyBuilder) => void> = [
      () => {},
      i => i.store(kStore),
      i => i.store(new MemoryIdempotencyStore()).lockTTL(0),
    ]

    for (const configure of failures) {
      const error = await plain()
        .install(Idempotency('payments', configure))
        .bootstrap()
        .catch((e: unknown) => e)

      expect(error).toBeInstanceOf(ErrIdempotencyConfiguration)
      expect((error as Error).message).toContain('"payments"')
    }
  })

  it.each([
    { installs: ['orders', 'payments'], decorators: true, byHand: false },
    { installs: ['orders', 'payments', 'default'], decorators: true, byHand: false },
    { installs: ['orders', 'payments', 'default'], decorators: false, byHand: false },
    { installs: ['default', 'orders', 'payments'], decorators: false, byHand: false },
    { installs: ['orders', 'payments'], decorators: false, byHand: true },
  ])(
    "hands every instance's calls to one IdempotencyContext, the innermost one ($installs, decorators: $decorators)",
    async ({ installs, decorators, byHand }) => {
      const keys: Array<string | undefined> = []
      class Payments {
        constructor(readonly context: IdempotencyContext) {}

        @Idempotent({ instance: 'payments', name: 'payments.charge', key: (orderID: string) => orderID })
        async charge(_orderID: string): Promise<void> {
          keys.push(this.context.execution?.key)
        }
      }
      class Orders {
        constructor(
          readonly context: IdempotencyContext,
          readonly payments: Payments,
        ) {}

        @Idempotent({ instance: 'orders', name: 'orders.place', key: (orderID: string) => orderID })
        async place(_orderID: string): Promise<void> {
          keys.push(this.context.execution?.key)
          await this.payments.charge('p1')
          keys.push(this.context.execution?.key)
        }
      }
      const app = createApplication({ container: new CaffeineIoC({ decorators }) })
      for (const name of installs) {
        app.install(Idempotency(name, i => i.store(new MemoryIdempotencyStore())))
      }
      if (byHand) {
        app.container.bind(IdempotencyContext, t => t.toSelf([$i.optional(ContextStorage)]).lifetime(Scopes.SINGLETON))
      }
      app.container.bind(Payments, t => t.toSelf([IdempotencyContext]))
      app.container.bind(Orders, t => t.toSelf([IdempotencyContext, Payments]))
      opened.push(app)
      await app.bootstrap()

      const orders = app.container.get(Orders)

      await orders.place('o1')

      expect(keys).toEqual(['o1', 'p1', 'o1'])
      expect(orders.payments.context).toBe(orders.context)
    },
  )

  // Left running, the heartbeat would keep a closed application's leases from ever lapsing.
  it('stops renewing the leases of a named instance once the application is closed', async () => {
    const store = new MemoryIdempotencyStore()
    const extend = vi.spyOn(store, 'extend')
    const app = plain().install(Idempotency('payments', i => i.store(store)))
    await app.bootstrap()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    await app.container.get(IIdempotencyService('payments')).begin('k1')

    await vi.advanceTimersByTimeAsync(10 * Second)
    expect(extend).toHaveBeenCalledTimes(1)

    await app.close()
    await vi.advanceTimersByTimeAsync(60 * Second)
    expect(extend).toHaveBeenCalledTimes(1)
  })

  it('names the log child of a named instance after it', async () => {
    const names: string[] = []
    const logger: Logger = {
      ...newNoopLogger(),
      child: bindings => {
        names.push(String(bindings.name))
        return logger
      },
    }
    const app = createApplication({ container: new CaffeineIoC({ decorators: false }), logger })
      .install(Idempotency(i => i.store(new MemoryIdempotencyStore())))
      .install(Idempotency('payments', i => i.store(new MemoryIdempotencyStore())))
    opened.push(app)

    await app.bootstrap()

    expect(names.filter(name => name.startsWith('idempotency')).sort()).toEqual(['idempotency', 'idempotency:payments'])
  })

  it('gives each instance the settings and listeners of its own install alone', async () => {
    const seen: string[] = []
    const app = plain()
      .install(
        Idempotency(i =>
          i
            .store(new MemoryIdempotencyStore())
            .ttl(60 * Second)
            .on('acquired', e => seen.push(`main:${e.key}`)),
        ),
      )
      .install(
        Idempotency('payments', i =>
          i
            .store(new MemoryIdempotencyStore())
            .config({ ttl: 90 * Second, retryAfter: 7 * Second })
            .on('acquired', e => seen.push(`payments:${e.key}`)),
        ),
      )
    await app.bootstrap()
    const main = app.container.get(IdempotencyService)
    const payments = app.container.get(IIdempotencyService('payments'))

    await payments.run('p1', async () => 1)
    await main.run('m1', async () => 1)

    expect(seen).toEqual(['payments:p1', 'main:m1'])
    expect([main.options.ttl, payments.options.ttl]).toEqual([60 * Second, 90 * Second])
    expect([main.options.retryAfter, payments.options.retryAfter]).toEqual([1 * Second, 7 * Second])
  })

  it('uses the IdempotencyContext the application binds itself beside the unnamed instance', async () => {
    class OwnContext extends IdempotencyContext {
      constructor() {
        super()
      }
    }
    const app = plain().install(Idempotency(i => i.store(new MemoryIdempotencyStore())))
    app.container.bind(IdempotencyContext, t => t.toClass(OwnContext))
    await app.bootstrap()

    expect(app.container.get(IdempotencyContext)).toBeInstanceOf(OwnContext)
  })
})
