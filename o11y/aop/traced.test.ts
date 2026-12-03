import { runInNewContext } from 'node:vm'

import { createApplication, type Application } from '@caffeinejs/application'
import { CaffeineIoC } from '@caffeinejs/di'
import {
  context,
  createContextKey,
  diag,
  DiagLogLevel,
  ROOT_CONTEXT,
  SpanKind,
  SpanStatusCode,
  trace,
  type Context,
  type ContextManager,
  type SpanOptions,
  type Tracer,
  type TracerProvider,
} from '@opentelemetry/api'
import { SamplingDecision, TracerProvider as SDKTracerProvider, type ReadableSpan } from '@opentelemetry/sdk-trace'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { O11y } from '../o11y.js'
import { telemetryHarness, type TelemetryHarness } from '../otel.testkit.js'
import { Telemetry } from '../telemetry.js'
import { Traced } from './traced.js'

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

  // The scope the server spans are recorded under, so a backend groups the two together.
  it("records under the package's own instrumentation scope", async () => {
    class Orders {
      @Traced()
      place(): string {
        return 'placed'
      }
    }
    const orders = await boot(Orders)

    orders.place()

    expect((await h.spans(1))[0]?.instrumentationScope.name).toBe('@caffeinejs/o11y')
  })

  it('names the span as given', async () => {
    class Orders {
      @Traced({ name: 'orders.place' })
      place(): string {
        return 'placed'
      }
    }
    const orders = await boot(Orders)

    orders.place()

    expect((await h.spans(1))[0]?.name).toBe('orders.place')
  })

  it('gives the span the kind set, and INTERNAL without one', async () => {
    class Orders {
      @Traced({ kind: SpanKind.CLIENT })
      place(): string {
        return 'placed'
      }

      @Traced()
      ship(): string {
        return 'shipped'
      }
    }
    const orders = await boot(Orders)

    orders.place()
    orders.ship()

    expect((await h.spans(2)).map(span => span.kind)).toEqual([SpanKind.CLIENT, SpanKind.INTERNAL])
  })

  it('adds fixed attributes, and those computed from the arguments', async () => {
    class Orders {
      @Traced({ attributes: { 'shop.order.channel': 'web' } })
      place(): string {
        return 'placed'
      }

      @Traced({ attributes: id => ({ 'shop.order.id': id }) })
      ship(id: string): string {
        return id
      }
    }
    const orders = await boot(Orders)

    orders.place()
    orders.ship('o-1')

    expect((await h.spans(2)).map(span => span.attributes)).toEqual([
      { 'shop.order.channel': 'web', 'code.function.name': 'Orders.place' },
      { 'shop.order.id': 'o-1', 'code.function.name': 'Orders.ship' },
    ])
  })

  // A sampler decides on the attributes the span starts with: computed after the method, they would hold 2.
  it('computes attributes before the method runs, and gives them to the sampler', async () => {
    const sampled: unknown[] = []
    const ended: ReadableSpan[] = []
    const provider = new SDKTracerProvider({
      sampler: {
        shouldSample: (_context, _traceId, _spanName, _spanKind, attributes) => {
          sampled.push({ ...attributes })
          return { decision: SamplingDecision.RECORD_AND_SAMPLED }
        },
        toString: () => 'KeepingSampler',
      },
      spanProcessors: [
        {
          onStart: () => undefined,
          onEnd: span => {
            ended.push(span)
          },
          forceFlush: async () => undefined,
          shutdown: async () => undefined,
        },
      ],
    })
    class Orders {
      @Traced({ attributes: items => ({ 'shop.items': items.length }) })
      place(items: string[]): void {
        items.push('b')
      }
    }
    const orders = await boot(Orders, provider)

    orders.place(['a'])

    expect(sampled).toEqual([{ 'shop.items': 1, 'code.function.name': 'Orders.place' }])
    expect(ended.map(span => span.attributes)).toEqual([{ 'shop.items': 1, 'code.function.name': 'Orders.place' }])
  })

  it('keeps its own attributes over those of the options', async () => {
    class Orders {
      @Traced({ attributes: { 'code.function.name': 'x', 'error.type': 'x' } })
      place(): string {
        return 'placed'
      }

      @Traced({ attributes: { 'code.function.name': 'x', 'error.type': 'x' } })
      ship(): string {
        throw new TypeError('out of stock')
      }
    }
    const orders = await boot(Orders)

    orders.place()
    expect(() => orders.ship()).toThrow(TypeError)

    expect((await h.spans(2)).map(span => span.attributes)).toEqual([
      { 'code.function.name': 'Orders.place' },
      { 'code.function.name': 'Orders.ship', 'error.type': 'TypeError' },
    ])
  })

  // The SDK drops the attributes over its limit, the last ones first.
  it('keeps code.function.name when the options fill the attribute limit of the span', async () => {
    const ended: ReadableSpan[] = []
    const provider = new SDKTracerProvider({
      spanLimits: { attributeCountLimit: 1 },
      spanProcessors: [
        {
          onStart: () => undefined,
          onEnd: span => {
            ended.push(span)
          },
          forceFlush: async () => undefined,
          shutdown: async () => undefined,
        },
      ],
    })
    class Orders {
      @Traced({ attributes: { 'shop.order.channel': 'web' } })
      place(): string {
        return 'placed'
      }
    }
    const orders = await boot(Orders, provider)

    orders.place()

    expect(ended.map(span => span.attributes)).toEqual([{ 'code.function.name': 'Orders.place' }])
  })

  it('marks a failed span with the error type', async () => {
    class Orders {
      @Traced()
      place(): string {
        throw new TypeError('out of stock')
      }

      @Traced()
      async ship(): Promise<string> {
        throw new RangeError('too far')
      }
    }
    const orders = await boot(Orders)

    expect(() => orders.place()).toThrow(TypeError)
    await expect(orders.ship()).rejects.toBeInstanceOf(RangeError)

    expect((await h.spans(2)).map(span => span.attributes['error.type'])).toEqual(['TypeError', 'RangeError'])
  })

  it('traces each method one decorator is reused on under its own method name', async () => {
    const traced = Traced({ name: 'shop.call' })
    class Orders {
      @traced
      place(): string {
        return 'placed'
      }

      @traced
      ship(): string {
        return 'shipped'
      }
    }
    const orders = await boot(Orders)

    orders.place()
    orders.ship()

    expect((await h.spans(2)).map(span => [span.name, span.attributes['code.function.name']])).toEqual([
      ['shop.call', 'Orders.place'],
      ['shop.call', 'Orders.ship'],
    ])
  })

  it('uses the @Traced of a subclass that overrides a traced method', async () => {
    class Orders {
      @Traced({ name: 'orders.place' })
      place(): string {
        return 'placed'
      }
    }
    class ExpressOrders extends Orders {
      @Traced({ name: 'express.place' })
      override place(): string {
        return 'placed fast'
      }
    }
    const orders = await boot(ExpressOrders)

    orders.place()

    expect((await h.spans(1)).map(span => span.name)).toEqual(['express.place'])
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

  // A tracer may honor only the context it is handed: without it, the span would start a trace of its own.
  it('gives the tracer the active context, so one that reads only what it is given still parents the span', async () => {
    const given: TracerProvider = {
      getTracer: name =>
        ({
          startSpan: (span: string, options?: SpanOptions, ctx?: Context) =>
            h.tracerProvider.getTracer(name).startSpan(span, options, ctx ?? ROOT_CONTEXT),
        }) as never,
    }
    class Orders {
      @Traced()
      place(): string {
        return 'placed'
      }
    }
    const orders = await boot(Orders, given)

    const parent = h.tracerProvider.getTracer('t').startActiveSpan('parent', span => {
      orders.place()
      span.end()
      return span.spanContext()
    })

    const traced = (await h.spans(2)).find(span => span.name === 'Orders.place')
    expect(traced?.parentSpanContext?.spanId).toBe(parent.spanId)
  })

  // Baggage travels this way: the span is added to the caller's context, which keeps everything else it holds.
  it("runs the method in the caller's context, with the span active", async () => {
    const kTenant = createContextKey('tenant')
    class Orders {
      @Traced()
      place(): unknown[] {
        return [context.active().getValue(kTenant), trace.getActiveSpan()?.spanContext().spanId]
      }
    }
    const orders = await boot(Orders)

    const [tenant, active] = context.with(ROOT_CONTEXT.setValue(kTenant, 'acme'), () => orders.place())

    expect(tenant).toBe('acme')
    expect(active).toBe((await h.spans(1))[0]?.spanContext().spanId)
  })

  // The span's parent and the context the method runs in are one: what the span is a child of is what the method sees.
  it('runs the method in the context the tracer was given, though the active one changes as the span starts', async () => {
    const kTenant = createContextKey('tenant')
    let active = ROOT_CONTEXT.setValue(kTenant, 'acme')
    context.setGlobalContextManager({
      active: () => active,
      with: (ctx, fn, thisArg, ...args) => {
        const outer = active
        active = ctx
        try {
          return fn.apply(thisArg, args)
        } finally {
          active = outer
        }
      },
      bind: (_ctx, target) => target,
      enable() {
        return this
      },
      disable() {
        return this
      },
    })
    let given: unknown
    const changing: TracerProvider = {
      getTracer: name =>
        ({
          startSpan: (span: string, options?: SpanOptions, ctx?: Context) => {
            given = ctx?.getValue(kTenant)
            active = ROOT_CONTEXT.setValue(kTenant, 'other')
            return h.tracerProvider.getTracer(name).startSpan(span, options, ctx)
          },
        }) as never,
    }
    class Orders {
      @Traced()
      place(): unknown {
        return context.active().getValue(kTenant)
      }
    }
    const orders = await boot(Orders, changing)

    expect(orders.place()).toBe('acme')
    expect(given).toBe('acme')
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

  it('refuses a second @Traced on one method', () => {
    const defineTwice = (): unknown =>
      class X {
        @Traced()
        @Traced({ name: 'orders.place' })
        m(): void {
          return undefined
        }
      }

    expect(defineTwice).toThrow(expect.objectContaining({ code: 'ERR_INVALID_DECORATOR' }))
    expect(defineTwice).toThrow(/^Cannot trace "m": it already carries @Traced/)
  })

  it('refuses an empty span name', () => {
    const defineEmpty = (): unknown =>
      class X {
        @Traced({ name: '' })
        m(): void {
          return undefined
        }
      }

    expect(defineEmpty).toThrow(expect.objectContaining({ code: 'ERR_INVALID_DECORATOR' }))
    expect(defineEmpty).toThrow(/^Cannot trace "m": its span name is empty/)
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

  it.each([
    ['is anonymous', ''],
    ['has a static name that is not text', Symbol('orders')],
  ])('names the span after the method alone when the class %s', async (_case, name) => {
    class Orders {
      @Traced()
      place(): string {
        return 'placed'
      }
    }
    Object.defineProperty(Orders, 'name', { value: name })
    const orders = await boot(Orders)

    expect(orders.place()).toBe('placed')
    expect(h.ended.map(span => span.name)).toEqual(['place'])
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

    it('runs the method in its span when attributes throws, and reports it', async () => {
      class Orders {
        @Traced({
          attributes: () => {
            throw new Error('attributes down')
          },
        })
        place(): string | undefined {
          return trace.getActiveSpan()?.spanContext().spanId
        }
      }
      const orders = await boot(Orders)

      const active = orders.place()

      const [span] = await h.spans(1)
      expect(active).toBe(span?.spanContext().spanId)
      expect(span?.attributes).toEqual({ 'code.function.name': 'Orders.place' })
      expect(error.mock.calls[0]?.[0]).toBe('Cannot record @Traced telemetry on "attributes" of "Orders.place"')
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
      expect(error.mock.calls[0]?.[0]).toBe('Cannot record @Traced telemetry on "start" of "Orders.place"')
    })

    it('runs the method once when the tracer cannot start a span and the diagnostics logger throws', async () => {
      error.mockImplementation(() => {
        throw new Error('sink down')
      })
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
      expect(error).toHaveBeenCalledTimes(1)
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
      expect(error.mock.calls[0]?.[0]).toBe('Cannot record @Traced telemetry on "then" of "Orders.place"')
    })

    it('ends the span once when a Promise subclass subscribes and then throws', async () => {
      let ends = 0
      const counting: TracerProvider = {
        getTracer: scope =>
          ({
            startSpan: (...args: Parameters<Tracer['startSpan']>) => {
              const span = h.tracerProvider.getTracer(scope).startSpan(...args)
              const end = span.end.bind(span)
              span.end = time => {
                ends++
                end(time)
              }
              return span
            },
          }) as never,
      }
      class Broken<T> extends Promise<T> {
        override then<A = T, B = never>(
          onFulfilled?: ((value: T) => A | PromiseLike<A>) | null,
          onRejected?: ((reason: unknown) => B | PromiseLike<B>) | null,
        ): Promise<A | B> {
          void super.then(onFulfilled, onRejected)
          throw new Error('then down')
        }
      }
      let settle!: (value: string) => void
      const made = new Broken<string>(resolve => {
        settle = resolve
      })
      class Orders {
        @Traced()
        place(): Broken<string> {
          return made
        }
      }
      const orders = await boot(Orders, counting)

      expect(orders.place()).toBe(made)
      expect(ends).toBe(1)

      settle('placed')
      await new Promise(resolve => setImmediate(resolve))
      expect(ends).toBe(1)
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

    it('reports the span it cannot end, naming the class and the method', async () => {
      const error = vi.fn<(message: string, ...args: unknown[]) => void>()
      diag.setLogger({ error, warn: vi.fn(), info: vi.fn(), debug: vi.fn(), verbose: vi.fn() }, DiagLogLevel.ERROR)
      try {
        class Orders {
          @Traced()
          place(): string {
            return 'placed'
          }
        }
        const orders = await boot(Orders, throwingProvider())

        orders.place()

        expect(error.mock.calls.map(([message]) => message)).toContain(
          'Cannot record @Traced telemetry on "end" of "Orders.place"',
        )
      } finally {
        diag.disable()
      }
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

  // A subclass may start its work when it is first subscribed to, and the caller may never await it.
  it('starts a lazy Promise subclass, and ends the span once it settles', async () => {
    let started = 0
    class Lazy<T> extends Promise<T> {
      override then<A = T, B = never>(
        onFulfilled?: ((value: T) => A | PromiseLike<A>) | null,
        onRejected?: ((reason: unknown) => B | PromiseLike<B>) | null,
      ): Promise<A | B> {
        started++
        return super.then(onFulfilled, onRejected)
      }
    }
    const made = new Lazy<string>(resolve => resolve('placed'))
    class Orders {
      @Traced()
      place(): Lazy<string> {
        return made
      }
    }
    const orders = await boot(Orders)

    expect(orders.place()).toBe(made)
    expect(started).toBe(1)
    expect(h.ended.length).toBe(0)
    expect((await h.spans(1)).map(span => span.name)).toEqual(['Orders.place'])
  })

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

  // A promise made in another realm, such as a `node:vm` context, is a promise all the same.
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
    function failingManager(when: 'active' | 'before' | 'after'): ContextManager {
      return {
        active: () => {
          if (when === 'active') {
            throw new Error('context down')
          }
          return ROOT_CONTEXT
        },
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

    let error: ReturnType<typeof vi.fn<(message: string, ...args: unknown[]) => void>>

    // What the diagnostics logger was told: the API reports the harness's refused registration there too.
    const reported = (): unknown[] => error.mock.calls.map(([message]) => message)

    beforeEach(() => {
      error = vi.fn<(message: string, ...args: unknown[]) => void>()
      diag.setLogger({ error, warn: vi.fn(), info: vi.fn(), debug: vi.fn(), verbose: vi.fn() }, DiagLogLevel.ERROR)
    })

    // Before the application closes, which would run its own teardown through the failing manager.
    afterEach(() => {
      context.disable()
      diag.disable()
    })

    // Registered first, so the harness's own registration of the feature's manager is refused.
    it('runs the method once, in its span, when the manager fails before calling it', async () => {
      context.setGlobalContextManager(failingManager('before'))
      let calls = 0
      let endedBefore: number | undefined
      class Orders {
        @Traced()
        place(): string {
          calls++
          endedBefore = h.ended.length
          return 'placed'
        }
      }
      const orders = await boot(Orders)

      expect(orders.place()).toBe('placed')
      expect(calls).toBe(1)
      expect(endedBefore).toBe(0)
      expect(h.ended.map(span => span.name)).toEqual(['Orders.place'])
      expect(reported()).toContain('Cannot record @Traced telemetry on "with" of "Orders.place"')
    })

    it('records what the method throws when the manager fails before calling it', async () => {
      context.setGlobalContextManager(failingManager('before'))
      const err = new Error('out of stock')
      let calls = 0
      class Orders {
        @Traced()
        place(): string {
          calls++
          throw err
        }
      }
      const orders = await boot(Orders)

      let thrown: unknown
      try {
        orders.place()
      } catch (caught) {
        thrown = caught
      }

      expect(thrown).toBe(err)
      expect(calls).toBe(1)
      expect(h.ended.length).toBe(1)
      expect(h.ended[0]?.status.code).toBe(SpanStatusCode.ERROR)
      // The method's error, not the manager's.
      expect(h.ended[0]?.events.map(event => event.attributes?.['exception.message'])).toEqual(['out of stock'])
    })

    it("ends the span when the method's promise settles, when the manager fails before calling it", async () => {
      context.setGlobalContextManager(failingManager('before'))
      const { promise, reject } = Promise.withResolvers<never>()
      const err = new Error('out of stock')
      class Orders {
        @Traced()
        place(): Promise<never> {
          return promise
        }
      }
      const orders = await boot(Orders)

      const result = orders.place()
      const endedBefore = h.ended.length
      reject(err)

      await expect(result).rejects.toBe(err)
      expect(endedBefore).toBe(0)
      expect(h.ended.length).toBe(1)
      expect(h.ended[0]?.status.code).toBe(SpanStatusCode.ERROR)
    })

    it('runs the method once, untraced, when the manager cannot give the active context', async () => {
      context.setGlobalContextManager(failingManager('active'))
      // A tracer that never reads the active context itself.
      const rooted: TracerProvider = {
        getTracer: name =>
          ({
            startSpan: (span: string) => h.tracerProvider.getTracer(name).startSpan(span, {}, ROOT_CONTEXT),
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
      const orders = await boot(Orders, rooted)

      expect(orders.place()).toBe('placed')
      expect(calls).toBe(1)
      expect(h.ended.length).toBe(0)
      expect(reported()).toContain('Cannot record @Traced telemetry on "start" of "Orders.place"')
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
      expect(h.ended.map(span => span.name)).toEqual(['Orders.place'])
      expect(reported()).toContain('Cannot record @Traced telemetry on "with" of "Orders.place"')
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

  // A promise may carry a `then` of its own, which may start work or never settle.
  it('observes a promise without calling a then it carries itself', async () => {
    const then = vi.fn()
    const made = Object.defineProperty(Promise.resolve('placed'), 'then', { value: then })
    class Orders {
      @Traced()
      place(): Promise<string> {
        return made
      }
    }
    const orders = await boot(Orders)

    expect(await orders.place()).toBe('placed')
    expect(then).toHaveBeenCalledTimes(0)
    expect((await h.spans(1)).length).toBe(1)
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
