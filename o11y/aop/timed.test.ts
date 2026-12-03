import { createApplication, type Application } from '@caffeinejs/application'
import { CaffeineIoC } from '@caffeinejs/di'
import { Millisecond, Second, type Duration } from '@caffeinejs/std/duration'
import { diag, DiagLogLevel, metrics, trace, type Attributes, type MeterProvider } from '@opentelemetry/api'
import type { Histogram } from '@opentelemetry/sdk-metrics'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { O11y, type O11yBuilder } from '../o11y.js'
import { telemetryHarness, type TelemetryHarness } from '../otel.testkit.js'
import { Counted } from './counted.js'
import { Timed } from './timed.js'
import { Traced } from './traced.js'

// Keeps the thread busy, so the clock the aspect reads moves. No timer, so nothing fires late.
function spin(span: Duration): void {
  const start = performance.now()
  while (performance.now() - start < span) {
    // Busy on purpose.
  }
}

describe('@Timed', () => {
  let h: TelemetryHarness
  let app: Application | undefined
  let error: ReturnType<typeof vi.fn<(message: string, ...args: unknown[]) => void>>

  async function boot<T>(
    cls: new () => T,
    configure: (o: O11yBuilder) => void = o => {
      o.tracerProvider(h.tracerProvider).meterProvider(h.meterProvider)
    },
  ): Promise<T> {
    const container = new CaffeineIoC()
    container.bind(cls, t => t.toSelf())
    app = createApplication({ container, logger: false }).install(
      O11y(o => {
        h.register(o.contextManager)
        configure(o)
      }),
    )
    await app.bootstrap()
    return app.container.get(cls)
  }

  // What the diagnostics logger was told.
  const reported = (): unknown[] => error.mock.calls.map(([message]) => message)

  const measured = async (name: string): Promise<Array<Histogram & { attributes: Attributes }>> =>
    (await h.points(name)).map(point => ({ ...(point.value as Histogram), attributes: point.attributes }))

  beforeEach(() => {
    h = telemetryHarness()
    error = vi.fn<(message: string, ...args: unknown[]) => void>()
    diag.setLogger({ error, warn: vi.fn(), info: vi.fn(), debug: vi.fn(), verbose: vi.fn() }, DiagLogLevel.ERROR)
  })

  afterEach(async () => {
    await app?.close()
    app = undefined
    await h.close()
    diag.disable()
  })

  it('records one measurement in seconds for each completed call, under the class and the method', async () => {
    let from = 0
    let to = 0
    class Orders {
      @Timed({ name: 'shop.order.duration' })
      place(): string {
        from = performance.now()
        spin(20 * Millisecond)
        to = performance.now()
        return 'placed'
      }
    }
    const orders = await boot(Orders)

    const before = performance.now()
    expect(orders.place()).toBe('placed')
    const after = performance.now()

    const points = await measured('shop.order.duration')
    expect(points.map(point => [point.count, point.attributes])).toEqual([
      [1, { 'code.function.name': 'Orders.place' }],
    ])
    expect(points[0]!.sum).toBeGreaterThanOrEqual((to - from) / Second)
    expect(points[0]!.sum).toBeLessThanOrEqual((after - before) / Second)

    orders.place()

    expect((await measured('shop.order.duration')).map(point => point.count)).toEqual([2])
  })

  it('measures an async call until it settles, not until it returns', async () => {
    const started = Promise.withResolvers<void>()
    const held = Promise.withResolvers<void>()
    class Orders {
      @Timed({ name: 'shop.order.duration' })
      async place(): Promise<string> {
        started.resolve()
        await held.promise
        return 'placed'
      }
    }
    const orders = await boot(Orders)

    const before = performance.now()
    const call = orders.place()
    await started.promise
    expect(await measured('shop.order.duration')).toEqual([])

    const from = performance.now()
    spin(20 * Millisecond)
    const to = performance.now()
    held.resolve()
    await expect(call).resolves.toBe('placed')
    const after = performance.now()

    const points = await measured('shop.order.duration')
    expect(points.map(point => point.count)).toEqual([1])
    expect(points[0]!.sum).toBeGreaterThanOrEqual((to - from) / Second)
    expect(points[0]!.sum).toBeLessThanOrEqual((after - before) / Second)
  })

  it('measures a failed call by its error type, and the caller gets the same error', async () => {
    const thrown = new TypeError('out of stock')
    const rejected = new RangeError('too many')
    class Orders {
      @Timed({ name: 'shop.order.duration' })
      place(): void {
        throw thrown
      }

      @Timed({ name: 'shop.shipment.duration' })
      async ship(): Promise<void> {
        throw rejected
      }

      @Timed({ name: 'shop.refund.duration' })
      refund(): void {
        throw 'no name'
      }
    }
    const orders = await boot(Orders)

    expect(catching(() => orders.place())).toBe(thrown)
    await expect(orders.ship()).rejects.toBe(rejected)
    expect(catching(() => orders.refund())).toBe('no name')

    const types = async (name: string): Promise<unknown[]> =>
      (await measured(name)).map(point => [point.count, point.attributes['error.type']])
    expect(await types('shop.order.duration')).toEqual([[1, 'TypeError']])
    expect(await types('shop.shipment.duration')).toEqual([[1, 'RangeError']])
    expect(await types('shop.refund.duration')).toEqual([[1, '_OTHER']])
  })

  it('adds fixed attributes, and those computed from the arguments', async () => {
    class Orders {
      @Timed({ name: 'shop.order.duration', attributes: { 'shop.order.channel': 'web' } })
      place(): void {}

      @Timed({ name: 'shop.shipment.duration', attributes: (carrier, express) => ({ carrier, express }) })
      ship(carrier: string, express: boolean): void {
        void [carrier, express]
      }
    }
    const orders = await boot(Orders)

    orders.place()
    orders.ship('acme', true)

    const placed = await measured('shop.order.duration')
    expect(placed.map(point => point.count)).toEqual([1])
    expect(placed[0]?.attributes).toEqual({
      'shop.order.channel': 'web',
      'code.function.name': 'Orders.place',
    })
    const shipped = await measured('shop.shipment.duration')
    expect(shipped.map(point => point.count)).toEqual([1])
    expect(shipped[0]?.attributes).toEqual({
      carrier: 'acme',
      express: true,
      'code.function.name': 'Orders.ship',
    })
  })

  it('keeps its own attributes over those of the options', async () => {
    class Orders {
      @Timed({ name: 'shop.order.duration', attributes: { 'code.function.name': 'mine', 'error.type': 'mine' } })
      place(): void {
        throw new TypeError('out of stock')
      }
    }
    const orders = await boot(Orders)

    catching(() => orders.place())

    const points = await measured('shop.order.duration')
    expect(points.map(point => point.count)).toEqual([1])
    expect(points[0]?.attributes).toEqual({
      'code.function.name': 'Orders.place',
      'error.type': 'TypeError',
    })
  })

  // A query tells a failure from a success by whether the point has an error type.
  it('leaves error.type out of a success, whatever the options say', async () => {
    class Orders {
      @Timed({ name: 'shop.order.duration', attributes: { 'error.type': 'mine' } })
      place(): void {}

      @Timed({ name: 'shop.shipment.duration', attributes: () => ({ 'error.type': 'mine' }) })
      ship(): void {}
    }
    const orders = await boot(Orders)

    orders.place()
    orders.ship()

    const placed = await measured('shop.order.duration')
    expect(placed.map(point => point.count)).toEqual([1])
    expect(placed[0]?.attributes).toEqual({ 'code.function.name': 'Orders.place' })
    const shipped = await measured('shop.shipment.duration')
    expect(shipped.map(point => point.count)).toEqual([1])
    expect(shipped[0]?.attributes).toEqual({ 'code.function.name': 'Orders.ship' })
  })

  it('computes attributes from the arguments as the method left them, outside the measured time', async () => {
    let entered = 0
    class Orders {
      @Timed({
        name: 'shop.order.duration',
        attributes: items => {
          entered = performance.now()
          spin(50 * Millisecond)
          return { 'shop.order.items': items.length }
        },
      })
      place(items: string[]): void {
        items.push('gift')
      }
    }
    const orders = await boot(Orders)

    const before = performance.now()
    orders.place(['a'])

    const points = await measured('shop.order.duration')
    expect(points.map(point => [point.count, point.attributes['shop.order.items']])).toEqual([[1, 2]])
    expect(points[0]!.sum).toBeLessThanOrEqual((entered - before) / Second)
  })

  it('still measures the call when attributes throws, and reports it', async () => {
    class Orders {
      @Timed({
        name: 'shop.order.duration',
        attributes: () => {
          throw new Error('attributes down')
        },
      })
      place(): string {
        return 'placed'
      }
    }
    const orders = await boot(Orders)

    expect(orders.place()).toBe('placed')
    expect((await measured('shop.order.duration')).map(point => [point.count, point.attributes])).toEqual([
      [1, { 'code.function.name': 'Orders.place' }],
    ])
    expect(reported()).toContain('Cannot record @Timed telemetry on "attributes" of "Orders.place"')
  })

  it('creates a histogram in seconds with the description given', async () => {
    class Orders {
      @Timed({ name: 'shop.order.duration', description: 'Time to place an order' })
      place(): void {}

      @Timed({ name: 'shop.shipment.duration' })
      ship(): void {}
    }
    const orders = await boot(Orders)

    orders.place()
    orders.ship()

    expect(await h.descriptors('shop.order.duration')).toMatchObject([
      { description: 'Time to place an order', unit: 's' },
    ])
    expect(await h.descriptors('shop.shipment.duration')).toMatchObject([{ description: '', unit: 's' }])
  })

  it('uses the semantic-convention boundaries, in seconds, by default', async () => {
    class Orders {
      @Timed({ name: 'shop.order.duration' })
      place(): void {}
    }
    const orders = await boot(Orders)

    orders.place()

    expect((await measured('shop.order.duration')).map(point => point.buckets.boundaries)).toEqual([
      [0.005, 0.01, 0.025, 0.05, 0.075, 0.1, 0.25, 0.5, 0.75, 1, 2.5, 5, 7.5, 10],
    ])
  })

  it('takes boundaries as durations and records them in seconds', async () => {
    class Orders {
      @Timed({ name: 'shop.order.duration', durationBuckets: [10 * Millisecond, 1 * Second, 30 * Second] })
      place(): void {}
    }
    const orders = await boot(Orders)

    orders.place()

    expect((await measured('shop.order.duration')).map(point => point.buckets.boundaries)).toEqual([[0.01, 1, 30]])
  })

  it('takes no boundaries', async () => {
    class Orders {
      @Timed({ name: 'shop.order.duration', durationBuckets: [] })
      place(): void {}
    }
    const orders = await boot(Orders)

    orders.place()

    expect((await measured('shop.order.duration')).map(point => point.buckets.boundaries)).toEqual([[]])
  })

  // Checked when the class is defined: a later change would reach the SDK unchecked.
  it('keeps the boundaries it checked when the array given changes before the first call', async () => {
    const durationBuckets = [10 * Millisecond, 100 * Millisecond]
    class Orders {
      @Timed({ name: 'shop.order.duration', durationBuckets })
      place(): void {}
    }
    durationBuckets[0] = -50 * Millisecond
    const orders = await boot(Orders)

    orders.place()

    expect((await measured('shop.order.duration')).map(point => point.buckets.boundaries)).toEqual([[0.01, 0.1]])
  })

  it('keeps the default boundaries when the options gain unchecked ones before the first call', async () => {
    const options: { name: string; durationBuckets?: Duration[] } = { name: 'shop.order.duration' }
    class Orders {
      @Timed(options)
      place(): void {}
    }
    options.durationBuckets = [-50 * Millisecond, 100 * Millisecond]
    const orders = await boot(Orders)

    orders.place()

    expect((await measured('shop.order.duration')).map(point => point.buckets.boundaries)).toEqual([
      [0.005, 0.01, 0.025, 0.05, 0.075, 0.1, 0.25, 0.5, 0.75, 1, 2.5, 5, 7.5, 10],
    ])
  })

  it('calls an attributes method of a class instance on that instance', async () => {
    class Options {
      readonly name = 'shop.order.duration'
      readonly durationBuckets = [10 * Millisecond, 100 * Millisecond]
      readonly #channel = 'web'

      attributes(): Attributes {
        return { 'shop.order.channel': this.#channel }
      }
    }
    class Orders {
      @Timed(new Options())
      place(): void {}
    }
    const orders = await boot(Orders)

    orders.place()

    expect((await measured('shop.order.duration')).map(point => point.attributes)).toEqual([
      { 'shop.order.channel': 'web', 'code.function.name': 'Orders.place' },
    ])
  })

  it.each<{ given: Duration[] }>([
    { given: [1 * Second, 10 * Millisecond] },
    { given: [1 * Second, 1 * Second] },
    { given: [-1] },
    { given: [Number.NaN] },
    { given: [Number.POSITIVE_INFINITY] },
  ])('refuses the boundaries $given', ({ given }) => {
    const define = (): unknown =>
      class X {
        @Timed({ name: 'shop.order.duration', durationBuckets: given })
        m(): void {}
      }

    expect(define).toThrow(expect.objectContaining({ code: 'ERR_INVALID_DECORATOR' }))
    expect(define).toThrow(/^Cannot time "m": durationBuckets takes finite, non-negative boundaries in ascending order/)
  })

  it('names the boundaries it refuses', () => {
    const define = (): unknown =>
      class X {
        @Timed({ name: 'shop.order.duration', durationBuckets: [1 * Second, 10 * Millisecond] })
        m(): void {}
      }

    const refused = catching(define) as Error

    expect(refused.message.split('\n')[0]).toBe(
      'Cannot time "m": durationBuckets takes finite, non-negative boundaries in ascending order, got [1s, 10ms]',
    )
  })

  it('shares one histogram between methods of one name, told apart by code.function.name', async () => {
    class Cart {
      @Timed({ name: 'shop.cart.duration' })
      add(): void {}

      @Timed({ name: 'shop.cart.duration' })
      addAll(items: string[]): void {
        void items
      }
    }
    const cart = await boot(Cart)

    cart.add()
    cart.addAll(['a', 'b'])

    expect((await h.descriptors('shop.cart.duration')).length).toBe(1)
    expect(
      (await measured('shop.cart.duration')).map(point => [point.attributes['code.function.name'], point.count]),
    ).toEqual([
      ['Cart.add', 1],
      ['Cart.addAll', 1],
    ])
  })

  it('measures once a Promise subclass that subscribes and then throws, and returns it as it is', async () => {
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
      @Timed({ name: 'shop.order.duration' })
      place(): Broken<string> {
        return made
      }
    }
    const orders = await boot(Orders)

    expect(orders.place()).toBe(made)
    expect((await measured('shop.order.duration')).map(point => point.count)).toEqual([1])

    settle('placed')
    await new Promise(resolve => setImmediate(resolve))
    expect((await measured('shop.order.duration')).map(point => point.count)).toEqual([1])
  })

  // Subscribing to a lazy thenable, such as a query builder, would run work the caller has not asked for yet.
  it('never subscribes to a thenable that is not a Promise, and measures it when the call returns', async () => {
    const lazy = { then: vi.fn() }
    class Orders {
      @Timed({ name: 'shop.query.duration' })
      query(): typeof lazy {
        return lazy
      }
    }
    const orders = await boot(Orders)

    const result = orders.query()

    expect(result).toBe(lazy)
    expect(lazy.then).toHaveBeenCalledTimes(0)
    expect((await measured('shop.query.duration')).map(point => point.count)).toEqual([1])
  })

  // A caller that saw the telemetry failure would retry a write that already happened.
  it.each([
    ['creates no histogram', { createHistogram: failing }],
    ['has a histogram that cannot record', { createHistogram: () => ({ record: failing }) }],
  ])('runs the method once and keeps its value when the meter %s', async (_case, meter) => {
    let calls = 0
    class Orders {
      @Timed({ name: 'shop.order.duration' })
      place(): string {
        calls++
        return 'placed'
      }
    }
    const provider = { getMeter: () => meter } as unknown as MeterProvider
    const orders = await boot(Orders, o => {
      o.meterProvider(provider)
    })

    expect(orders.place()).toBe('placed')
    expect(calls).toBe(1)
    expect(reported()).toContain('Cannot record @Timed telemetry on "record" of "Orders.place"')
  })

  // The metrics API has no proxy: a histogram kept from before would never record.
  it('records through a global meter provider registered after the first call', async () => {
    class Orders {
      @Timed({ name: 'shop.order.duration' })
      place(): void {}
    }
    const orders = await boot(Orders, () => undefined)

    orders.place()
    metrics.setGlobalMeterProvider(h.meterProvider)
    orders.place()

    expect((await measured('shop.order.duration')).map(point => point.count)).toEqual([1])
  })

  it("measures inside the span of @Traced, without the time of @Counted's callbacks", async () => {
    let active: string | undefined
    let entered = 0
    class Orders {
      @Traced()
      @Counted({
        name: 'shop.orders',
        value: () => {
          entered = performance.now()
          spin(50 * Millisecond)
          return 1
        },
      })
      @Timed({
        name: 'shop.order.duration',
        attributes: () => {
          active = trace.getActiveSpan()?.spanContext().spanId
          return {}
        },
      })
      place(): void {}
    }
    const orders = await boot(Orders)

    const before = performance.now()
    orders.place()

    expect(h.ended.length).toBe(1)
    expect(active).toBe(h.ended[0]?.spanContext().spanId)
    const points = await measured('shop.order.duration')
    expect(points.map(point => point.count)).toEqual([1])
    expect(points[0]!.sum).toBeLessThanOrEqual((entered - before) / Second)
  })

  it('measures an override without @Timed with the options of the method it overrides', async () => {
    class Orders {
      @Timed({ name: 'shop.order.duration', attributes: { 'shop.order.channel': 'web' } })
      place(): string {
        return 'placed'
      }
    }
    class Special extends Orders {
      override place(): string {
        return 'special'
      }
    }
    const special = await boot(Special)

    expect(special.place()).toBe('special')

    const points = await measured('shop.order.duration')
    expect(points.map(point => [point.count, point.attributes])).toEqual([
      [1, { 'shop.order.channel': 'web', 'code.function.name': 'Special.place' }],
    ])
  })

  it('leaves an unannotated method of the same class unmeasured', async () => {
    class Orders {
      list(): string[] {
        return []
      }

      @Timed({ name: 'shop.order.duration' })
      place(): void {}
    }
    const orders = await boot(Orders)

    orders.list()
    orders.place()

    expect(
      (await measured('shop.order.duration')).map(point => [point.attributes['code.function.name'], point.count]),
    ).toEqual([['Orders.place', 1]])
  })

  it('measures each method one decorator is reused on under its own name', async () => {
    const timed = Timed({ name: 'shop.order.duration' })
    class Orders {
      @timed
      place(): void {}

      @timed
      cancel(id: string): void {
        void id
      }
    }
    const orders = await boot(Orders)

    orders.place()
    orders.cancel('o1')

    expect(
      (await measured('shop.order.duration')).map(point => [point.attributes['code.function.name'], point.count]),
    ).toEqual([
      ['Orders.place', 1],
      ['Orders.cancel', 1],
    ])
  })

  it('refuses a static or a private method when the class is defined', () => {
    const defineStatic = (): unknown =>
      class X {
        @Timed({ name: 'shop.order.duration' })
        static m(): void {}
      }
    const definePrivate = (): unknown =>
      class X {
        @Timed({ name: 'shop.order.duration' })
        #m(): void {}

        run(): void {
          this.#m()
        }
      }

    expect(defineStatic).toThrow(expect.objectContaining({ code: 'ERR_INVALID_DECORATOR' }))
    expect(defineStatic).toThrow(/^Cannot time "m": @Timed is on a static method, which is never woven/)
    expect(definePrivate).toThrow(expect.objectContaining({ code: 'ERR_INVALID_DECORATOR' }))
    expect(definePrivate).toThrow(/^Cannot time "#m": @Timed is on a private method, which is never woven/)
  })

  it.each(['', '1st', 'shop orders', 'a'.repeat(256)])('refuses the histogram name "%s"', name => {
    const define = (): unknown =>
      class X {
        @Timed({ name })
        m(): void {}
      }

    expect(define).toThrow(expect.objectContaining({ code: 'ERR_INVALID_DECORATOR' }))
    expect(define).toThrow(`Cannot time "m": "${name}" is not a histogram name`)
  })

  // The second would silently replace the first.
  it('refuses a second @Timed on one method', () => {
    const define = (): unknown =>
      class X {
        @Timed({ name: 'shop.order.duration' })
        @Timed({ name: 'shop.shipment.duration' })
        m(): void {}
      }

    expect(define).toThrow(expect.objectContaining({ code: 'ERR_INVALID_DECORATOR' }))
    expect(define).toThrow(/^Cannot time "m": it already carries @Timed/)
  })
})

function failing(): never {
  throw new Error('meter down')
}

function catching(fn: () => unknown): unknown {
  try {
    fn()
  } catch (err) {
    return err
  }
  throw new Error('Nothing was thrown')
}
