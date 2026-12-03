import { createApplication, type Application } from '@caffeinejs/application'
import { CaffeineIoC } from '@caffeinejs/di'
import { Millisecond } from '@caffeinejs/std/duration'
import {
  context,
  createContextKey,
  diag,
  DiagLogLevel,
  metrics,
  trace,
  type Attributes,
  type MeterProvider,
} from '@opentelemetry/api'
import type { Histogram } from '@opentelemetry/sdk-metrics'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { O11y, type O11yBuilder } from '../o11y.js'
import { telemetryHarness, type TelemetryHarness } from '../otel.testkit.js'
import { InFlightCounted } from './in_flight_counted.js'
import { Timed } from './timed.js'
import { Traced } from './traced.js'

describe('@InFlightCounted', () => {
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
    vi.useRealTimers()
    await app?.close()
    app = undefined
    await h.close()
    diag.disable()
  })

  it('counts an async call from its start until it settles', async () => {
    const started1 = Promise.withResolvers<void>()
    const held1 = Promise.withResolvers<void>()
    const started2 = Promise.withResolvers<void>()
    const held2 = Promise.withResolvers<void>()
    class Orders {
      @InFlightCounted({ name: 'shop.active_orders' })
      async place(started: () => void, held: Promise<void>): Promise<void> {
        started()
        await held
      }
    }
    const orders = await boot(Orders)

    const first = orders.place(() => started1.resolve(), held1.promise)
    const second = orders.place(() => started2.resolve(), held2.promise)
    await Promise.all([started1.promise, started2.promise])
    expect((await h.points('shop.active_orders')).map(point => [point.value, point.attributes])).toEqual([
      [2, { 'code.function.name': 'Orders.place' }],
    ])

    held1.resolve()
    await first
    expect((await h.points('shop.active_orders')).map(point => point.value)).toEqual([1])

    held2.resolve()
    await second
    expect((await h.points('shop.active_orders')).map(point => point.value)).toEqual([0])
  })

  it('adds a sync call before the method runs and takes it away after', async () => {
    const log: Array<number | string> = []
    const add = (value: number): void => {
      log.push(value)
    }
    const provider = { getMeter: () => ({ createUpDownCounter: () => ({ add }) }) } as unknown as MeterProvider
    class Orders {
      @InFlightCounted({ name: 'shop.active_orders' })
      place(): string {
        log.push('place')
        return 'placed'
      }
    }
    const orders = await boot(Orders, o => {
      o.meterProvider(provider)
    })

    expect(orders.place()).toBe('placed')

    expect(log).toEqual([1, 'place', -1])
  })

  it('takes a failed call away, and the caller gets the same error', async () => {
    const thrown = new TypeError('out of stock')
    const rejected = new RangeError('too many')
    class Orders {
      @InFlightCounted({ name: 'shop.active_orders' })
      place(): void {
        throw thrown
      }

      @InFlightCounted({ name: 'shop.active_shipments' })
      async ship(): Promise<void> {
        throw rejected
      }
    }
    const orders = await boot(Orders)

    expect(catching(() => orders.place())).toBe(thrown)
    await expect(orders.ship()).rejects.toBe(rejected)

    expect((await h.points('shop.active_orders')).map(point => [point.value, point.attributes])).toEqual([
      [0, { 'code.function.name': 'Orders.place' }],
    ])
    expect((await h.points('shop.active_shipments')).map(point => [point.value, point.attributes])).toEqual([
      [0, { 'code.function.name': 'Orders.ship' }],
    ])
  })

  it('adds fixed attributes, and those computed from the arguments', async () => {
    class Orders {
      @InFlightCounted({ name: 'shop.active_orders', attributes: { 'shop.order.channel': 'web' } })
      place(): void {}

      @InFlightCounted({ name: 'shop.active_shipments', attributes: (carrier, express) => ({ carrier, express }) })
      ship(carrier: string, express: boolean): void {
        void [carrier, express]
      }
    }
    const orders = await boot(Orders)

    orders.place()
    orders.ship('acme', true)

    expect((await h.points('shop.active_orders')).map(point => [point.value, point.attributes])).toEqual([
      [0, { 'shop.order.channel': 'web', 'code.function.name': 'Orders.place' }],
    ])
    expect((await h.points('shop.active_shipments')).map(point => [point.value, point.attributes])).toEqual([
      [0, { carrier: 'acme', express: true, 'code.function.name': 'Orders.ship' }],
    ])
  })

  it('computes attributes before the method runs', async () => {
    class Orders {
      @InFlightCounted({ name: 'shop.active_orders', attributes: items => ({ 'shop.order.items': items.length }) })
      place(items: string[]): void {
        items.push('gift')
      }
    }
    const orders = await boot(Orders)

    orders.place(['a'])

    expect(
      (await h.points('shop.active_orders')).map(point => [point.value, point.attributes['shop.order.items']]),
    ).toEqual([[0, 1]])
  })

  it('takes the call away from the series it was added to when the method changes an attribute', async () => {
    class Orders {
      @InFlightCounted({ name: 'shop.active_orders', attributes: items => ({ 'shop.items': items }) })
      place(items: string[]): void {
        items.push('gift')
      }
    }
    const orders = await boot(Orders)

    orders.place(['a'])

    expect((await h.points('shop.active_orders')).map(point => [point.value, point.attributes['shop.items']])).toEqual([
      [0, ['a']],
    ])
  })

  // The metrics API has no proxy: the counter a call was added to is the one that takes it away.
  it('takes nothing away for a call that started before a meter provider was registered', async () => {
    const started1 = Promise.withResolvers<void>()
    const held1 = Promise.withResolvers<void>()
    const started2 = Promise.withResolvers<void>()
    const held2 = Promise.withResolvers<void>()
    class Orders {
      @InFlightCounted({ name: 'shop.active_orders' })
      async place(started: () => void, held: Promise<void>): Promise<void> {
        started()
        await held
      }
    }
    const orders = await boot(Orders, () => undefined)

    const first = orders.place(() => started1.resolve(), held1.promise)
    await started1.promise
    metrics.setGlobalMeterProvider(h.meterProvider)
    const second = orders.place(() => started2.resolve(), held2.promise)
    await started2.promise
    expect((await h.points('shop.active_orders')).map(point => point.value)).toEqual([1])

    held1.resolve()
    await first
    expect((await h.points('shop.active_orders')).map(point => point.value)).toEqual([1])

    held2.resolve()
    await second
    expect((await h.points('shop.active_orders')).map(point => point.value)).toEqual([0])
  })

  // A View may take attributes from the context of a measurement: another context would be another series.
  it('takes the call away in the context it was added in, when the context manager is gone by then', async () => {
    const tenant = createContextKey('tenant')
    const log: unknown[] = []
    const add = (value: number, _attributes?: Attributes, ctx = context.active()): void => {
      log.push([value, ctx.getValue(tenant)])
    }
    const provider = { getMeter: () => ({ createUpDownCounter: () => ({ add }) }) } as unknown as MeterProvider
    const held = Promise.withResolvers<void>()
    class Orders {
      @InFlightCounted({ name: 'shop.active_orders' })
      async place(): Promise<void> {
        await held.promise
      }
    }
    const orders = await boot(Orders, o => {
      o.meterProvider(provider)
    })

    const call = context.with(context.active().setValue(tenant, 'web'), () => orders.place())
    context.disable()
    held.resolve()
    await call

    expect(log).toEqual([
      [1, 'web'],
      [-1, 'web'],
    ])
  })

  it('keeps its own attributes over those of the options, and has no error.type', async () => {
    class Orders {
      @InFlightCounted({
        name: 'shop.active_orders',
        attributes: { 'code.function.name': 'mine', 'error.type': 'mine' },
      })
      place(): void {
        throw new TypeError('out of stock')
      }
    }
    const orders = await boot(Orders)

    catching(() => orders.place())

    expect((await h.points('shop.active_orders')).map(point => [point.value, point.attributes])).toEqual([
      [0, { 'code.function.name': 'Orders.place' }],
    ])
  })

  it('still counts the call when attributes throws, and reports it', async () => {
    const begun = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    class Orders {
      @InFlightCounted({
        name: 'shop.active_orders',
        attributes: () => {
          throw new Error('attributes down')
        },
      })
      async place(started: () => void, held: Promise<void>): Promise<void> {
        started()
        await held
      }
    }
    const orders = await boot(Orders)

    const call = orders.place(() => begun.resolve(), release.promise)
    await begun.promise
    expect((await h.points('shop.active_orders')).map(point => [point.value, point.attributes])).toEqual([
      [1, { 'code.function.name': 'Orders.place' }],
    ])
    expect(reported()).toContain('Cannot record @InFlightCounted telemetry on "attributes" of "Orders.place"')

    release.resolve()
    await call
    expect((await h.points('shop.active_orders')).map(point => point.value)).toEqual([0])
  })

  it('creates the counter with the description and the unit given, and no unit of its own', async () => {
    class Orders {
      @InFlightCounted({ name: 'shop.active_orders', description: 'Orders being placed', unit: '{order}' })
      place(): void {}

      @InFlightCounted({ name: 'shop.active_shipments' })
      ship(): void {}
    }
    const orders = await boot(Orders)

    orders.place()
    orders.ship()

    expect(await h.descriptors('shop.active_orders')).toMatchObject([
      { description: 'Orders being placed', unit: '{order}' },
    ])
    expect(await h.descriptors('shop.active_shipments')).toMatchObject([{ description: '', unit: '' }])
  })

  it('keeps the options it read when they are reassigned before the first call', async () => {
    const options: { name: string; description?: string; unit?: string; attributes?: Attributes } = {
      name: 'shop.active_orders',
      description: 'Orders being placed',
      unit: '{order}',
      attributes: { 'shop.order.channel': 'web' },
    }
    class Orders {
      @InFlightCounted(options)
      place(): void {}
    }
    options.name = 'shop.active_carts'
    options.description = 'Carts being filled'
    options.unit = '{cart}'
    options.attributes = { 'shop.order.channel': 'mobile' }
    const orders = await boot(Orders)

    orders.place()

    expect(await h.descriptors('shop.active_orders')).toMatchObject([
      { description: 'Orders being placed', unit: '{order}' },
    ])
    expect((await h.points('shop.active_orders')).map(point => [point.value, point.attributes])).toEqual([
      [0, { 'shop.order.channel': 'web', 'code.function.name': 'Orders.place' }],
    ])
    expect(await h.points('shop.active_carts')).toEqual([])
  })

  it('calls an attributes method of a class instance on that instance', async () => {
    class Options {
      readonly name = 'shop.active_orders'
      readonly #channel = 'web'

      attributes(): Attributes {
        return { 'shop.order.channel': this.#channel }
      }
    }
    class Orders {
      @InFlightCounted(new Options())
      place(): void {}
    }
    const orders = await boot(Orders)

    orders.place()

    expect((await h.points('shop.active_orders')).map(point => point.attributes)).toEqual([
      { 'shop.order.channel': 'web', 'code.function.name': 'Orders.place' },
    ])
  })

  it('shares one counter between methods of one name, told apart by code.function.name', async () => {
    class Cart {
      @InFlightCounted({ name: 'shop.active_carts' })
      add(): void {}

      @InFlightCounted({ name: 'shop.active_carts' })
      addAll(items: string[]): void {
        void items
      }
    }
    const cart = await boot(Cart)

    cart.add()
    cart.addAll(['a', 'b'])

    expect((await h.descriptors('shop.active_carts')).length).toBe(1)
    expect(
      (await h.points('shop.active_carts')).map(point => [point.attributes['code.function.name'], point.value]),
    ).toEqual([
      ['Cart.add', 0],
      ['Cart.addAll', 0],
    ])
  })

  it('takes a call away once for a Promise subclass that subscribes and then throws, and returns it as it is', async () => {
    const log: Array<number | string> = []
    const add = (value: number): void => {
      log.push(value)
    }
    const provider = { getMeter: () => ({ createUpDownCounter: () => ({ add }) }) } as unknown as MeterProvider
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
      @InFlightCounted({ name: 'shop.active_orders' })
      place(): Broken<string> {
        return made
      }
    }
    const orders = await boot(Orders, o => {
      o.meterProvider(provider)
    })

    expect(orders.place()).toBe(made)
    expect(log).toEqual([1, -1])

    settle('placed')
    await new Promise(resolve => setImmediate(resolve))
    expect(log).toEqual([1, -1])
  })

  it('counts a Promise subclass until it settles, and returns it as it is', async () => {
    const log: Array<number | string> = []
    const add = (value: number): void => {
      log.push(value)
    }
    const provider = { getMeter: () => ({ createUpDownCounter: () => ({ add }) }) } as unknown as MeterProvider
    class Tracked<T> extends Promise<T> {}
    let settle!: (value: string) => void
    const made = new Tracked<string>(resolve => {
      settle = resolve
    })
    class Orders {
      @InFlightCounted({ name: 'shop.active_orders' })
      place(): Tracked<string> {
        return made
      }
    }
    const orders = await boot(Orders, o => {
      o.meterProvider(provider)
    })

    expect(orders.place()).toBe(made)
    expect(log).toEqual([1])

    settle('placed')
    await made
    expect(log).toEqual([1, -1])
  })

  // Subscribing to a lazy thenable, such as a query builder, would run work the caller has not asked for yet.
  it('never subscribes to a thenable that is not a Promise, and takes it away when the call returns', async () => {
    const log: Array<number | string> = []
    const add = (value: number): void => {
      log.push(value)
    }
    const provider = { getMeter: () => ({ createUpDownCounter: () => ({ add }) }) } as unknown as MeterProvider
    const lazy = { then: vi.fn() }
    class Orders {
      @InFlightCounted({ name: 'shop.active_orders' })
      place(): typeof lazy {
        return lazy
      }
    }
    const orders = await boot(Orders, o => {
      o.meterProvider(provider)
    })

    const result = orders.place()

    expect(result).toBe(lazy)
    expect(lazy.then).toHaveBeenCalledTimes(0)
    expect(log).toEqual([1, -1])
  })

  // A caller that saw the telemetry failure would retry a write that already happened.
  it.each([
    ['creates no counter', { createUpDownCounter: failing }],
    ['has a counter that cannot add', { createUpDownCounter: () => ({ add: failing }) }],
  ])('runs the method once and keeps its value when the meter %s', async (_case, meter) => {
    let calls = 0
    class Orders {
      @InFlightCounted({ name: 'shop.active_orders' })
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
    expect(reported()).toContain('Cannot record @InFlightCounted telemetry on "add" of "Orders.place"')
  })

  it('takes nothing away for a call that could not be added', async () => {
    const log: Array<number | string> = []
    const add = (value: number): void => {
      log.push(value)
      if (value === 1) {
        failing()
      }
    }
    const provider = { getMeter: () => ({ createUpDownCounter: () => ({ add }) }) } as unknown as MeterProvider
    class Orders {
      @InFlightCounted({ name: 'shop.active_orders' })
      place(): string {
        return 'placed'
      }
    }
    const orders = await boot(Orders, o => {
      o.meterProvider(provider)
    })

    expect(orders.place()).toBe('placed')

    expect(log).toEqual([1])
  })

  it('counts the call without attributes that cannot be copied, and reports it', async () => {
    class Orders {
      @InFlightCounted({
        name: 'shop.active_orders',
        attributes: () => ({ 'shop.order.channel': 'web', callback: () => 1 }),
      })
      place(): string {
        return 'placed'
      }
    }
    const orders = await boot(Orders)

    expect(orders.place()).toBe('placed')
    expect((await h.points('shop.active_orders')).map(point => [point.value, point.attributes])).toEqual([
      [0, { 'code.function.name': 'Orders.place' }],
    ])
    expect(reported()).toContain('Cannot record @InFlightCounted telemetry on "attributes" of "Orders.place"')
  })

  it('gives the caller the result when the call cannot be taken away', async () => {
    const log: Array<number | string> = []
    const add = (value: number): void => {
      log.push(value)
      if (value === -1) {
        failing()
      }
    }
    const provider = { getMeter: () => ({ createUpDownCounter: () => ({ add }) }) } as unknown as MeterProvider
    class Orders {
      @InFlightCounted({ name: 'shop.active_orders' })
      place(): string {
        return 'placed'
      }

      @InFlightCounted({ name: 'shop.active_shipments' })
      async ship(): Promise<string> {
        return 'placed'
      }
    }
    const orders = await boot(Orders, o => {
      o.meterProvider(provider)
    })

    expect(orders.place()).toBe('placed')
    await expect(orders.ship()).resolves.toBe('placed')

    expect(log).toEqual([1, -1, 1, -1])
  })

  it('gives the caller the result when attributes and the diagnostics logger both throw', async () => {
    error.mockImplementation(() => {
      throw new Error('sink down')
    })
    class Orders {
      @InFlightCounted({
        name: 'shop.active_orders',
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
    expect(reported()).toEqual(['Cannot record @InFlightCounted telemetry on "attributes" of "Orders.place"'])
  })

  it('counts inside the span of @Traced, and outside the time of @Timed', async () => {
    let active: string | undefined
    class Orders {
      @Traced()
      @InFlightCounted({
        name: 'shop.active_orders',
        attributes: () => {
          active = trace.getActiveSpan()?.spanContext().spanId
          vi.advanceTimersByTime(50 * Millisecond)
          return {}
        },
      })
      @Timed({ name: 'shop.order.duration' })
      place(): void {}
    }
    const orders = await boot(Orders)
    vi.useFakeTimers({ toFake: ['performance'] })

    orders.place()

    expect(h.ended.length).toBe(1)
    expect(active).toBe(h.ended[0]?.spanContext().spanId)
    expect((await measured('shop.order.duration')).map(point => [point.count, point.sum])).toEqual([[1, 0]])
  })

  it('counts an override without @InFlightCounted with the options of the method it overrides', async () => {
    class Orders {
      @InFlightCounted({ name: 'shop.active_orders', attributes: { 'shop.order.channel': 'web' } })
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

    expect((await h.points('shop.active_orders')).map(point => [point.value, point.attributes])).toEqual([
      [0, { 'shop.order.channel': 'web', 'code.function.name': 'Special.place' }],
    ])
  })

  it('leaves an unannotated method of the same class uncounted', async () => {
    class Orders {
      list(): string[] {
        return []
      }

      @InFlightCounted({ name: 'shop.active_orders' })
      place(): void {}
    }
    const orders = await boot(Orders)

    orders.list()
    orders.place()

    expect((await h.points('shop.active_orders')).map(point => point.attributes['code.function.name'])).toEqual([
      'Orders.place',
    ])
  })

  it('counts each method one decorator is reused on under its own name', async () => {
    const inFlight = InFlightCounted({ name: 'shop.active_orders' })
    class Orders {
      @inFlight
      place(): void {}

      @inFlight
      cancel(id: string): void {
        void id
      }
    }
    const orders = await boot(Orders)

    orders.place()
    orders.cancel('o1')

    expect(
      (await h.points('shop.active_orders')).map(point => [point.attributes['code.function.name'], point.value]),
    ).toEqual([
      ['Orders.place', 0],
      ['Orders.cancel', 0],
    ])
  })

  // A class may hold a static `name` of its own, which is not always text.
  it.each([
    ['is anonymous', ''],
    ['has a static name that is not text', Symbol('orders')],
  ])('counts a method under its name alone when the class %s', async (_case, name) => {
    class Orders {
      @InFlightCounted({ name: 'shop.active_orders' })
      place(): string {
        return 'placed'
      }
    }
    Object.defineProperty(Orders, 'name', { value: name })
    const orders = await boot(Orders)

    expect(orders.place()).toBe('placed')
    expect((await h.points('shop.active_orders')).map(point => [point.value, point.attributes])).toEqual([
      [0, { 'code.function.name': 'place' }],
    ])
    expect(reported()).toEqual([])
  })

  it('refuses a static or a private method when the class is defined', () => {
    const defineStatic = (): unknown =>
      class X {
        @InFlightCounted({ name: 'shop.active_orders' })
        static m(): void {}
      }
    const definePrivate = (): unknown =>
      class X {
        @InFlightCounted({ name: 'shop.active_orders' })
        #m(): void {}

        run(): void {
          this.#m()
        }
      }

    expect(defineStatic).toThrow(expect.objectContaining({ code: 'ERR_INVALID_DECORATOR' }))
    expect(defineStatic).toThrow(
      /^Cannot count the in-flight calls of "m": @InFlightCounted is on a static method, which is never woven/,
    )
    expect(definePrivate).toThrow(expect.objectContaining({ code: 'ERR_INVALID_DECORATOR' }))
    expect(definePrivate).toThrow(
      /^Cannot count the in-flight calls of "#m": @InFlightCounted is on a private method, which is never woven/,
    )
  })

  it.each(['', '1st', 'shop orders', 'a'.repeat(256)])('refuses the counter name "%s"', name => {
    const define = (): unknown =>
      class X {
        @InFlightCounted({ name })
        m(): void {}
      }

    expect(define).toThrow(expect.objectContaining({ code: 'ERR_INVALID_DECORATOR' }))
    expect(define).toThrow(`Cannot count the in-flight calls of "m": "${name}" is not a counter name`)
  })

  // The second would silently replace the first.
  it('refuses a second @InFlightCounted on one method', () => {
    const define = (): unknown =>
      class X {
        @InFlightCounted({ name: 'shop.active_orders' })
        @InFlightCounted({ name: 'shop.active_shipments' })
        m(): void {}
      }

    expect(define).toThrow(expect.objectContaining({ code: 'ERR_INVALID_DECORATOR' }))
    expect(define).toThrow(/^Cannot count the in-flight calls of "m": it already carries @InFlightCounted/)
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
