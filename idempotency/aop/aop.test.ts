import { createApplication, type Application } from '@caffeinejs/application'
import { $aop, type BindingSpec, CaffeineIoC, Scopes, token, type JoinPoint, type MethodAspect } from '@caffeinejs/di'
import { Minute, Second } from '@caffeinejs/std/duration'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { IdempotencyContext } from '../context.js'
import { ErrIdempotencyConfiguration, ErrIdempotencyInFlight } from '../errors.js'
import { Idempotency } from '../feature.js'
import { IdempotencyService, IIdempotencyService } from '../idempotency.js'
import { IdempotencyStore } from '../store.js'
import { MemoryIdempotencyStore } from '../store/memory/memory.js'
import { Idempotent } from './aop.js'

const opened: Application[] = []

afterEach(async () => {
  vi.useRealTimers()
  for (const app of opened.splice(0)) {
    await app.close()
  }
})

async function boot(
  classes: (abstract new (...args: never[]) => unknown)[],
  store = new MemoryIdempotencyStore(),
  extra?: (app: Application) => void,
): Promise<Application> {
  const app = createApplication({ container: new CaffeineIoC({ decorators: false }) }).install(
    Idempotency(i => i.store(store)),
  )
  for (const cls of classes) {
    app.container.bind(cls as new () => unknown, t => t.toSelf())
  }
  extra?.(app)
  opened.push(app)
  await app.bootstrap()
  return app
}

async function codeOf(promise: Promise<unknown>): Promise<string | undefined> {
  try {
    await promise
  } catch (error) {
    return (error as { code?: string }).code
  }

  return undefined
}

class Payments {
  runs = 0

  @Idempotent({ name: 'payments.charge', key: (orderID: string) => orderID })
  async charge(orderID: string, amount: number): Promise<string> {
    this.runs++
    return `${orderID}:${amount}:${this.runs}`
  }

  @Idempotent({ name: 'payments.loose', key: (orderID: string) => orderID, fingerprint: false })
  async loose(orderID: string, amount: number): Promise<string> {
    this.runs++
    return `${orderID}:${amount}`
  }

  @Idempotent({
    name: 'payments.byAmount',
    key: (orderID: string, _amount: number) => orderID,
    fingerprint: (_orderID: string, amount: number) => amount,
  })
  async byAmount(orderID: string, amount: number, note: string): Promise<string> {
    this.runs++
    return `${orderID}:${amount}:${note}`
  }

  @Idempotent({
    name: 'payments.self',
    key: (orderID: string) => orderID,
    fingerprint(this: { name: string }) {
      return this.name
    },
  })
  async self(orderID: string, amount: number): Promise<string> {
    this.runs++
    return `${orderID}:${amount}`
  }

  @Idempotent({ name: 'payments.declined', key: (orderID: string) => orderID })
  async declined(orderID: string): Promise<string> {
    this.runs++
    throw Object.assign(new Error(`declined ${orderID}`), { code: 'DECLINED' })
  }

  @Idempotent({ name: 'payments.withSignal', key: (orderID: string) => orderID })
  async withSignal(orderID: string, signal?: AbortSignal): Promise<string> {
    void signal
    this.runs++
    return orderID
  }
}

const lookupFailure = new Error('lookup failed')

class Priced {
  runs = 0

  @Idempotent({
    name: 'priced.later',
    key: (orderID: string, _order: { amount: number }) => orderID,
    fingerprint: async (_orderID: string, order: { amount: number }) => order.amount,
  })
  async later(orderID: string, order: { amount: number }): Promise<string> {
    this.runs++
    return `${orderID}:${order.amount}`
  }

  @Idempotent({
    name: 'priced.now',
    key: (orderID: string, _order: { amount: number }) => orderID,
    fingerprint: (_orderID: string, order: { amount: number }) => order,
  })
  async now(orderID: string, order: { amount: number }): Promise<string> {
    this.runs++
    return `${orderID}:${order.amount}`
  }

  @Idempotent({
    name: 'priced.failing',
    key: (orderID: string, _down: boolean) => orderID,
    fingerprint: async (_orderID: string, down: boolean) => {
      if (down) {
        throw lookupFailure
      }

      return 'f'
    },
  })
  async failing(orderID: string, _down: boolean): Promise<string> {
    this.runs++
    return orderID
  }
}

class Scoped {
  runs = 0

  @Idempotent({
    name: 'scoped.later',
    key: (orderID: string) => orderID,
    scope: (async (orderID: string) => orderID) as unknown as (orderID: string) => string,
  })
  async later(orderID: string): Promise<string> {
    this.runs++
    return orderID
  }

  @Idempotent({
    name: 'scoped.missing',
    key: (orderID: string) => orderID,
    scope: (() => undefined) as unknown as () => string,
  })
  async missing(orderID: string): Promise<string> {
    this.runs++
    return orderID
  }
}

class Invoices {
  readonly sent: number[] = []

  @Idempotent({
    name: 'invoices.send',
    key: (message: { data: { orderID: string } }) => message.data.orderID,
    fingerprint: (message: { data: object }) => message.data,
    storeIf: error => error === undefined,
  })
  async send(message: { data: { orderID: string; amount: number }; attempt: number }): Promise<void> {
    this.sent.push(message.attempt)
    if (message.attempt === 1) {
      throw Object.assign(new Error('the mail server hung up'), { code: 'MAIL_DOWN' })
    }
  }
}

class Refunds {
  runs = 0

  @Idempotent({ name: 'refunds.charge', key: (orderID: string) => orderID })
  async charge(orderID: string, amount: number): Promise<string> {
    this.runs++
    return `refund ${orderID}:${amount}`
  }
}

describe('@Idempotent', () => {
  it('runs the body once for two calls with equal arguments, and resolves equal values', async () => {
    const app = await boot([Payments])
    const payments = app.container.get(Payments)

    const first = await payments.charge('o1', 10)
    const second = await payments.charge('o1', 10)

    expect(first).toBe('o1:10:1')
    expect(second).toBe('o1:10:1')
    expect(payments.runs).toBe(1)
  })

  it('refuses the same key with other arguments, unless the fingerprint is turned off', async () => {
    const app = await boot([Payments])
    const payments = app.container.get(Payments)

    await payments.charge('o1', 10)
    await payments.loose('o2', 10)

    expect(await codeOf(payments.charge('o1', 20))).toBe('ERR_IDEMPOTENCY_KEY_REUSED')
    expect(await payments.loose('o2', 20)).toBe('o2:10')
  })

  it('fingerprints the call with the fingerprint function it is given, not every argument', async () => {
    const app = await boot([Payments])
    const payments = app.container.get(Payments)

    expect(await payments.byAmount('o1', 10, 'first')).toBe('o1:10:first')
    expect(await payments.byAmount('o1', 10, 'second')).toBe('o1:10:first')
    expect(await codeOf(payments.byAmount('o1', 20, 'first'))).toBe('ERR_IDEMPOTENCY_KEY_REUSED')
    expect(payments.runs).toBe(1)
  })

  // A Promise scoped every caller alike, and a missing value dropped the scope: both shared one key namespace.
  it('refuses a scope function that returns a Promise or nothing, naming the operation, without running', async () => {
    const app = await boot([Scoped])
    const scoped = app.container.get(Scoped)

    await expect(scoped.later('o1')).rejects.toMatchObject({
      code: 'ERR_IDEMPOTENCY_CONFIGURATION',
      message: expect.stringContaining(
        'Cannot scope the idempotency key of "scoped.later": scope part 0 is a Promise, not a string',
      ) as string,
    })
    await expect(scoped.missing('o1')).rejects.toMatchObject({
      code: 'ERR_IDEMPOTENCY_CONFIGURATION',
      message: expect.stringContaining(
        'Cannot scope the idempotency key of "scoped.missing": scope part 0 is undefined, not a string',
      ) as string,
    })
    expect(scoped.runs).toBe(0)
  })

  it('awaits an async fingerprint: the same value replays, another is refused', async () => {
    const app = await boot([Priced])
    const priced = app.container.get(Priced)

    expect(await priced.later('o1', { amount: 5 })).toBe('o1:5')
    expect(await priced.later('o1', { amount: 5 })).toBe('o1:5')
    expect(await codeOf(priced.later('o1', { amount: 10 }))).toBe('ERR_IDEMPOTENCY_KEY_REUSED')
    expect(priced.runs).toBe(1)
  })

  // Nothing was claimed: the next call with the key runs.
  it('rejects with the error of an async fingerprint that rejects, claiming and running nothing', async () => {
    const app = await boot([Priced])
    const priced = app.container.get(Priced)

    await expect(priced.failing('o1', true)).rejects.toBe(lookupFailure)
    expect(priced.runs).toBe(0)
    expect(await priced.failing('o1', false)).toBe('o1')
  })

  it('reads a synchronous fingerprint before the caller can change the argument', async () => {
    const app = await boot([Priced])
    const priced = app.container.get(Priced)
    const order = { amount: 5 }

    const first = priced.now('o1', order)
    order.amount = 10
    await first

    expect(await codeOf(priced.now('o1', { amount: 10 }))).toBe('ERR_IDEMPOTENCY_KEY_REUSED')
  })

  it('calls a fingerprint written as a method on its options object', async () => {
    const app = await boot([Payments])
    const payments = app.container.get(Payments)

    expect(await payments.self('o1', 10)).toBe('o1:10')
    expect(await payments.self('o1', 20)).toBe('o1:10')
  })

  it('keeps two operations apart by their names, and joins two classes under one name, renamed or not', async () => {
    class First {
      @Idempotent({ key: (id: string) => id, name: 'shared' })
      async run(id: string): Promise<string> {
        return `first ${id}`
      }
    }
    class Second {
      @Idempotent({ key: (id: string) => id, name: 'shared' })
      async run(id: string): Promise<string> {
        return `second ${id}`
      }
    }
    const app = await boot([Payments, Refunds, First, Second])

    expect(await app.container.get(Payments).charge('o1', 10)).toBe('o1:10:1')
    expect(await app.container.get(Refunds).charge('o1', 10)).toBe('refund o1:10')
    expect(await app.container.get(First).run('a')).toBe('first a')
    expect(await app.container.get(Second).run('a')).toBe('first a')
  })

  it('stores a failure, so the second call rejects without running the body', async () => {
    const app = await boot([Payments])
    const payments = app.container.get(Payments)

    expect(await codeOf(payments.declined('o1'))).toBe('DECLINED')
    expect(await codeOf(payments.declined('o1'))).toBe('ERR_IDEMPOTENT_OPERATION_FAILED')
    expect(payments.runs).toBe(1)
  })

  // A queue delivers a message again after a failure, and again when its acknowledgement was lost.
  it('runs the next delivery of a message its storeIf released, and skips one already handled', async () => {
    const app = await boot([Invoices])
    const invoices = app.container.get(Invoices)
    // A message as a queue hands it over: it counts its attempts, and holds a function.
    const delivery = (attempt: number, amount = 10) => ({ data: { orderID: 'o1', amount }, attempt, ack: () => {} })

    expect(await codeOf(invoices.send(delivery(1)))).toBe('MAIL_DOWN')
    await invoices.send(delivery(2))
    await invoices.send(delivery(3))

    expect(invoices.sent).toEqual([1, 2])
    expect(await codeOf(invoices.send(delivery(4, 20)))).toBe('ERR_IDEMPOTENCY_KEY_REUSED')
  })

  it('leaves an AbortSignal argument out of the fingerprint', async () => {
    const app = await boot([Payments])
    const payments = app.container.get(Payments)

    await payments.withSignal('o1', new AbortController().signal)
    await payments.withSignal('o1', AbortSignal.timeout(60_000))

    expect(payments.runs).toBe(1)
  })

  it('hands the body the execution of its call through IdempotencyContext', async () => {
    class Reader {
      constructor(readonly context: IdempotencyContext) {}

      @Idempotent({ name: 'reader.read', key: (id: string) => id })
      async read(id: string): Promise<string | undefined> {
        void id
        return this.context.execution?.key
      }
    }
    const app = await boot([], undefined, a => a.container.bind(Reader, t => t.toSelf([IdempotencyContext])))

    expect(await app.container.get(Reader).read('order-7')).toBe('order-7')
  })

  it('refuses @Idempotent on a static method when the class is defined', () => {
    let code: string | undefined
    try {
      class Static {
        // @ts-expect-error -- @Idempotent applies to public instance methods only
        @Idempotent({ name: 'x', key: (id: string) => id })
        static async run(id: string): Promise<string> {
          return id
        }
      }
      void Static
    } catch (error) {
      code = (error as { code?: string }).code
    }

    expect(code).toBe('ERR_INVALID_DECORATOR')
  })

  it('refuses @Idempotent on a #-private method when the class is defined', () => {
    let code: string | undefined
    try {
      class Hidden {
        // @ts-expect-error -- @Idempotent applies to public instance methods only
        @Idempotent({ name: 'x', key: (id: string) => id })
        async #run(id: string): Promise<string> {
          return id
        }

        async run(id: string): Promise<string> {
          return this.#run(id)
        }
      }
      void Hidden
    } catch (error) {
      code = (error as { code?: string }).code
    }

    expect(code).toBe('ERR_INVALID_DECORATOR')
  })

  // A default taken from the class and method names changed the record key on a rename: a retry that reached the
  // renamed code during a rolling deployment ran an operation already done.
  it('refuses @Idempotent without a name when the class is defined', () => {
    let code: string | undefined
    try {
      class Unnamed {
        // @ts-expect-error -- name is required
        @Idempotent({ key: (id: string) => id })
        async run(id: string): Promise<string> {
          return id
        }
      }
      void Unnamed
    } catch (error) {
      code = (error as { code?: string }).code
    }

    expect(code).toBe('ERR_IDEMPOTENCY_CONFIGURATION')
  })

  it('refuses a key that is not a function when the class is defined', () => {
    let code: string | undefined
    try {
      class Broken {
        @Idempotent({ name: 'x', key: 'x' as never })
        async run(): Promise<string> {
          return 'x'
        }
      }
      void Broken
    } catch (error) {
      code = (error as { code?: string }).code
    }

    expect(code).toBe('ERR_IDEMPOTENCY_CONFIGURATION')
  })

  it('runs a method through the store of the instance it names, and the others through the unnamed one', async () => {
    class Orders {
      runs = 0

      @Idempotent({ name: 'orders.place', key: (orderID: string) => orderID })
      async place(orderID: string): Promise<string> {
        this.runs++
        return `${orderID}:${this.runs}`
      }

      @Idempotent({ instance: 'payments', name: 'orders.pay', key: (orderID: string) => orderID })
      async pay(orderID: string): Promise<string> {
        this.runs++
        return `${orderID}:${this.runs}`
      }
    }
    const main = new MemoryIdempotencyStore()
    const payments = new MemoryIdempotencyStore()
    const mainAcquire = vi.spyOn(main, 'acquire')
    const paymentsAcquire = vi.spyOn(payments, 'acquire')
    const app = await boot([Orders], main, app => app.install(Idempotency('payments', i => i.store(payments))))
    const orders = app.container.get(Orders)

    await orders.place('1')
    const first = await orders.pay('1')
    const second = await orders.pay('1')

    expect(mainAcquire).toHaveBeenCalledTimes(1)
    expect(paymentsAcquire).toHaveBeenCalledTimes(2)
    expect(second).toBe(first)
    expect(orders.runs).toBe(2)
  })

  it('runs an override on the instance its own @Idempotent names, and an inherited method on its base one', async () => {
    class Payments {
      runs = 0

      @Idempotent({ name: 'payments.charge', key: (orderID: string) => orderID })
      async charge(_orderID: string): Promise<number> {
        return ++this.runs
      }

      @Idempotent({ instance: 'payments', name: 'payments.refund', key: (orderID: string) => orderID })
      async refund(_orderID: string): Promise<number> {
        return ++this.runs
      }
    }
    class CardPayments extends Payments {
      @Idempotent({ instance: 'payments', name: 'payments.charge', key: (orderID: string) => orderID })
      override async charge(orderID: string): Promise<number> {
        return super.charge(orderID)
      }
    }
    const main = new MemoryIdempotencyStore()
    const payments = new MemoryIdempotencyStore()
    const mainAcquire = vi.spyOn(main, 'acquire')
    const paymentsAcquire = vi.spyOn(payments, 'acquire')
    const app = await boot([Payments, CardPayments], main, app =>
      app.install(Idempotency('payments', i => i.store(payments))),
    )

    const card = app.container.get(CardPayments)
    expect([await card.charge('1'), await card.charge('1'), await card.refund('1')]).toEqual([1, 1, 2])
    expect([mainAcquire.mock.calls.length, paymentsAcquire.mock.calls.length]).toEqual([0, 3])

    await app.container.get(Payments).charge('1')
    expect([mainAcquire.mock.calls.length, paymentsAcquire.mock.calls.length]).toEqual([1, 3])
  })

  it('takes an instance named default as the unnamed one, so the method stays protected', async () => {
    class Orders {
      runs = 0

      @Idempotent({ instance: 'default', name: 'orders.place', key: (orderID: string) => orderID })
      async place(_orderID: string): Promise<number> {
        return ++this.runs
      }
    }
    const orders = (await boot([Orders])).container.get(Orders)

    expect([await orders.place('1'), await orders.place('1')]).toEqual([1, 1])
  })

  it('runs outside the resilience order, so an inner aspect that calls twice shares one lease', async () => {
    class Twice implements MethodAspect {
      async around(jp: JoinPoint): Promise<unknown> {
        await jp.proceed(...jp.args)
        return jp.proceed(...jp.args)
      }
    }
    const store = new MemoryIdempotencyStore()
    const acquire = vi.spyOn(store, 'acquire')
    const app = await boot([Payments], store, a =>
      a.container.aspect(Twice, s => s.toSelf().pointcuts($aop.annotatedWith(Idempotent)).order(0)),
    )
    const payments = app.container.get(Payments)

    await payments.charge('o1', 10)

    expect(acquire).toHaveBeenCalledTimes(1)
    expect(payments.runs).toBe(2)
  })

  it('gives every attempt of one call the same key hash, and another caller a different one', async () => {
    class RetryOnce implements MethodAspect {
      async around(jp: JoinPoint): Promise<unknown> {
        try {
          return await jp.proceed(...jp.args)
        } catch {
          await new Promise(resolve => setImmediate(resolve))
          return jp.proceed(...jp.args)
        }
      }
    }
    class Charges {
      readonly sent: (string | undefined)[] = []
      constructor(readonly context: IdempotencyContext) {}

      @Idempotent({
        name: 'charges.charge',
        key: (orderID: string, _merchant: string) => orderID,
        scope: (_orderID: string, merchant: string) => merchant,
      })
      async charge(orderID: string, _merchant: string): Promise<string> {
        await Promise.resolve()
        this.sent.push(this.context.execution?.keyHash)
        if (this.sent.length % 2 === 1) {
          throw new Error('provider down')
        }

        return orderID
      }
    }
    const app = await boot([], undefined, a => {
      a.container.bind(Charges, t => t.toSelf([IdempotencyContext]))
      a.container.aspect(RetryOnce, s => s.toSelf().pointcuts($aop.annotatedWith(Idempotent)).order(0))
    })
    const charges = app.container.get(Charges)

    await charges.charge('o1', 'm1')
    await charges.charge('o1', 'm2')

    const [first, retried, other, otherRetried] = charges.sent
    expect(charges.sent).toHaveLength(4)
    expect(first).toMatch(/^[0-9a-f]{64}$/)
    expect(retried).toBe(first)
    expect(other).toMatch(/^[0-9a-f]{64}$/)
    expect(otherRetried).toBe(other)
    expect(other).not.toBe(first)
  })

  it('holds the key of a method on the lock settings it sets', async () => {
    const gate = Promise.withResolvers<void>()
    class Reports {
      runs = 0

      @Idempotent({
        name: 'reports.create',
        key: (id: string) => id,
        lockTTL: 1 * Minute,
        maxLockHold: 1 * Minute,
        retryAfter: 30 * Second,
      })
      async create(id: string): Promise<string> {
        if (++this.runs === 1) {
          await gate.promise
        }

        return id
      }
    }
    const app = await boot([Reports])
    const reports = app.container.get(Reports)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    const outcome = () => reports.create('1').catch((error: unknown) => error)

    const first = outcome()
    const atOnce = await outcome()
    // No longer renewed after a minute, the lease lasts the method's own lockTTL from its last renewal.
    await vi.advanceTimersByTimeAsync(90 * Second)
    const leased = await outcome()
    await vi.advanceTimersByTimeAsync(30 * Second)
    const lapsed = await outcome()
    gate.resolve()
    await first

    expect(atOnce).toBeInstanceOf(ErrIdempotencyInFlight)
    expect((atOnce as ErrIdempotencyInFlight).retryAfter).toBe(30 * Second)
    expect(leased).toBeInstanceOf(ErrIdempotencyInFlight)
    expect(lapsed).toBe('1')
    expect(reports.runs).toBe(2)
  })

  it('rejects a call to a method whose lock settings cannot work, and does not run it', async () => {
    class Reports {
      runs = 0

      @Idempotent({ name: 'reports.create', key: (id: string) => id, lockTTL: 15 * Second })
      async create(id: string): Promise<string> {
        this.runs++
        return id
      }
    }
    const app = await boot([Reports])
    const reports = app.container.get(Reports)

    expect(await codeOf(reports.create('1'))).toBe('ERR_IDEMPOTENCY_CONFIGURATION')
    expect(reports.runs).toBe(0)
  })
})

// The container cannot name the class of an instance a function or a value supplies: left unwoven, a retried payment is
// charged twice.
describe('@Idempotent on an instance the container did not build', () => {
  const kPayments = token<Payments>('test:supplied-payments')
  const ways: Array<[string, (t: BindingSpec<Payments>) => unknown]> = [
    ['toFunction', t => t.toFunction(() => new Payments())],
    ['toFactory', t => t.toFactory(() => new Payments())],
    ['toValue', t => t.toValue(new Payments())],
    ['toAsyncFactory', t => t.toAsyncFactory(async () => new Payments())],
  ]

  it.each(ways)('runs the body once for a class bound under itself or under a token with %s', async (_way, supply) => {
    for (const key of [Payments, kPayments]) {
      const app = await boot([], undefined, a => a.container.bind(key, supply as never))
      const payments = app.container.get<Payments>(key)

      expect([await payments.charge('o1', 10), await payments.charge('o1', 10)]).toEqual(['o1:10:1', 'o1:10:1'])
      expect(payments.runs).toBe(1)
    }
  })

  // The store waits for a pool that resolves after the payments: start-up must neither fail nor leave them bare.
  it('runs the body once when the store needs an async binding that resolves later', async () => {
    const kPool = token<MemoryIdempotencyStore>('test:pool')
    const app = createApplication({ container: new CaffeineIoC({ decorators: false }) }).install(
      Idempotency(i => i.store(IdempotencyStore)),
    )
    app.container.bind(kPayments, t => t.toAsyncFactory(async () => new Payments()))
    app.container.bind(kPool, t => t.toAsyncFactory(async () => new MemoryIdempotencyStore()))
    app.container.bind(IdempotencyStore, t => t.toFunction(pool => pool, [kPool]))
    opened.push(app)
    await app.bootstrap()
    const payments = app.container.get(kPayments)

    await payments.charge('o1', 10)
    await payments.charge('o1', 10)

    expect(payments.runs).toBe(1)
  })
})

describe('@Idempotent at start-up', () => {
  // Left unwoven, the method would run every retry unprotected.
  it('refuses to start when an @Idempotent method names an instance that is not installed', async () => {
    class Payments {
      @Idempotent({ instance: 'ghost', name: 'payments.charge', key: (orderID: string) => orderID })
      async charge(orderID: string): Promise<string> {
        return orderID
      }
    }
    const app = createApplication({ container: new CaffeineIoC({ decorators: false }) }).install(
      Idempotency(i => i.store(new MemoryIdempotencyStore())),
    )
    app.container.bind(Payments, t => t.toSelf())
    opened.push(app)

    await expect(app.bootstrap()).rejects.toBeInstanceOf(ErrIdempotencyConfiguration)
  })

  it('refuses to start when a method without an instance has only named installs beside it', async () => {
    class Payments {
      @Idempotent({ name: 'payments.charge', key: (orderID: string) => orderID })
      async charge(orderID: string): Promise<string> {
        return orderID
      }
    }
    const app = createApplication({ container: new CaffeineIoC({ decorators: false }) }).install(
      Idempotency('payments', i => i.store(new MemoryIdempotencyStore())),
    )
    app.container.bind(Payments, t => t.toSelf())
    opened.push(app)

    await expect(app.bootstrap()).rejects.toBeInstanceOf(ErrIdempotencyConfiguration)
  })

  it('refuses to start for a method a class inherits, whatever key and lifetime it is bound with', async () => {
    abstract class Gateway {
      @Idempotent({ instance: 'ghost', name: 'payments.charge', key: (orderID: string) => orderID })
      async charge(orderID: string): Promise<string> {
        return orderID
      }
    }
    class Payments extends Gateway {}
    const kPayments = token<Payments>('test:payments')
    const binds: Array<(app: Application) => void> = [
      app => app.container.bind(kPayments, t => t.toClass(Payments)),
      app => app.container.bind(Payments, t => t.toSelf().lifetime(Scopes.TRANSIENT)),
      app => app.container.bind(Payments, t => t.toFunction(() => new Payments())),
      app => app.container.bind(kPayments, t => t.toFunction(() => new Payments())),
    ]

    for (const bind of binds) {
      const app = createApplication({ container: new CaffeineIoC({ decorators: false }) })
        .install(Idempotency(i => i.store(new MemoryIdempotencyStore())))
        .install(Idempotency('payments', i => i.store(new MemoryIdempotencyStore())))
      bind(app)
      opened.push(app)

      await expect(app.bootstrap()).rejects.toBeInstanceOf(ErrIdempotencyConfiguration)
    }
  })

  // The container runs `onBootstrap` hooks as it initializes: a check after that would come one unprotected run late.
  it('refuses a method whose instance is not installed before any component can call it', async () => {
    let runs = 0
    class Outbox {
      async onBootstrap(): Promise<void> {
        await this.flush('1')
      }

      @Idempotent({ instance: 'ghost', name: 'outbox.flush', key: (id: string) => id })
      async flush(_id: string): Promise<void> {
        runs++
      }
    }
    const app = createApplication({ container: new CaffeineIoC({ decorators: false }) }).install(
      Idempotency(i => i.store(new MemoryIdempotencyStore())),
    )
    app.container.bind(Outbox, t => t.toSelf().lifetime(Scopes.SINGLETON))
    opened.push(app)

    await expect(app.bootstrap()).rejects.toBeInstanceOf(ErrIdempotencyConfiguration)
    expect(runs).toBe(0)
  })

  // A service bound by hand weaves nothing: the method would run every retry unprotected.
  it('refuses a method whose instance has a service bound by hand and no install', async () => {
    class Payments {
      @Idempotent({ name: 'payments.charge', key: (orderID: string) => orderID })
      async charge(orderID: string): Promise<string> {
        return orderID
      }
    }
    const app = createApplication({ container: new CaffeineIoC({ decorators: false }) }).install(
      Idempotency('payments', i => i.store(new MemoryIdempotencyStore())),
    )
    app.container.bind(IdempotencyService, t => t.toValue(new IdempotencyService(new MemoryIdempotencyStore())))
    app.container.bind(Payments, t => t.toSelf())
    opened.push(app)

    await expect(app.bootstrap()).rejects.toBeInstanceOf(ErrIdempotencyConfiguration)
  })

  it('starts when a test double is bound in place of the service of an installed instance', async () => {
    class Payments {
      @Idempotent({ instance: 'payments', name: 'payments.charge', key: (orderID: string) => orderID })
      async charge(orderID: string): Promise<string> {
        return orderID
      }
    }
    const double = { run: async () => ({ value: 'from the double', replayed: false }) } as unknown as IdempotencyService
    const key = IIdempotencyService('payments')
    const container = new CaffeineIoC({ decorators: false })
    container.overrides(ops => {
      ops.unbind(key)
      ops.bind(key, t => t.toValue(double))
    })
    const app = createApplication({ container }).install(
      Idempotency('payments', i => i.store(new MemoryIdempotencyStore())),
    )
    app.container.bind(Payments, t => t.toSelf())
    opened.push(app)
    await app.bootstrap()

    expect(await app.container.get(Payments).charge('1')).toBe('from the double')
  })
})
