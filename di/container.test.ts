import { AsyncLocalStorage } from 'node:async_hooks'

import { describe, expect, it, vi } from 'vitest'

import { $aop, type JoinPoint, type MethodAspect } from './aop.js'
import type { Binding } from './binding.js'
import { CaffeineIoC } from './container.js'
import { ContextStorage, type ExecutionContext } from './context.js'
import { ErrInvalidContainerState, ErrNoContextStorage, ErrScopeNotRegistered } from './errors.js'
import type { Factory } from './factory.js'
import { $i } from './injection.js'
import { token } from './key.js'
import type { ResolutionContext } from './resolution_context.js'
import { bindScope, Scopes, unbindScope, type Scope } from './scope.js'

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
