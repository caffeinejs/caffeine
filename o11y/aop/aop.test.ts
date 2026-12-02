import { runInNewContext } from 'node:vm'

import { createApplication, type Application } from '@caffeinejs/application'
import { CaffeineIoC } from '@caffeinejs/di'
import {
  context,
  diag,
  DiagLogLevel,
  ROOT_CONTEXT,
  SpanStatusCode,
  type ContextManager,
  type TracerProvider,
} from '@opentelemetry/api'
import { TracerProvider as SDKTracerProvider } from '@opentelemetry/sdk-trace'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { O11y } from '../o11y.js'
import { telemetryHarness, type TelemetryHarness } from '../otel.testkit.js'
import { Telemetry } from '../telemetry.js'
import { Traced } from './aop.js'

describe('@Traced', () => {
  let h: TelemetryHarness
  let app: Application

  async function boot<T>(cls: new () => T, provider: TracerProvider = h.tracerProvider): Promise<T> {
    const container = new CaffeineIoC()
    container.bind(cls, t => t.toSelf())
    app = createApplication({ container, logger: false }).install(
      O11y(o => {
        h.register(o.contextManager)
        o.tracerProvider(provider)
      }),
    )
    await app.bootstrap()
    return app.container.get(cls)
  }

  beforeEach(() => {
    h = telemetryHarness()
  })

  afterEach(async () => {
    await app?.close()
    await h.close()
  })

  it('names the span after the class and the method', async () => {
    class Orders {
      @Traced()
      place(): string {
        return 'placed'
      }
    }
    const orders = await boot(Orders)

    orders.place()

    expect((await h.spans(1))[0]?.name).toBe('Orders.place')
  })

  it('names the span as given', async () => {
    class Orders {
      @Traced('orders.place')
      place(): string {
        return 'placed'
      }
    }
    const orders = await boot(Orders)

    orders.place()

    expect((await h.spans(1))[0]?.name).toBe('orders.place')
  })

  it('ends the span when an async method settles, and resolves to its value', async () => {
    const started = Promise.withResolvers<void>()
    const held = Promise.withResolvers<void>()
    class Orders {
      @Traced()
      async place(): Promise<string> {
        started.resolve()
        await held.promise
        return 'done'
      }
    }
    const orders = await boot(Orders)

    const call = orders.place()
    await started.promise
    expect(h.ended.length).toBe(0)

    held.resolve()
    await expect(call).resolves.toBe('done')
    expect((await h.spans(1)).length).toBe(1)
  })

  it("returns a sync method's value with the span ended", async () => {
    class Orders {
      @Traced()
      place(): number {
        return 42
      }
    }
    const orders = await boot(Orders)

    expect(orders.place()).toBe(42)
    expect(h.ended.length).toBe(1)
  })

  it('records what the method throws and rethrows the same error', async () => {
    const err = new Error('out of stock')
    class Orders {
      @Traced()
      async place(): Promise<void> {
        throw err
      }
    }
    const orders = await boot(Orders)

    await expect(orders.place()).rejects.toBe(err)

    const [span] = await h.spans(1)
    expect(span?.status.code).toBe(SpanStatusCode.ERROR)
    expect(span?.events.map(event => event.name)).toEqual(['exception'])
  })

  it('rethrows a thrown value that cannot be printed as it is, and still ends the span', async () => {
    const thrown: unknown = Object.create(null)
    class Orders {
      @Traced()
      place(): void {
        throw thrown
      }

      @Traced()
      async ship(): Promise<void> {
        throw thrown
      }
    }
    const orders = await boot(Orders)

    let caught: unknown
    try {
      orders.place()
    } catch (err) {
      caught = err
    }
    await expect(orders.ship()).rejects.toBe(thrown)

    const spans = await h.spans(2)
    expect(caught).toBe(thrown)
    expect(spans.map(span => span.status.code)).toEqual([SpanStatusCode.ERROR, SpanStatusCode.ERROR])
  })

  it('is a child of the span active at the call', async () => {
    class Orders {
      @Traced()
      place(): string {
        return 'placed'
      }
    }
    const orders = await boot(Orders)

    const parent = app.container
      .get(Telemetry)
      .tracer('t')
      .startActiveSpan('parent', span => {
        orders.place()
        span.end()
        return span.spanContext()
      })

    const traced = (await h.spans(2)).find(span => span.name === 'Orders.place')
    expect(traced?.parentSpanContext?.spanId).toBe(parent.spanId)
    expect(traced?.spanContext().traceId).toBe(parent.traceId)
  })

  it('refuses a static or a private method when the class is defined', () => {
    const defineStatic = (): unknown =>
      class X {
        @Traced()
        static m(): void {
          return undefined
        }
      }
    const definePrivate = (): unknown =>
      class X {
        @Traced()
        #m(): void {
          return undefined
        }

        run(): void {
          this.#m()
        }
      }

    expect(defineStatic).toThrow(expect.objectContaining({ code: 'ERR_INVALID_DECORATOR' }))
    expect(defineStatic).toThrow(/^Cannot trace "m": @Traced is on a static method/)
    expect(definePrivate).toThrow(expect.objectContaining({ code: 'ERR_INVALID_DECORATOR' }))
    expect(definePrivate).toThrow(/^Cannot trace "#m": @Traced is on a private method/)
  })

  it('names every call of a method, not only the first', async () => {
    class Orders {
      @Traced()
      place(): string {
        return 'placed'
      }
    }
    const orders = await boot(Orders)

    orders.place()
    orders.place()

    expect((await h.spans(2)).map(span => span.name)).toEqual(['Orders.place', 'Orders.place'])
  })

  describe('when a span cannot be recorded', () => {
    let error: ReturnType<typeof vi.fn<(message: string, ...args: unknown[]) => void>>

    beforeEach(() => {
      error = vi.fn<(message: string, ...args: unknown[]) => void>()
      diag.setLogger({ error, warn: vi.fn(), info: vi.fn(), debug: vi.fn(), verbose: vi.fn() }, DiagLogLevel.ERROR)
    })

    afterEach(() => {
      diag.disable()
    })

    it('runs the method once, untraced, when the tracer cannot start a span', async () => {
      const broken: TracerProvider = {
        getTracer: () =>
          ({
            startSpan: () => {
              throw new Error('tracer down')
            },
          }) as never,
      }
      let calls = 0
      class Orders {
        @Traced()
        place(): string {
          calls++
          return 'placed'
        }
      }
      const orders = await boot(Orders, broken)

      expect(orders.place()).toBe('placed')
      expect(calls).toBe(1)
      expect(error.mock.calls[0]?.[0]).toBe('Cannot record @Traced telemetry on "start"')
    })

    it('returns a Promise subclass whose then throws, and ends its span', async () => {
      class Broken<T> extends Promise<T> {
        override then(): never {
          throw new Error('then down')
        }
      }
      const made = new Broken<string>(resolve => resolve('placed'))
      class Orders {
        @Traced()
        place(): Broken<string> {
          return made
        }
      }
      const orders = await boot(Orders)

      const result = orders.place()

      expect(result).toBe(made)
      expect(h.ended.length).toBe(1)
      expect(error.mock.calls[0]?.[0]).toBe('Cannot record @Traced telemetry on "then"')
    })
  })

  it('leaves an unannotated method of the same class untraced', async () => {
    class Orders {
      list(): string[] {
        return []
      }

      @Traced()
      place(): string {
        return 'placed'
      }
    }
    const orders = await boot(Orders)

    orders.list()
    orders.place()

    expect((await h.spans(1)).map(span => span.name)).toEqual(['Orders.place'])
  })

  describe('when the span processor throws', () => {
    // A processor that fails every span it is handed, as a broken exporter does.
    const throwingProvider = (): TracerProvider =>
      new SDKTracerProvider({
        spanProcessors: [
          {
            onStart: () => undefined,
            onEnd: () => {
              throw new Error('exporter down')
            },
            forceFlush: async () => undefined,
            shutdown: async () => undefined,
          },
        ],
      })

    beforeEach(() => {
      diag.setLogger(
        { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn(), verbose: vi.fn() },
        DiagLogLevel.ERROR,
      )
    })

    afterEach(() => {
      diag.disable()
    })

    // A caller that saw the telemetry failure would retry a write that already happened.
    it("keeps a sync method's value and runs it once", async () => {
      let calls = 0
      class Orders {
        @Traced()
        place(): string {
          calls++
          return 'placed'
        }
      }
      const orders = await boot(Orders, throwingProvider())

      expect(orders.place()).toBe('placed')
      expect(calls).toBe(1)
    })

    it("keeps an async method's value and runs it once", async () => {
      let calls = 0
      class Orders {
        @Traced()
        async place(): Promise<string> {
          calls++
          return 'placed'
        }
      }
      const orders = await boot(Orders, throwingProvider())

      await expect(orders.place()).resolves.toBe('placed')
      expect(calls).toBe(1)
    })

    it("rethrows the method's own error, not the processor's", async () => {
      const err = new Error('out of stock')
      class Orders {
        @Traced()
        place(): void {
          throw err
        }

        @Traced()
        async ship(): Promise<void> {
          throw err
        }
      }
      const orders = await boot(Orders, throwingProvider())

      let caught: unknown
      try {
        orders.place()
      } catch (thrown) {
        caught = thrown
      }

      expect(caught).toBe(err)
      await expect(orders.ship()).rejects.toBe(err)
    })
  })

  // A promise subclass carries methods of its own, such as a way to cancel: a new promise in its place would drop them.
  it('returns a Promise subclass as it is, and ends the span once it settles', async () => {
    class Cancellable<T> extends Promise<T> {
      readonly cancel = vi.fn()
    }
    let settle!: (value: string) => void
    const made = new Cancellable<string>(resolve => {
      settle = resolve
    })
    class Orders {
      @Traced()
      place(): Cancellable<string> {
        return made
      }
    }
    const orders = await boot(Orders)

    const result = orders.place()
    await new Promise(resolve => setImmediate(resolve))

    expect(result).toBe(made)
    expect(h.ended.length).toBe(0)
    settle('placed')
    expect(await result).toBe('placed')
    expect((await h.spans(1)).length).toBe(1)
  })

  // A promise made in another realm, such as a `node:vm` context, is a promise all the same.
  // A subclass may name itself, which changes what `Object.prototype.toString` reports for it.
  it('ends the span when a Promise subclass with a tag of its own settles', async () => {
    class Task<T> extends Promise<T> {
      override get [Symbol.toStringTag](): string {
        return 'Task'
      }
    }
    let settle!: (value: string) => void
    const made = new Task<string>(resolve => {
      settle = resolve
    })
    class Orders {
      @Traced()
      place(): Task<string> {
        return made
      }
    }
    const orders = await boot(Orders)

    const result = orders.place()
    await new Promise(resolve => setImmediate(resolve))

    expect(result).toBe(made)
    expect(h.ended.length).toBe(0)
    settle('placed')
    expect(await result).toBe('placed')
    expect((await h.spans(1)).length).toBe(1)
  })

  it('ends the span when a promise of another realm settles, and records its rejection', async () => {
    const box = runInNewContext(
      '(() => { let reject; const promise = new Promise((_, r) => { reject = r }); return { promise, reject } })()',
    ) as { promise: Promise<never>; reject: (err: unknown) => void }
    class Orders {
      @Traced()
      place(): Promise<never> {
        return box.promise
      }
    }
    const orders = await boot(Orders)
    const err = new Error('out of stock')

    const result = orders.place()
    await new Promise(resolve => setImmediate(resolve))
    expect(h.ended.length).toBe(0)

    box.reject(err)
    await expect(result).rejects.toBe(err)
    const [span] = await h.spans(1)
    expect(span?.status.code).toBe(SpanStatusCode.ERROR)
  })

  describe('beside a context manager that fails', () => {
    function failingManager(when: 'before' | 'after'): ContextManager {
      return {
        active: () => ROOT_CONTEXT,
        with: (_ctx, fn, thisArg, ...args) => {
          if (when === 'before') {
            throw new Error('context down')
          }
          fn.apply(thisArg, args)
          throw new Error('context down')
        },
        bind: (_ctx, target) => target,
        enable() {
          return this
        },
        disable() {
          return this
        },
      }
    }

    beforeEach(() => {
      diag.setLogger(
        { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn(), verbose: vi.fn() },
        DiagLogLevel.ERROR,
      )
    })

    // Before the application closes, which would run its own teardown through the failing manager.
    afterEach(() => {
      context.disable()
      diag.disable()
    })

    // Registered first, so the harness's own registration of the feature's manager is refused.
    it('runs the method once, untraced, when the manager fails before calling it', async () => {
      context.setGlobalContextManager(failingManager('before'))
      let calls = 0
      class Orders {
        @Traced()
        place(): string {
          calls++
          return 'placed'
        }
      }
      const orders = await boot(Orders)

      expect(orders.place()).toBe('placed')
      expect(calls).toBe(1)
    })

    it("keeps the method's value when the manager fails after calling it", async () => {
      context.setGlobalContextManager(failingManager('after'))
      let calls = 0
      class Orders {
        @Traced()
        place(): string {
          calls++
          return 'placed'
        }
      }
      const orders = await boot(Orders)

      expect(orders.place()).toBe('placed')
      expect(calls).toBe(1)
    })
  })

  // Subscribing to a lazy thenable, such as a query builder, would run work the caller has not asked for yet.
  it('never subscribes to a thenable that is not a Promise, and ends the span when the call returns', async () => {
    const lazy = { then: vi.fn() }
    class Orders {
      @Traced()
      query(): typeof lazy {
        return lazy
      }
    }
    const orders = await boot(Orders)

    const result = orders.query()

    expect(result).toBe(lazy)
    expect(lazy.then).toHaveBeenCalledTimes(0)
    expect(h.ended.length).toBe(1)
  })

  // Only a promise's own internal slot makes it one: a tag says nothing.
  it('returns a thenable tagged as a Promise untouched, and never calls its then', async () => {
    const lazy = { then: vi.fn(), [Symbol.toStringTag]: 'Promise' }
    class Orders {
      @Traced()
      query(): typeof lazy {
        return lazy
      }
    }
    const orders = await boot(Orders)

    const result = orders.query()

    expect(result).toBe(lazy)
    expect(lazy.then).toHaveBeenCalledTimes(0)
    expect(h.ended.length).toBe(1)
  })

  it('returns an object whose Symbol.toStringTag getter throws, unchanged', async () => {
    const made = {
      get [Symbol.toStringTag](): string {
        throw new Error('tag read')
      },
    }
    class Orders {
      @Traced()
      place(): typeof made {
        return made
      }
    }
    const orders = await boot(Orders)

    const result = orders.place()

    expect(result).toBe(made)
    expect(h.ended.length).toBe(1)
  })

  // A promise's own `then` is the application's: observing it reads none of the promise's own properties.
  it('returns a promise whose own then getter throws, and ends its span', async () => {
    const made = Object.defineProperty(Promise.resolve(42), 'then', {
      get(): never {
        throw new Error('then down')
      },
    })
    class Orders {
      @Traced()
      place(): Promise<number> {
        return made
      }
    }
    const orders = await boot(Orders)

    const result = orders.place()

    expect(await Promise.prototype.then.call(result, (value: unknown) => value)).toBe(42)
    expect((await h.spans(1)).length).toBe(1)
  })

  // Chaining reads `constructor` to pick the species: when that throws, the promise reaches the caller as it is.
  it('returns a promise whose constructor getter throws as it is, and ends its span', async () => {
    const made = Object.defineProperty(Promise.resolve(42), 'constructor', {
      get(): never {
        throw new Error('constructor down')
      },
    })
    class Orders {
      @Traced()
      place(): Promise<number> {
        return made
      }
    }
    const orders = await boot(Orders)

    const result = orders.place()

    expect(result).toBe(made)
    expect(h.ended.length).toBe(1)
  })

  // Weaving the service resolves the aspect, and with it `Telemetry`: the async factory waits for both.
  it('bootstraps an async factory, bound before O11y, that injects a traced service', async () => {
    class Orders {
      @Traced()
      place(): string {
        return 'placed'
      }
    }
    class Warmup {
      constructor(readonly placed: string) {}
    }
    const container = new CaffeineIoC()
    container.bind(Warmup, t => t.toAsyncFactory(async (orders: Orders) => new Warmup(orders.place()), [Orders]))
    container.bind(Orders, t => t.toSelf())
    app = createApplication({ container, logger: false }).install(
      O11y(o => {
        h.register(o.contextManager)
        o.tracerProvider(h.tracerProvider)
      }),
    )

    await app.bootstrap()

    expect(app.container.get(Warmup).placed).toBe('placed')
    expect((await h.spans(1))[0]?.name).toBe('Orders.place')
  })
})
