import { AsyncLocalStorage } from 'node:async_hooks'

import { describe, expect, it, vi } from 'vitest'

import type { Binding } from './binding.js'
import { CaffeineIoC } from './container.js'
import { ContextStorage, type ExecutionContext } from './context.js'
import { ErrInvalidContainerState, ErrNoContextStorage, ErrScopeNotRegistered } from './errors.js'
import type { Factory } from './factory.js'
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
})
