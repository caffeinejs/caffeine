import { createApplication, type Application } from '@caffeinejs/application'
import { CaffeineIoC } from '@caffeinejs/di'
import { diag, DiagLogLevel, metrics, trace, type MeterProvider } from '@opentelemetry/api'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { O11y, type O11yBuilder } from '../o11y.js'
import { telemetryHarness, type TelemetryHarness } from '../otel.testkit.js'
import { Counted } from './counted.js'
import { Traced } from './traced.js'

describe('@Counted', () => {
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

  it('adds one for each completed call, under the class and the method', async () => {
    class Orders {
      @Counted({ name: 'shop.orders' })
      place(): string {
        return 'placed'
      }
    }
    const orders = await boot(Orders)

    expect(orders.place()).toBe('placed')
    orders.place()

    const points = await h.points('shop.orders')
    expect(points.map(point => [point.value, point.attributes])).toEqual([
      [2, { 'code.function.name': 'Orders.place' }],
    ])
  })

  it('counts a failed call by its error type, and the caller gets the same error', async () => {
    const thrown = new TypeError('out of stock')
    const rejected = new RangeError('too many')
    class Orders {
      @Counted({ name: 'shop.orders' })
      place(): void {
        throw thrown
      }

      @Counted({ name: 'shop.shipments' })
      async ship(): Promise<void> {
        throw rejected
      }

      @Counted({ name: 'shop.refunds' })
      refund(): void {
        throw 'no name'
      }
    }
    const orders = await boot(Orders)

    expect(catching(() => orders.place())).toBe(thrown)
    await expect(orders.ship()).rejects.toBe(rejected)
    expect(catching(() => orders.refund())).toBe('no name')

    const types = async (name: string): Promise<unknown[]> =>
      (await h.points(name)).map(point => [point.value, point.attributes['error.type']])
    expect(await types('shop.orders')).toEqual([[1, 'TypeError']])
    expect(await types('shop.shipments')).toEqual([[1, 'RangeError']])
    expect(await types('shop.refunds')).toEqual([[1, '_OTHER']])
  })

  it('counts an async call once it settles, not when it starts', async () => {
    const started = Promise.withResolvers<void>()
    const held = Promise.withResolvers<void>()
    class Orders {
      @Counted({ name: 'shop.orders' })
      async place(): Promise<string> {
        started.resolve()
        await held.promise
        return 'placed'
      }
    }
    const orders = await boot(Orders)

    const call = orders.place()
    await started.promise
    expect(await h.points('shop.orders')).toEqual([])

    held.resolve()
    await expect(call).resolves.toBe('placed')
    expect((await h.points('shop.orders')).map(point => point.value)).toEqual([1])
  })

  it('counts only failures with errorsOnly, and runs no callback for a success', async () => {
    const attributes = vi.fn(() => ({ 'shop.order.channel': 'web' }))
    const value = vi.fn(() => 1)
    class Orders {
      @Counted({ name: 'shop.orders', errorsOnly: true, attributes, value })
      place(fails: boolean): void {
        if (fails) {
          throw new TypeError('out of stock')
        }
      }
    }
    const orders = await boot(Orders)

    orders.place(false)
    expect(attributes).toHaveBeenCalledTimes(0)
    expect(value).toHaveBeenCalledTimes(0)
    expect(await h.points('shop.orders')).toEqual([])

    catching(() => orders.place(true))
    expect((await h.points('shop.orders')).map(point => [point.value, point.attributes['error.type']])).toEqual([
      [1, 'TypeError'],
    ])
  })

  it('adds fixed attributes, and those computed from the arguments', async () => {
    class Orders {
      @Counted({ name: 'shop.orders', attributes: { 'shop.order.channel': 'web' } })
      place(): void {}

      @Counted({ name: 'shop.shipments', attributes: (carrier, express) => ({ carrier, express }) })
      ship(carrier: string, express: boolean): void {
        void [carrier, express]
      }
    }
    const orders = await boot(Orders)

    orders.place()
    orders.ship('acme', true)

    expect((await h.points('shop.orders'))[0]?.attributes).toEqual({
      'shop.order.channel': 'web',
      'code.function.name': 'Orders.place',
    })
    expect((await h.points('shop.shipments'))[0]?.attributes).toEqual({
      carrier: 'acme',
      express: true,
      'code.function.name': 'Orders.ship',
    })
  })

  it('keeps its own attributes over those of the options', async () => {
    class Orders {
      @Counted({ name: 'shop.orders', attributes: { 'code.function.name': 'mine', 'error.type': 'mine' } })
      place(): void {
        throw new TypeError('out of stock')
      }
    }
    const orders = await boot(Orders)

    catching(() => orders.place())

    expect((await h.points('shop.orders'))[0]?.attributes).toEqual({
      'code.function.name': 'Orders.place',
      'error.type': 'TypeError',
    })
  })

  // A query tells a failure from a success by whether the point has an error type.
  it('leaves error.type out of a success, whatever the options say', async () => {
    class Orders {
      @Counted({ name: 'shop.orders', attributes: { 'error.type': 'mine' } })
      place(): void {}

      @Counted({ name: 'shop.shipments', attributes: () => ({ 'error.type': 'mine' }) })
      ship(): void {}
    }
    const orders = await boot(Orders)

    orders.place()
    orders.ship()

    expect((await h.points('shop.orders'))[0]?.attributes).toEqual({ 'code.function.name': 'Orders.place' })
    expect((await h.points('shop.shipments'))[0]?.attributes).toEqual({ 'code.function.name': 'Orders.ship' })
  })

  it('adds what value gives for the arguments as the method left them', async () => {
    class Orders {
      @Counted({ name: 'shop.items', value: items => items.length })
      place(items: string[]): void {
        items.push('gift')
      }
    }
    const orders = await boot(Orders)

    orders.place(['a'])

    expect((await h.points('shop.items')).map(point => point.value)).toEqual([2])
  })

  it('computes attributes and value from the arguments an async method left', async () => {
    const started = Promise.withResolvers<void>()
    const held = Promise.withResolvers<void>()
    class Orders {
      @Counted({
        name: 'shop.items',
        attributes: items => ({ 'shop.order.items': items.length }),
        value: items => items.length,
      })
      async place(items: string[]): Promise<void> {
        started.resolve()
        await held.promise
        items.push('gift')
      }
    }
    const orders = await boot(Orders)

    const call = orders.place(['a'])
    await started.promise
    held.resolve()
    await call

    expect((await h.points('shop.items')).map(point => [point.value, point.attributes['shop.order.items']])).toEqual([
      [2, 2],
    ])
  })

  // A NaN or an infinite increment would stay in the sum of a cumulative counter.
  it.each([-1, Number.NaN, Number.POSITIVE_INFINITY])('adds nothing for a value of %s, and reports it', async value => {
    class Orders {
      @Counted({ name: 'shop.items', value: () => value })
      place(): string {
        return 'placed'
      }
    }
    const orders = await boot(Orders)

    expect(orders.place()).toBe('placed')
    expect(await h.points('shop.items')).toEqual([])
    expect(reported()).toContain(
      'Cannot record @Counted telemetry on "value" of "Orders.place": it is not a finite number of 0 or more',
    )
  })

  it('adds nothing when value throws, and the caller gets the result', async () => {
    class Orders {
      @Counted({
        name: 'shop.items',
        value: () => {
          throw new Error('value down')
        },
      })
      place(): string {
        return 'placed'
      }
    }
    const orders = await boot(Orders)

    expect(orders.place()).toBe('placed')
    expect(await h.points('shop.items')).toEqual([])
    expect(reported()).toContain('Cannot record @Counted telemetry on "value" of "Orders.place"')
  })

  it('still counts the call when attributes throws, and reports it', async () => {
    class Orders {
      @Counted({
        name: 'shop.orders',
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
    expect((await h.points('shop.orders')).map(point => [point.value, point.attributes])).toEqual([
      [1, { 'code.function.name': 'Orders.place' }],
    ])
    expect(reported()).toContain('Cannot record @Counted telemetry on "attributes" of "Orders.place"')
  })

  it('creates the counter with the description and the unit given, and no unit of its own', async () => {
    class Orders {
      @Counted({ name: 'shop.orders', description: 'Orders placed', unit: '{order}' })
      place(): void {}

      @Counted({ name: 'shop.shipments' })
      ship(): void {}
    }
    const orders = await boot(Orders)

    orders.place()
    orders.ship()

    expect(await h.descriptors('shop.orders')).toMatchObject([{ description: 'Orders placed', unit: '{order}' }])
    expect(await h.descriptors('shop.shipments')).toMatchObject([{ description: '', unit: '' }])
  })

  it('shares one counter between methods of one name, told apart by code.function.name', async () => {
    class Cart {
      @Counted({ name: 'shop.items', unit: '{item}' })
      add(): void {}

      @Counted({ name: 'shop.items', unit: '{item}', value: items => items.length })
      addAll(items: string[]): void {
        void items
      }
    }
    const cart = await boot(Cart)

    cart.add()
    cart.addAll(['a', 'b'])

    expect((await h.descriptors('shop.items')).length).toBe(1)
    expect((await h.points('shop.items')).map(point => [point.attributes['code.function.name'], point.value])).toEqual([
      ['Cart.add', 1],
      ['Cart.addAll', 2],
    ])
  })

  it('counts once a Promise subclass that subscribes and then throws, and returns it as it is', async () => {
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
      @Counted({ name: 'shop.orders' })
      place(): Broken<string> {
        return made
      }
    }
    const orders = await boot(Orders)

    expect(orders.place()).toBe(made)
    expect((await h.points('shop.orders')).map(point => point.value)).toEqual([1])

    settle('placed')
    await new Promise(resolve => setImmediate(resolve))
    expect((await h.points('shop.orders')).map(point => point.value)).toEqual([1])
  })

  // Subscribing to a lazy thenable, such as a query builder, would run work the caller has not asked for yet.
  it('never subscribes to a thenable that is not a Promise, and counts it when the call returns', async () => {
    const lazy = { then: vi.fn() }
    class Orders {
      @Counted({ name: 'shop.queries' })
      query(): typeof lazy {
        return lazy
      }
    }
    const orders = await boot(Orders)

    const result = orders.query()

    expect(result).toBe(lazy)
    expect(lazy.then).toHaveBeenCalledTimes(0)
    expect((await h.points('shop.queries')).map(point => point.value)).toEqual([1])
  })

  // A caller that saw the telemetry failure would retry a write that already happened.
  it.each([
    ['creates no counter', { createCounter: failing }],
    ['has a counter that cannot add', { createCounter: () => ({ add: failing }) }],
  ])('runs the method once and keeps its value when the meter %s', async (_case, meter) => {
    let calls = 0
    class Orders {
      @Counted({ name: 'shop.orders' })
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
    expect(reported()).toContain('Cannot record @Counted telemetry on "add" of "Orders.place"')
  })

  it('gives the caller the result when a callback and the diagnostics logger both throw', async () => {
    error.mockImplementation(() => {
      throw new Error('sink down')
    })
    class Orders {
      @Counted({
        name: 'shop.orders',
        value: () => {
          throw new Error('value down')
        },
      })
      place(): string {
        return 'placed'
      }
    }
    const orders = await boot(Orders)

    expect(orders.place()).toBe('placed')
    expect(reported()).toEqual(['Cannot record @Counted telemetry on "value" of "Orders.place"'])
  })

  // A class may hold a static `name` of its own, which is not always text.
  it.each([
    ['is anonymous', ''],
    ['has a static name that is not text', Symbol('orders')],
  ])('counts a method under its name alone when the class %s', async (_case, name) => {
    class Orders {
      @Counted({ name: 'shop.orders' })
      place(): string {
        return 'placed'
      }
    }
    Object.defineProperty(Orders, 'name', { value: name })
    const orders = await boot(Orders)

    expect(orders.place()).toBe('placed')
    expect((await h.points('shop.orders')).map(point => [point.value, point.attributes])).toEqual([
      [1, { 'code.function.name': 'place' }],
    ])
    expect(reported()).toEqual([])
  })

  // The class has no name that can be read: the line names the method alone.
  it.each([
    ['is anonymous', () => anonymous()],
    ['has a static name that is not text', () => numbered()],
  ])('names the method alone when the class %s', async (_case, make) => {
    const Orders = make()
    const orders = await boot(Orders)

    expect(orders.place()).toBe('placed')
    expect(reported()).toContain(
      'Cannot record @Counted telemetry on "value" of "place": it is not a finite number of 0 or more',
    )
  })

  // The metrics API has no proxy: a counter kept from before would never record.
  it('counts through a global meter provider registered after the first call', async () => {
    class Orders {
      @Counted({ name: 'shop.orders' })
      place(): void {}
    }
    const orders = await boot(Orders, () => undefined)

    orders.place()
    metrics.setGlobalMeterProvider(h.meterProvider)
    orders.place()

    expect((await h.points('shop.orders')).map(point => point.value)).toEqual([1])
  })

  it('counts inside the span of @Traced on the same method', async () => {
    let active: string | undefined
    let calls = 0
    class Orders {
      @Traced()
      @Counted({
        name: 'shop.orders',
        attributes: () => {
          active = trace.getActiveSpan()?.spanContext().spanId
          return {}
        },
      })
      place(): void {
        calls++
      }
    }
    const orders = await boot(Orders)

    orders.place()

    expect(calls).toBe(1)
    expect(h.ended.length).toBe(1)
    expect(active).toBe(h.ended[0]?.spanContext().spanId)
    expect((await h.points('shop.orders')).map(point => point.value)).toEqual([1])
  })

  it('leaves an unannotated method of the same class uncounted', async () => {
    class Orders {
      list(): string[] {
        return []
      }

      @Counted({ name: 'shop.orders' })
      place(): void {}
    }
    const orders = await boot(Orders)

    orders.list()
    orders.place()

    expect((await h.points('shop.orders')).map(point => point.attributes['code.function.name'])).toEqual([
      'Orders.place',
    ])
  })

  it('counts each method one decorator is reused on under its own name', async () => {
    const counted = Counted({ name: 'shop.orders' })
    class Orders {
      @counted
      place(): void {}

      @counted
      cancel(id: string): void {
        void id
      }
    }
    const orders = await boot(Orders)

    orders.place()
    orders.cancel('o1')

    expect((await h.points('shop.orders')).map(point => [point.attributes['code.function.name'], point.value])).toEqual(
      [
        ['Orders.place', 1],
        ['Orders.cancel', 1],
      ],
    )
  })

  it('refuses a static or a private method when the class is defined', () => {
    const defineStatic = (): unknown =>
      class X {
        @Counted({ name: 'shop.orders' })
        static m(): void {}
      }
    const definePrivate = (): unknown =>
      class X {
        @Counted({ name: 'shop.orders' })
        #m(): void {}

        run(): void {
          this.#m()
        }
      }

    expect(defineStatic).toThrow(expect.objectContaining({ code: 'ERR_INVALID_DECORATOR' }))
    expect(defineStatic).toThrow(/^Cannot count "m": @Counted is on a static method, which is never woven/)
    expect(definePrivate).toThrow(expect.objectContaining({ code: 'ERR_INVALID_DECORATOR' }))
    expect(definePrivate).toThrow(/^Cannot count "#m": @Counted is on a private method, which is never woven/)
  })

  it.each(['', '1st', 'shop orders', 'a'.repeat(256)])('refuses the counter name "%s"', name => {
    const define = (): unknown =>
      class X {
        @Counted({ name })
        m(): void {}
      }

    expect(define).toThrow(expect.objectContaining({ code: 'ERR_INVALID_DECORATOR' }))
    expect(define).toThrow(`Cannot count "m": "${name}" is not a counter name`)
  })

  it('accepts a counter name of 255 characters that uses every kind the syntax allows', async () => {
    const name = `aZ0_.-/${'x'.repeat(248)}`
    class Orders {
      @Counted({ name })
      place(): void {}
    }
    const orders = await boot(Orders)

    orders.place()

    expect((await h.points(name)).map(point => point.value)).toEqual([1])
  })

  // The second would silently replace the first.
  it('refuses a second @Counted on one method', () => {
    const define = (): unknown =>
      class X {
        @Counted({ name: 'shop.orders' })
        @Counted({ name: 'shop.items' })
        m(): void {}
      }

    expect(define).toThrow(expect.objectContaining({ code: 'ERR_INVALID_DECORATOR' }))
    expect(define).toThrow(/^Cannot count "m": it already carries @Counted/)
  })
})

function anonymous(): new () => { place(): string } {
  const Orders = class {
    @Counted({ name: 'shop.orders', value: () => Number.NaN })
    place(): string {
      return 'placed'
    }
  }
  Object.defineProperty(Orders, 'name', { value: '' })
  return Orders
}

function numbered(): new () => { place(): string } {
  class Orders {
    @Counted({ name: 'shop.orders', value: () => Number.NaN })
    place(): string {
      return 'placed'
    }
  }
  Object.defineProperty(Orders, 'name', { value: 42 })
  return Orders
}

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
