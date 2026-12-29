import { AsyncLocalStorage } from 'node:async_hooks'

import { describe, expect, it, vi } from 'vitest'

import { $aop, type JoinPoint, type MethodAspect } from './aop.js'
import type { Binding } from './binding.js'
import { CaffeineIoC } from './container.js'
import { ContextStorage, type ExecutionContext } from './context.js'
import { ErrInvalidAspect, ErrInvalidContainerState, ErrNoContextStorage, ErrScopeNotRegistered } from './errors.js'
import type { Factory } from './factory.js'
import { $i } from './injection.js'
import { token, type InjectionToken } from './key.js'
import { Refresher } from './refresher.js'
import type { ResolutionContext } from './resolution_context.js'
import { bindScope, Scopes, unbindScope, type Scope } from './scope.js'
import { Keys } from './symbols.js'

// No platform entry is loaded here, so no ContextStorageFactory is registered: the container is as it is in a browser.
describe('the container context storage', function () {
  it('has no context storage without a factory', async function () {
    const di = new CaffeineIoC({ decorators: false })
    await di.init()

    expect(di.has(ContextStorage)).toBe(false)
  })

  it('refuses a request-scoped binding without a context storage', async function () {
    class Session {}
    const di = new CaffeineIoC({ decorators: false })
    di.bind(Session, t => t.toSelf().lifetime(Scopes.REQUEST))

    const err = await di.init().catch((e: unknown) => e)

    expect(err).toBeInstanceOf(ErrScopeNotRegistered)
    expect((err as Error).message).toContain(
      'Cannot use scope "Request" for "Session": the container has no context storage',
    )
    expect((err as Error).message).toContain('container.bindContextStorage(storage)')
  })

  it('refuses to open a request scope without a context storage', async function () {
    const di = new CaffeineIoC({ decorators: false })
    await di.init()

    expect(() => di.requestScopeManager.enter(() => 1)).toThrow(ErrNoContextStorage)
    expect(() => di.requestScopeManager.enter(() => 1)).toThrow(
      'Cannot open a request scope: no context storage is bound',
    )
  })

  // The request scope is built when the container initializes, on the storage it holds then.
  it('refuses to open a request scope before init', function () {
    const di = new CaffeineIoC({ decorators: false }).bindContextStorage(new AsyncLocalStorage<ExecutionContext>())

    expect(() => di.requestScopeManager.enter(() => 1)).toThrow(ErrInvalidContainerState)
    expect(() => di.requestScopeManager.enter(() => 1)).toThrow(
      'Cannot open a request scope: the container has not initialized',
    )
  })

  it('binds the storage bound last before init, and runs the request scope on it', async function () {
    class Session {}
    const first = new AsyncLocalStorage<ExecutionContext>()
    const second = new AsyncLocalStorage<ExecutionContext>()
    const di = new CaffeineIoC({ decorators: false }).bindContextStorage(first).bindContextStorage(second)
    di.bind(Session, t => t.toSelf().lifetime(Scopes.REQUEST))
    await di.init()

    const seen = await di.requestScopeManager.run(() => [
      di.get(Session),
      di.get(Session),
      second.getStore() !== undefined,
      first.getStore() !== undefined,
    ])

    expect(di.get(ContextStorage)).toBe(second)
    expect(seen[0]).toBeInstanceOf(Session)
    expect(seen[1]).toBe(seen[0])
    expect(seen.slice(2)).toEqual([true, false])
  })

  // Initializing builds the request scope on the storage: a later one would never reach it.
  it('refuses a storage bound once compiling has started', async function () {
    const di = new CaffeineIoC({ decorators: false })
    await di.compile()

    expect(() => di.bindContextStorage(new AsyncLocalStorage<ExecutionContext>())).toThrow(ErrInvalidContainerState)
  })

  // Every container binds its own: a restored one takes it from its own factory, or from its own bindContextStorage().
  it('leaves the context storage out of a snapshot', async function () {
    const di = new CaffeineIoC({ decorators: false }).bindContextStorage(new AsyncLocalStorage<ExecutionContext>())
    await di.init()

    const restored = new CaffeineIoC({ decorators: false })
    restored.restore(di.snapshot())
    await restored.init()

    expect(restored.has(ContextStorage)).toBe(false)
  })
})

// A failed start-up must not repeat a factory's side effects, or start more of them, once it is known to have failed.
describe('initializing eager singletons', function () {
  // Bound first, so the bindings that depend on it reach it after its own resolution has failed.
  function failingFirst(): { di: CaffeineIoC; runs: () => number; later: () => number } {
    let failing = 0
    let later = 0
    class Failing {}
    class A {
      constructor(readonly failing: Failing) {}
    }
    class B {
      constructor(readonly failing: Failing) {}
    }
    class Later {}
    const di = new CaffeineIoC({ decorators: false })
    di.bind(Failing, t =>
      t
        .toFunction(() => {
          failing++
          throw new Error('down')
        })
        .lifetime(Scopes.SINGLETON)
        .lazy(false),
    )
    di.bind(A, t => t.toSelf([Failing]).lifetime(Scopes.SINGLETON).lazy(false))
    di.bind(B, t => t.toSelf([Failing]).lifetime(Scopes.SINGLETON).lazy(false))
    di.bind(Later, t =>
      t
        .toFunction(() => {
          later++
          return new Later()
        })
        .lifetime(Scopes.SINGLETON)
        .lazy(false),
    )
    return { di, runs: () => failing, later: () => later }
  }

  it("runs a failing eager singleton's factory once, however many eager singletons depend on it", async function () {
    const { di, runs } = failingFirst()

    await expect(di.init()).rejects.toThrow('down')
    await new Promise(resolve => setImmediate(resolve))

    expect(runs()).toBe(1)
  })

  it('creates no eager singleton after the first one fails', async function () {
    const { di, later } = failingFirst()

    await expect(di.init()).rejects.toThrow('down')
    await new Promise(resolve => setImmediate(resolve))

    expect(later()).toBe(0)
  })

  // A sync binding's factory that returns a promise still fails start-up when the promise rejects.
  it('fails start-up on an eager singleton whose factory returns a promise that rejects', async function () {
    class Pool {}
    const di = new CaffeineIoC({ decorators: false })
    di.bind(Pool, t =>
      t
        .toFunction(async () => {
          throw new Error('db down')
        })
        .lifetime(Scopes.SINGLETON)
        .lazy(false),
    )
    const failed: unknown[] = []
    di.hooks.on('onBindingInitializationFailed', ({ key }) => {
      failed.push(key)
    })

    await expect(di.init()).rejects.toThrow('db down')
    expect(failed).toEqual([Pool])
  })

  // Start-up failed on another binding: a promise it already made must not surface as an unhandled rejection.
  it('handles the rejection of a promise an earlier failed resolution created', async function () {
    class Pool {}
    class Consumer {
      constructor(readonly pool: Pool) {
        throw new Error('consumer failed')
      }
    }
    const di = new CaffeineIoC({ decorators: false })
    di.bind(Consumer, t => t.toSelf([Pool]).lifetime(Scopes.SINGLETON).lazy(false))
    di.bind(Pool, t =>
      t
        .toFunction(async () => {
          throw new Error('pool failed')
        })
        .lifetime(Scopes.SINGLETON)
        .lazy(false),
    )
    const unhandled = vi.fn()
    process.on('unhandledRejection', unhandled)

    try {
      await expect(di.init()).rejects.toThrow('consumer failed')
      await new Promise(resolve => setImmediate(resolve))

      expect(unhandled).toHaveBeenCalledTimes(0)
    } finally {
      process.off('unhandledRejection', unhandled)
    }
  })

  // `init()` waits on a dependant while the promise it created for its dependency has already rejected.
  it('handles the rejection of a promise created for a dependency while start-up waits on its dependant', async function () {
    class Pool {}
    class Consumer {}
    const held = Promise.withResolvers<void>()
    const di = new CaffeineIoC({ decorators: false })
    di.bind(Consumer, t =>
      t
        .toFunction(
          async (_pool: unknown) => {
            await held.promise
            return new Consumer()
          },
          [Pool],
        )
        .lifetime(Scopes.SINGLETON)
        .lazy(false),
    )
    di.bind(Pool, t =>
      t
        .toFunction(async () => {
          throw new Error('pool failed')
        })
        .lifetime(Scopes.SINGLETON)
        .lazy(false),
    )
    const unhandled = vi.fn()
    process.on('unhandledRejection', unhandled)

    try {
      const failure = di.init()
      failure.catch(() => undefined)
      await new Promise(resolve => setImmediate(resolve))
      held.resolve()

      await expect(failure).rejects.toThrow('pool failed')
      expect(unhandled).toHaveBeenCalledTimes(0)
    } finally {
      process.off('unhandledRejection', unhandled)
    }
  })

  it('handles the rejection of a promise created before a failure listener that throws', async function () {
    class Pool {}
    class Consumer {
      constructor(readonly pool: Pool) {
        throw new Error('consumer failed')
      }
    }
    const di = new CaffeineIoC({ decorators: false })
    di.bind(Consumer, t => t.toSelf([Pool]).lifetime(Scopes.SINGLETON).lazy(false))
    di.bind(Pool, t =>
      t
        .toFunction(async () => {
          throw new Error('pool failed')
        })
        .lifetime(Scopes.SINGLETON)
        .lazy(false),
    )
    di.hooks.on('onBindingInitializationFailed', () => {
      throw new Error('listener failed')
    })
    const unhandled = vi.fn()
    process.on('unhandledRejection', unhandled)

    try {
      await expect(di.init()).rejects.toThrow('listener failed')
      await new Promise(resolve => setImmediate(resolve))

      expect(unhandled).toHaveBeenCalledTimes(0)
    } finally {
      process.off('unhandledRejection', unhandled)
    }
  })

  // A scope of the application's own that creates eagerly and caches holds such a promise too.
  it('handles the rejection of such a promise held by an eager scope of its own', async function () {
    const kEager = token<Scope>(Symbol('eager-caching'))
    const cache = new Map<number, unknown>()
    bindScope(kEager, () => ({
      provide: <T>(ctx: ResolutionContext, factory: Factory<T>): T => {
        if (!cache.has(ctx.binding.id)) {
          cache.set(ctx.binding.id, factory(ctx))
        }
        return cache.get(ctx.binding.id) as T
      },
      cachedInstance: <T>(binding: Binding): T | undefined => cache.get(binding.id) as T | undefined,
      instances: () => [],
      clear: () => cache.clear(),
      reset: (binding: Binding) => void cache.delete(binding.id),
      configure: () => undefined,
      lazy: false,
      durable: true,
    }))
    class Pool {}
    class Consumer {
      constructor(readonly pool: Pool) {
        throw new Error('consumer failed')
      }
    }
    const di = new CaffeineIoC({ decorators: false })
    di.bind(Consumer, t => t.toSelf([Pool]).lifetime(Scopes.SINGLETON).lazy(false))
    di.bind(Pool, t =>
      t
        .toFunction(async () => {
          throw new Error('pool failed')
        })
        .lifetime(kEager),
    )
    const unhandled = vi.fn()
    process.on('unhandledRejection', unhandled)

    try {
      await expect(di.init()).rejects.toThrow('consumer failed')
      await new Promise(resolve => setImmediate(resolve))

      expect(unhandled).toHaveBeenCalledTimes(0)
    } finally {
      process.off('unhandledRejection', unhandled)
      unbindScope(kEager)
    }
  })

  // A listener that throws fails start-up, and is reported as the failure of the binding it was told about.
  it('reports a throwing initialized listener as the failure of that binding', async function () {
    class Service {}
    const di = new CaffeineIoC({ decorators: false })
    di.bind(Service, t => t.toSelf().lifetime(Scopes.SINGLETON).lazy(false))
    const listenerErr = new Error('listener failed')
    di.hooks.on('onBindingInitialized', ({ key }) => {
      if (key === Service) {
        throw listenerErr
      }
    })
    const failed: Array<{ key: unknown; error: unknown }> = []
    di.hooks.on('onBindingInitializationFailed', ({ key, error }) => {
      failed.push({ key, error })
    })

    await expect(di.init()).rejects.toBe(listenerErr)
    expect(failed).toEqual([{ key: Service, error: listenerErr }])
  })

  // Promise assimilation reads `then` once; reading it again could see something else.
  it('reads the then of a thenable an eager factory returns once', async function () {
    class Lazy {}
    let reads = 0
    const thenable = {
      get then() {
        reads++
        return (resolve: (value: string) => void) => resolve('ready')
      },
    }
    const di = new CaffeineIoC({ decorators: false })
    di.bind(Lazy, t =>
      t
        .toFunction(() => thenable as never)
        .lifetime(Scopes.SINGLETON)
        .lazy(false),
    )

    await di.init()

    expect(reads).toBe(1)
  })

  it('reports one initialization failure, under the binding that failed', async function () {
    const { di } = failingFirst()
    const failed: unknown[] = []
    di.hooks.on('onBindingInitializationFailed', ({ key }) => {
      failed.push(key)
    })

    await expect(di.init()).rejects.toThrow('down')
    await new Promise(resolve => setImmediate(resolve))

    expect(failed.map(key => (key as { name: string }).name)).toEqual(['Failing'])
  })

  it('reports the failure under the eager binding being created when a dependency it injects throws', async function () {
    class Pool {}
    class Consumer {
      constructor(readonly pool: Pool) {}
    }
    const di = new CaffeineIoC({ decorators: false })
    di.bind(Consumer, t => t.toSelf([Pool]).lifetime(Scopes.SINGLETON).lazy(false))
    di.bind(Pool, t =>
      t
        .toFunction(() => {
          throw new Error('pool down')
        })
        .lifetime(Scopes.SINGLETON)
        .lazy(false),
    )
    const failed: unknown[] = []
    di.hooks.on('onBindingInitializationFailed', ({ key }) => {
      failed.push(key)
    })

    await expect(di.init()).rejects.toThrow('pool down')
    await new Promise(resolve => setImmediate(resolve))

    expect(failed).toEqual([Consumer])
  })

  // Work a factory started before the failure is still running: it fails rather than build anything.
  it('fails a binding that work still running resolves once start-up has failed, and creates nothing', async function () {
    class Warmup {}
    class Failing {}
    class Pool {}
    const held = Promise.withResolvers<void>()
    const reached = Promise.withResolvers<unknown>()
    let pools = 0
    const di = new CaffeineIoC({ decorators: false })
    di.bind(Warmup, t =>
      t
        .toFunction(async () => {
          await null
          try {
            di.get(Pool)
            reached.resolve(undefined)
          } catch (err) {
            reached.resolve(err)
          }
          await held.promise
          return new Warmup()
        })
        .lifetime(Scopes.SINGLETON)
        .lazy(false),
    )
    di.bind(Failing, t =>
      t
        .toFunction(() => {
          throw new Error('start-up failed')
        })
        .lifetime(Scopes.SINGLETON)
        .lazy(false),
    )
    di.bind(Pool, t =>
      t
        .toFunction(() => {
          pools++
          return Promise.reject(new Error('pool failed'))
        })
        .lifetime(Scopes.SINGLETON)
        .lazy(false),
    )
    const unhandled = vi.fn()
    process.on('unhandledRejection', unhandled)

    try {
      const failure = di.init()
      failure.catch(() => undefined)

      await expect(failure).rejects.toThrow('start-up failed')
      expect(await reached.promise).toEqual(new Error('start-up failed'))
      await new Promise(resolve => setImmediate(resolve))

      expect(pools).toBe(0)
      expect(unhandled).toHaveBeenCalledTimes(0)
    } finally {
      held.resolve()
      process.off('unhandledRejection', unhandled)
    }
  })

  // The failure stops what is not built yet; what start-up already created stays what it was.
  it('still resolves an instance created before start-up failed, to work still running', async function () {
    class Created {}
    class Warmup {}
    class Failing {}
    const held = Promise.withResolvers<void>()
    const reached = Promise.withResolvers<unknown>()
    let created = 0
    const di = new CaffeineIoC({ decorators: false })
    di.bind(Created, t =>
      t
        .toFunction(() => {
          created++
          return new Created()
        })
        .lifetime(Scopes.SINGLETON)
        .lazy(false),
    )
    di.bind(Warmup, t =>
      t
        .toFunction(async () => {
          await null
          reached.resolve(di.get(Created))
          await held.promise
          return new Warmup()
        })
        .lifetime(Scopes.SINGLETON)
        .lazy(false),
    )
    di.bind(Failing, t =>
      t
        .toFunction(() => {
          throw new Error('start-up failed')
        })
        .lifetime(Scopes.SINGLETON)
        .lazy(false),
    )

    try {
      await expect(di.init()).rejects.toThrow('start-up failed')

      expect(await reached.promise).toBeInstanceOf(Created)
      expect(created).toBe(1)
    } finally {
      held.resolve()
    }
  })

  // A factory still running after init() has rejected, and the caller has seen it, meets the same policy.
  describe('after init() has rejected', function () {
    function failedStart(): {
      di: CaffeineIoC
      resume: () => void
      lookup: Promise<{ created: unknown; unbuilt: unknown }>
      pools: () => number
      created: () => unknown
      createdKey: InjectionToken
    } {
      class Created {}
      class Late {}
      class Failing {}
      class Pool {}
      const held = Promise.withResolvers<void>()
      const lookup = Promise.withResolvers<{ created: unknown; unbuilt: unknown }>()
      let pools = 0
      let created: unknown
      const di = new CaffeineIoC({ decorators: false })
      di.hooks.on('onBindingInitialized', ({ key, instance }) => {
        if (key === Created) {
          created = instance
        }
      })
      const attempt = (key: unknown): unknown => {
        try {
          return di.get(key as typeof Created)
        } catch (err) {
          return err
        }
      }
      di.bind(Created, t => t.toSelf().lifetime(Scopes.SINGLETON).lazy(false))
      di.bind(Late, t =>
        t
          .toFunction(async () => {
            await held.promise
            lookup.resolve({ created: attempt(Created), unbuilt: attempt(Pool) })
            return new Late()
          })
          .lifetime(Scopes.SINGLETON)
          .lazy(false),
      )
      di.bind(Failing, t =>
        t
          .toFunction(() => {
            throw new Error('start-up failed')
          })
          .lifetime(Scopes.SINGLETON)
          .lazy(false),
      )
      di.bind(Pool, t =>
        t
          .toFunction(() => {
            pools++
            return new Pool()
          })
          .lifetime(Scopes.SINGLETON)
          .lazy(true),
      )
      return {
        di,
        resume: () => held.resolve(),
        lookup: lookup.promise,
        pools: () => pools,
        created: () => created,
        createdKey: Created,
      }
    }

    it('still resolves an instance already created', async function () {
      const { di, resume, lookup, created } = failedStart()
      await expect(di.init()).rejects.toThrow('start-up failed')

      resume()

      expect(created()).not.toBe(undefined)
      expect((await lookup).created).toBe(created())
    })

    it('still resolves an instance already created through a resolver', async function () {
      const { di, created, createdKey } = failedStart()
      await expect(di.init()).rejects.toThrow('start-up failed')

      expect(di.resolver(createdKey)()).toBe(created())
    })

    it('fails a binding not yet created with the start-up error, building nothing', async function () {
      const { di, resume, lookup, pools } = failedStart()
      await expect(di.init()).rejects.toThrow('start-up failed')

      resume()

      expect((await lookup).unbuilt).toEqual(new Error('start-up failed'))
      expect(pools()).toBe(0)
    })
  })

  it('refuses to reset once start-up has failed, building nothing', async function () {
    class First {}
    class Skipped {}
    let skipped = 0
    const di = new CaffeineIoC({ decorators: false })
    di.bind(First, t =>
      t.toAsyncFactory(async () => {
        throw new Error('start-up failed')
      }),
    )
    di.bind(Skipped, t =>
      t.toAsyncFactory(async () => {
        skipped++
        return new Skipped()
      }),
    )
    await expect(di.init()).rejects.toThrow('start-up failed')

    await expect(di.resetInstance(Skipped)).rejects.toThrow('start-up failed')
    await expect(di.resetInstances()).rejects.toThrow('start-up failed')

    expect(skipped).toBe(0)
  })

  // A failure while compiling fails the container too: a reset builds nothing afterwards.
  it('refuses to reset after compiling failed, building nothing', async function () {
    class Pool {}
    class Missing {}
    class Consumer {
      constructor(readonly missing: Missing) {}
    }
    let pools = 0
    const di = new CaffeineIoC({ decorators: false })
    di.bind(Pool, t =>
      t.toAsyncFactory(async () => {
        pools++
        return new Pool()
      }),
    )
    di.bind(Consumer, t => t.toSelf([Missing]))
    const failure = await di.init().catch((err: unknown) => err)

    await expect(di.resetInstance(Pool)).rejects.toBe(failure)

    expect(pools).toBe(0)
  })

  // One eager factory may wait on another created after it, as a readiness signal does.
  it('starts every eager factory before waiting on a promise one returns', async function () {
    class First {}
    class Second {}
    const ready = Promise.withResolvers<void>()
    let secondStarted = false
    const di = new CaffeineIoC({ decorators: false })
    di.bind(First, t =>
      t
        .toFunction(async () => {
          await ready.promise
          return new First()
        })
        .lifetime(Scopes.SINGLETON)
        .lazy(false),
    )
    di.bind(Second, t =>
      t
        .toFunction(() => {
          secondStarted = true
          ready.resolve()
          return new Second()
        })
        .lifetime(Scopes.SINGLETON)
        .lazy(false),
    )

    const initialized = di.init()
    await new Promise(resolve => setImmediate(resolve))

    expect(secondStarted).toBe(true)
    await initialized
  })

  // The factory reaches the pool after its first await, and holds it while it waits on something else.
  it('fails start-up, with no unhandled rejection, on a dependency a factory reached after its first await', async function () {
    class Pool {}
    class Warmup {}
    const held = Promise.withResolvers<void>()
    const di = new CaffeineIoC({ decorators: false })
    di.bind(Warmup, t =>
      t
        .toFunction(async () => {
          await null
          di.get(Pool)
          await held.promise
          return new Warmup()
        })
        .lifetime(Scopes.SINGLETON)
        .lazy(false),
    )
    di.bind(Pool, t =>
      t
        .toFunction(() => Promise.reject(new Error('pool failed')))
        .lifetime(Scopes.SINGLETON)
        .lazy(false),
    )
    const unhandled = vi.fn()
    process.on('unhandledRejection', unhandled)

    try {
      const failure = di.init()
      failure.catch(() => undefined)
      await new Promise(resolve => setImmediate(resolve))

      expect(unhandled).toHaveBeenCalledTimes(0)
      held.resolve()
      await expect(failure).rejects.toThrow('pool failed')
    } finally {
      held.resolve()
      process.off('unhandledRejection', unhandled)
    }
  })
})

// An async binding resolves after every async binding its resolution reaches, whatever the registration order.
describe('ordering async bindings', function () {
  class Telemetry {
    readonly kind = 'telemetry'
  }
  class Service {
    constructor(readonly telemetry: Telemetry) {}
    run(): string {
      return 'ran'
    }
  }
  class Warmup {
    constructor(readonly service: Service) {}
  }

  it('resolves one after an async binding it reaches through a synchronous class', async function () {
    const di = new CaffeineIoC({ decorators: false })
    di.bind(Warmup, t => t.toAsyncFactory(async (service: Service) => new Warmup(service), [Service]))
    di.bind(Service, t => t.toSelf([Telemetry]))
    di.bind(Telemetry, t => t.toAsyncFactory(async () => new Telemetry()))

    await di.init()

    expect(di.get(Warmup).service.telemetry).toBe(di.get(Telemetry))
  })

  // Counted as a dependency, the deferred key would close a circle, and neither binding would come first.
  it('resolves one that defers another before it, when the other is injected with the first', async function () {
    const di = new CaffeineIoC({ decorators: false })
    di.bind(Service, t => t.toAsyncFactory(async (telemetry: Telemetry) => new Service(telemetry), [Telemetry]))
    di.bind(Telemetry, t =>
      t.toAsyncFactory(
        async (service: Service) => Object.assign(new Telemetry(), { run: () => service.run() }),
        [$i.defer(() => Service)],
      ),
    )

    await di.init()

    expect(di.get(Service).telemetry).toBe(di.get(Telemetry))
    expect((di.get(Telemetry) as Telemetry & { run(): string }).run()).toBe('ran')
  })

  it('resolves one after an async binding it names by one of its names', async function () {
    const kPrimary = token<Telemetry>(Symbol('primary-telemetry'))
    const di = new CaffeineIoC({ decorators: false })
    di.bind(Warmup, t =>
      t.toAsyncFactory(async (telemetry: Telemetry) => new Warmup(new Service(telemetry)), [kPrimary]),
    )
    di.bind(Telemetry, t => t.toAsyncFactory(async () => new Telemetry()).names(kPrimary))

    await di.init()

    expect(di.get(Warmup).service.telemetry).toBe(di.get(Telemetry))
  })

  it('resolves one after an async binding an object injection names under a symbol', async function () {
    const kTelemetry = Symbol('telemetry')
    const di = new CaffeineIoC({ decorators: false })
    di.bind(Warmup, t =>
      t.toAsyncFactory(
        async (deps: { [kTelemetry]: Telemetry }) => new Warmup(new Service(deps[kTelemetry])),
        [$i.object({ [kTelemetry]: Telemetry })],
      ),
    )
    di.bind(Telemetry, t => t.toAsyncFactory(async () => new Telemetry()))

    await di.init()

    expect(di.get(Warmup).service.telemetry).toBe(di.get(Telemetry))
  })

  it('resolves one after an async binding it reaches through a property injection', async function () {
    class Reporter {
      telemetry?: Telemetry
    }
    class Report {
      constructor(readonly reporter: Reporter) {}
    }
    const di = new CaffeineIoC({ decorators: false })
    di.bind(Report, t => t.toAsyncFactory(async (reporter: Reporter) => new Report(reporter), [Reporter]))
    di.bind(Reporter, t => t.toSelf().injectProperty('telemetry', Telemetry))
    di.bind(Telemetry, t => t.toAsyncFactory(async () => new Telemetry()))

    await di.init()

    expect(di.get(Report).reporter.telemetry).toBe(di.get(Telemetry))
  })

  // A value names no binding: nothing to order against.
  it('hands an injected value through, ordering nothing by it', async function () {
    const di = new CaffeineIoC({ decorators: false })
    di.bind(Warmup, t =>
      t.toAsyncFactory(
        async (telemetry: Telemetry, label: string) => new Warmup(new Service(Object.assign(telemetry, { label }))),
        [Telemetry, $i.just('warmup')],
      ),
    )
    di.bind(Telemetry, t => t.toAsyncFactory(async () => new Telemetry()))

    await di.init()

    expect(di.get(Warmup).service.telemetry).toEqual(Object.assign(new Telemetry(), { label: 'warmup' }))
  })

  // Resolution takes the primary: a secondary that depends on the consumer closes no cycle.
  it('resolves one after the primary async binding of a shared token, ignoring a secondary that depends on it', async function () {
    const kStore = token<Telemetry>(Symbol('store'))
    class Secondary {
      constructor(readonly warmup: Warmup) {}
    }
    const di = new CaffeineIoC({ decorators: false })
    di.bind(Warmup, t => t.toAsyncFactory(async (store: Telemetry) => new Warmup(new Service(store)), [kStore]))
    di.bind(kStore, t => t.toAsyncFactory(async () => new Telemetry()).primary())
    di.bind(Secondary, t => t.toAsyncFactory(async (warmup: Warmup) => new Secondary(warmup), [Warmup]).names(kStore))

    await di.init()

    expect(di.get(Warmup).service.telemetry).toBe(di.get(kStore))
  })

  // An optional deferred key resolves at once, not through a proxy: it orders.
  it('resolves one after an async binding it names as an optional deferred key', async function () {
    const di = new CaffeineIoC({ decorators: false })
    di.bind(Warmup, t =>
      t.toAsyncFactory(
        async (telemetry: Telemetry | undefined) => new Warmup(new Service(telemetry ?? new Telemetry())),
        [$i.optional($i.defer(() => Telemetry))],
      ),
    )
    di.bind(Telemetry, t => t.toAsyncFactory(async () => new Telemetry()))

    await di.init()

    expect(di.get(Warmup).service.telemetry).toBe(di.get(Telemetry))
  })

  // Ordering reads the aspects as compile wove them, not by asking the pointcut again.
  it('resolves one after an async binding of an aspect whose pointcut reads the class interceptors', async function () {
    class Audit implements MethodAspect {
      constructor(readonly telemetry: Telemetry) {}
      around(jp: JoinPoint): unknown {
        return jp.proceed()
      }
    }
    class Plain {
      run(): string {
        return 'ran'
      }
    }
    class Caller {
      constructor(readonly ran: string) {}
    }
    const di = new CaffeineIoC({ decorators: false })
    di.bind(Caller, t => t.toAsyncFactory(async (plain: Plain) => new Caller(plain.run()), [Plain]))
    di.bind(Plain, t => t.toSelf())
    di.aspect(Audit, s =>
      s
        .toClass(Audit, [Telemetry])
        .pointcuts($aop.pointcut(({ binding }, cls) => cls === Plain && binding.interceptors.length === 0, 'run')),
    )
    di.bind(Telemetry, t => t.toAsyncFactory(async () => new Telemetry()))

    await di.init()

    expect(di.get(Caller).ran).toBe('ran')
  })

  // A collection resolves every deferred key at once: only a lone, required deferred key waits behind a proxy.
  it('resolves one after an async binding a collection of deferred keys holds', async function () {
    class Pools {
      constructor(readonly all: Telemetry[]) {}
    }
    const di = new CaffeineIoC({ decorators: false })
    di.bind(Pools, t =>
      t.toAsyncFactory(async (all: Telemetry[]) => new Pools(all), [$i.allOf($i.defer(() => Telemetry))]),
    )
    di.bind(Telemetry, t => t.toAsyncFactory(async () => new Telemetry()))

    await di.init()

    expect(di.get(Pools).all).toEqual([di.get(Telemetry)])
  })

  // A map holds named bindings only: an unnamed one that depends on the consumer closes no cycle.
  it('resolves one after the named async bindings of a map, ignoring an unnamed one that depends on it', async function () {
    const kGroup = token<Telemetry>(Symbol('group'))
    class Members {
      constructor(readonly members: Map<unknown, Telemetry>) {}
    }
    class Member extends Telemetry {}
    class Unnamed extends Telemetry {
      constructor(readonly members: Members) {
        super()
      }
    }
    // The cycle check counts the unnamed binding, which a map never builds: it is turned off so start-up reaches the
    // ordering.
    const di = new CaffeineIoC({ decorators: false, checks: { circularReferences: false } })
    di.bind(Members, t =>
      t.toAsyncFactory(async (members: Map<unknown, Telemetry>) => new Members(members), [$i.mapped(kGroup)]),
    )
    di.bind(kGroup, t => t.toAsyncFactory(async (members: Members) => new Unnamed(members), [Members]))
    di.bind(Member, t => t.toAsyncFactory(async () => new Member()).names(kGroup))

    await di.init()

    expect([...di.get(Members).members.values()]).toEqual([di.get(Member)])
  })

  // A collection never hands a consumer the bindings that answer to its own key: they order nothing for it.
  it('ignores, in a collection, a binding that also answers to the consumer key', async function () {
    const kConsumer = token<Telemetry>(Symbol('consumer'))
    const kItems = token<Telemetry>(Symbol('items'))
    class Item extends Telemetry {}
    class Consumer extends Telemetry {
      constructor(readonly items: Telemetry[]) {
        super()
      }
    }
    const di = new CaffeineIoC({ decorators: false })
    di.bind(kConsumer, t =>
      t.toAsyncFactory(async (items: Telemetry[]) => new Consumer(items), [$i.allOf(kItems)]).primary(),
    )
    di.bind(Telemetry, t =>
      t.toAsyncFactory(async (consumer: Telemetry) => new Item(), [kConsumer]).names(kItems, kConsumer),
    )
    di.bind(Item, t => t.toAsyncFactory(async () => new Item()).names(kItems))

    await di.init()

    expect((di.get(kConsumer) as Consumer).items).toEqual([di.get(Item)])
  })

  // A collection of a deferred key never hands the consumer the bindings of its own key, its own key included.
  it('ignores, in a collection of a deferred key, the bindings that answer to the consumer key', async function () {
    const kSelf = token<Telemetry>(Symbol('self'))
    class Other extends Telemetry {
      constructor(readonly self: Telemetry) {
        super()
      }
    }
    class All extends Telemetry {
      constructor(readonly all: Telemetry[]) {
        super()
      }
    }
    const di = new CaffeineIoC({ decorators: false })
    di.bind(Other, t => t.toAsyncFactory(async (self: Telemetry) => new Other(self), [kSelf]).names(kSelf))
    di.bind(kSelf, t =>
      t.toAsyncFactory(async (all: Telemetry[]) => new All(all), [$i.allOf($i.defer(() => kSelf))]).primary(),
    )

    await di.init()

    expect((di.get(kSelf) as All).all).toEqual([])
    expect(di.get(Other).self).toBe(di.get(kSelf))
  })

  // A provider resolves later: it orders nothing, so it closes no cycle.
  it('orders nothing by a provider it injects', async function () {
    class Starter extends Telemetry {
      constructor(readonly warmup: unknown) {
        super()
      }
    }
    const di = new CaffeineIoC({ decorators: false })
    di.bind(Warmup, t => t.toAsyncFactory(async (service: Service) => new Warmup(service), [Service]))
    di.bind(Service, t => t.toSelf([Starter]))
    di.bind(Starter, t => t.toAsyncFactory(async (warmup: unknown) => new Starter(warmup), [$i.provide(Warmup)]))

    await di.init()

    expect(di.get(Warmup)).toBeInstanceOf(Warmup)
  })

  // The aspect is resolved when the class it weaves is: its own dependencies are reached too.
  it('resolves one after an async binding an aspect of a class it injects depends on', async function () {
    class Audit implements MethodAspect {
      constructor(readonly telemetry: Telemetry) {}
      around(jp: JoinPoint): unknown {
        return jp.proceed()
      }
    }
    class Plain {
      run(): string {
        return 'ran'
      }
    }
    class Caller {
      constructor(readonly ran: string) {}
    }
    const di = new CaffeineIoC({ decorators: false })
    di.bind(Caller, t => t.toAsyncFactory(async (plain: Plain) => new Caller(plain.run()), [Plain]))
    di.bind(Plain, t => t.toSelf())
    di.aspect(Audit, s => s.toClass(Audit, [Telemetry]).pointcuts($aop.forClass(Plain, 'run')))
    di.bind(Telemetry, t => t.toAsyncFactory(async () => new Telemetry()))

    await di.init()

    expect(di.get(Caller).ran).toBe('ran')
  })
})

describe('resetting async bindings', function () {
  class Pool {
    open = true
  }
  class Client {
    constructor(readonly pool: Pool) {}
  }

  // Torn down after what depends on it and rebuilt before it: a client never holds a closed pool.
  it('tears a client down before its pool, and rebuilds it on the new pool, in a bulk reset', async function () {
    const poolOpenAtClientTeardown: boolean[] = []
    const di = new CaffeineIoC({ decorators: false })
    di.bind(Client, t =>
      t
        .toAsyncFactory(async (pool: Pool) => new Client(pool), [Pool])
        .preDestroy(client => void poolOpenAtClientTeardown.push(client.pool.open)),
    )
    di.bind(Pool, t =>
      t
        .toAsyncFactory(async () => new Pool())
        .preDestroy(pool => {
          pool.open = false
        }),
    )
    await di.init()
    const before = di.get(Pool)

    await di.resetInstances()

    expect(poolOpenAtClientTeardown).toEqual([true])
    expect(di.get(Pool)).not.toBe(before)
    expect(di.get(Client).pool).toBe(di.get(Pool))
    expect(di.get(Client).pool.open).toBe(true)
  })

  // A second bulk reset waits for the first: an earlier rebuild never lands after a later one destroyed its pool.
  it('runs overlapping bulk resets one after the other', async function () {
    const paused: Array<Promise<void>> = []
    const di = new CaffeineIoC({ decorators: false })
    di.bind(Client, t =>
      t.toAsyncFactory(
        async (pool: Pool) => {
          await paused.shift()
          return new Client(pool)
        },
        [Pool],
      ),
    )
    di.bind(Pool, t =>
      t
        .toAsyncFactory(async () => new Pool())
        .preDestroy(pool => {
          pool.open = false
        }),
    )
    await di.init()
    const held = Promise.withResolvers<void>()
    paused.push(held.promise)

    const first = di.resetInstances()
    await new Promise(resolve => setImmediate(resolve))
    const second = di.resetInstances()
    await new Promise(resolve => setImmediate(resolve))
    held.resolve()
    await Promise.all([first, second])

    expect(di.get(Client).pool).toBe(di.get(Pool))
    expect(di.get(Client).pool.open).toBe(true)
  })

  // Compiled but not yet initialized, a bulk reset still builds the async bindings, as a single reset does.
  it('builds the async bindings in a bulk reset once compiled, before init()', async function () {
    let pools = 0
    const di = new CaffeineIoC({ decorators: false })
    di.bind(Pool, t =>
      t.toAsyncFactory(async () => {
        pools++
        return new Pool()
      }),
    )
    await di.compile()

    await di.resetInstances()

    expect(pools).toBe(1)
  })
})

describe('a reset that overlaps other work on its key', function () {
  class Conn {}

  // `hook` runs for the first instance destroyed; every later one is only recorded.
  async function containerWith(hook: () => void | Promise<void> = () => undefined) {
    const kConns = token<Record<string, unknown>>(Symbol('conns'))
    const destroyed: Conn[] = []
    class Remote {}
    const di = new CaffeineIoC({ decorators: false })
    di.bind(Conn, t =>
      t
        .toSelf()
        .lazy()
        .names(kConns)
        .preDestroy(async conn => {
          destroyed.push(conn)
          if (destroyed.length === 1) {
            await hook()
          }
        }),
    )
    di.bind(Remote, t => t.toAsyncFactory(async () => new Remote()).names(kConns))
    await di.init()
    return { di, destroyed, kConns }
  }

  type Reset = (di: CaffeineIoC, kConns: InjectionToken) => void | Promise<void>
  const resets: Array<[string, Reset]> = [
    ['resetInstance()', di => di.resetInstance(Conn)],
    ['resetInstance() of a key that also has an async binding', (di, kConns) => di.resetInstance(kConns)],
    ['resetBinding()', di => di.resetBinding(di.getBinding(Conn)!)],
    ['resetInstances()', di => di.resetInstances()],
  ]

  it.each(resets)('builds a new instance while the hook of the old one runs, with %s', async function (_name, reset) {
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const { di, destroyed, kConns } = await containerWith(() => {
      entered.resolve()
      return release.promise
    })
    const old = di.get(Conn)

    const resetting = reset(di, kConns)
    await entered.promise
    const built = di.get(Conn)
    release.resolve()
    await resetting

    expect(built).not.toBe(old)
    expect(di.get(Conn)).toBe(built)

    await di.dispose()

    expect(destroyed).toHaveLength(2)
    expect(destroyed[0]).toBe(old)
    expect(destroyed[1]).toBe(built)
  })

  it('runs the hook of an instance once when two resets of its key overlap', async function () {
    const { di, destroyed } = await containerWith(() => Promise.resolve())
    const old = di.get(Conn)

    await Promise.all([di.resetInstance(Conn), di.resetInstance(Conn)])

    expect(destroyed).toHaveLength(1)
    expect(destroyed[0]).toBe(old)
  })

  it('keeps an instance first built while the reset settles, and destroys it at disposal', async function () {
    const { di, destroyed } = await containerWith()

    const resetting = di.resetInstance(Conn)
    const built = di.get(Conn)
    await resetting

    expect(di.get(Conn)).toBe(built)
    expect(destroyed).toHaveLength(0)

    await di.dispose()

    expect(destroyed).toHaveLength(1)
    expect(destroyed[0]).toBe(built)
  })
})

describe('the container refresher', function () {
  it('is bound under the Refresher token', async function () {
    const di = new CaffeineIoC({ decorators: false })
    await di.init()

    expect(di.get(Refresher)).toBe(di.refresher)
  })
})

describe("the container's own bindings", function () {
  // The default scope applies to what names none of its own: these are one per container whatever it is.
  it('are injected into a singleton in a container whose default scope is transient', async function () {
    class Service {
      constructor(
        readonly storage: unknown,
        readonly refresher: unknown,
        readonly requestScopeManager: unknown,
      ) {}
    }
    const storage = new AsyncLocalStorage<ExecutionContext>()
    const di = new CaffeineIoC({ decorators: false, defaultScopeID: Scopes.TRANSIENT }).bindContextStorage(storage)
    di.bind(Service, t => t.toSelf([ContextStorage, Refresher, Keys.kRequestScopeManager]).lifetime(Scopes.SINGLETON))
    await di.init()

    const service = di.get(Service)
    expect(service.storage).toBe(storage)
    expect(service.refresher).toBe(di.refresher)
    expect(service.requestScopeManager).toBe(di.requestScopeManager)
  })
})

describe('an aspect registered by hand', function () {
  it('is one per container in a container whose default scope is transient', async function () {
    let built = 0
    const calls: Array<string | symbol> = []
    class Audit implements MethodAspect {
      constructor() {
        built++
      }

      before(jp: JoinPoint): void {
        calls.push(jp.methodName)
      }
    }
    class Service {
      run(): string {
        return 'ran'
      }
    }
    const di = new CaffeineIoC({ decorators: false, defaultScopeID: Scopes.TRANSIENT })
    di.bind(Service, t => t.toSelf())
    di.aspect(Audit, s => s.toSelf().pointcuts($aop.forClass(Service, 'run')))
    await di.init()

    const first = di.get(Service)
    const second = di.get(Service)
    first.run()
    second.run()

    expect(second).not.toBe(first)
    expect(calls).toEqual(['run', 'run'])
    expect(built).toBe(1)
  })

  it('is refused when it names a lifetime other than singleton', async function () {
    class Audit implements MethodAspect {}
    class Service {
      run(): string {
        return 'ran'
      }
    }
    const di = new CaffeineIoC({ decorators: false })
    di.bind(Service, t => t.toSelf())
    di.aspect(Audit, s => s.toSelf().lifetime(Scopes.TRANSIENT).pointcuts($aop.forClass(Service, 'run')))

    await expect(di.compile()).rejects.toThrow(ErrInvalidAspect)
  })
})
