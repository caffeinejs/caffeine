import { createApplication, type Application } from '@caffeinejs/application'
import { $aop, CaffeineIoC, type JoinPoint, type MethodAspect } from '@caffeinejs/di'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { IdempotencyContext } from '../context.js'
import { Idempotency } from '../feature.js'
import { MemoryIdempotencyStore } from '../store/memory/memory.js'
import { rejects, unhandledDuring } from '../unhandled.testkit.js'
import { Idempotent } from './aop.js'

const opened: Application[] = []

afterEach(async () => {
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

  @Idempotent({
    name: 'scoped.rejectingKey',
    key: (_orderID: string) => rejects<string>(),
    scope: (() => undefined) as unknown as () => string,
  })
  async rejectingKey(orderID: string): Promise<string> {
    this.runs++
    return orderID
  }

  @Idempotent({
    name: 'scoped.rejectingParts',
    key: (orderID: string) => orderID,
    scope: () => [rejects<string>(), rejects<string>()],
  })
  async rejectingParts(orderID: string): Promise<string> {
    this.runs++
    return orderID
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

  for (const [label, call] of [
    ['a rejecting key comes with a refused scope', (scoped: Scoped) => scoped.rejectingKey('o1')],
    ['two parts of the scope reject', (scoped: Scoped) => scoped.rejectingParts('o1')],
  ] as const) {
    it(`leaves no rejection unhandled when ${label}`, async () => {
      const app = await boot([Scoped])
      const scoped = app.container.get(Scoped)
      let refused: string | undefined

      const unhandled = await unhandledDuring(async () => {
        refused = await codeOf(call(scoped))
      })

      expect(refused).toBe('ERR_IDEMPOTENCY_CONFIGURATION')
      expect(scoped.runs).toBe(0)
      expect(unhandled).toEqual([])
    })
  }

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
})
