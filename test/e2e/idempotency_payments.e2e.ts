import { randomBytes, randomUUID } from 'node:crypto'
import { connect } from 'node:net'

import { createApplication, type Application } from '@caffeinejs/application'
import { $t } from '@caffeinejs/application/schema'
import { CaffeineIoC } from '@caffeinejs/di'
import { Router, version, type IContext } from '@caffeinejs/http'
import { Idempotency } from '@caffeinejs/idempotency'
import { Idempotent } from '@caffeinejs/idempotency/aop'
import { HTTPIdempotencyContext, idempotency } from '@caffeinejs/idempotency/http'
import { EncryptedIdempotencyStore } from '@caffeinejs/idempotency/store/encrypted'
import { PostgresIdempotencyStore } from '@caffeinejs/idempotency/store/postgres'
import { Resilience, Retry } from '@caffeinejs/resilience/aop'
import { Millisecond, Second, type Duration } from '@caffeinejs/std/duration'
import type pg from 'pg'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { startApp, type RunningApp } from './internal/app.js'
import { startPaymentProvider, type PaymentProvider } from './internal/payment_provider.js'
import { newPool, POSTGRES_URL, reachable, tableName } from './internal/postgres/index.js'
import { required } from './internal/strict.js'

// A payments API on a real socket, its idempotency records and its payments in one PostgreSQL. The handler charges
// the provider under a key of its own per run, so `provider.ledger.size` is how many times the handler charged. The
// reference flow instead charges under a key derived from the request's, reconciled before every charge: the payment
// flow an application should copy.

const up = required('postgres', await reachable(POSTGRES_URL))

function latch(): { promise: Promise<void>; open(): void } {
  let open!: () => void
  const promise = new Promise<void>(resolve => {
    open = resolve
  })
  return { promise, open }
}

/** What the handler does beyond charging and writing the payment. */
interface Behavior {
  /** Awaited once the payment is written, before the handler answers. */
  hold?: () => Promise<void>
  /** Called once the payment is written. */
  written?: () => void
  /** Throws after the provider charged, before the payment is written. */
  failAfterCharge?: boolean
  /** Writes the payment and completes the record in one transaction; `fail` throws after the completion. */
  transactional?: 'commit' | 'fail'
  /** Called with the code the transactional completion rejected with. */
  refused?: (code: string | undefined) => void
  timeout?: Duration
  /**
   * Charges under a stable key, the JSON tuple of the merchant and the key the plugin claimed, and looks the charge up
   * first: an attempt the provider already charged is reused, never charged again.
   */
  reference?: boolean
  /** The payment row the handler completes with and answers also carries a private field. */
  secret?: boolean
  /** Awaited between the transactional completion and `COMMIT`, while the record row is locked. */
  afterComplete?: (key: string, client: pg.PoolClient) => Promise<void>
  /** Called once the handler's transaction ended, committed or rolled back. */
  settled?: () => void
}

interface Options {
  behavior?: Behavior
  lockTTL?: Duration
  ttl?: Duration
  shutdownTimeout?: Duration
  encryption?: string
  /** The pool the store and the handler use in place of the shared one. */
  pool?: pg.Pool
  /** An application onError hook. */
  onError?: () => Promise<void>
  storeIf?: (ctx: IContext) => boolean
  /** Gives the route a 201 schema of `{ id, merchant, amount }`. */
  schema?: boolean
  /** One route per API version, selected by `Accept-Version`. */
  versions?: readonly string[]
}

interface Payment {
  id: string
  merchant: string
  amount: number
}

describe.skipIf(!up)('idempotent payments on PostgreSQL', { timeout: 60_000 }, () => {
  let pool: pg.Pool
  let provider: PaymentProvider
  let records: string
  let payments: string
  const running: RunningApp[] = []
  const runs = { count: 0 }

  beforeAll(async () => {
    pool = newPool()
    provider = await startPaymentProvider()
  })

  afterAll(async () => {
    await provider.close()
    await pool.end()
  })

  beforeEach(async () => {
    runs.count = 0
    records = tableName()
    payments = tableName()
    for (const statement of PostgresIdempotencyStore.schema(records)) {
      await pool.query(statement)
    }
    await pool.query(
      `CREATE TABLE ${payments} (id text PRIMARY KEY, merchant text NOT NULL, amount integer NOT NULL, idempotency_key text NOT NULL, UNIQUE (merchant, idempotency_key))`,
    )
  })

  afterEach(async () => {
    for (const app of running.splice(0)) {
      await app.close().catch(() => undefined)
    }
    await pool.query(`DROP TABLE IF EXISTS ${records}`)
    await pool.query(`DROP FUNCTION IF EXISTS ${records}_visible()`)
    await pool.query(`DROP TABLE IF EXISTS ${payments}`)
  })

  async function charge(amount: number, key: string = randomUUID()): Promise<void> {
    const response = await fetch(`http://127.0.0.1:${provider.port}/charges`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'idempotency-key': key },
      body: JSON.stringify({ amount, card: '4242' }),
    })
    await response.arrayBuffer()
    if (!response.ok) {
      throw new Error(`Cannot charge: the provider answered ${response.status}`)
    }
  }

  // The provider knows what it charged under the key: a retry after an unknown outcome looks first, and charges only
  // when nothing was charged.
  async function chargeOnce(amount: number, key: string): Promise<void> {
    const found = await fetch(`http://127.0.0.1:${provider.port}/charges/${encodeURIComponent(key)}`)
    await found.arrayBuffer()
    if (found.ok) {
      return
    }
    if (found.status !== 404) {
      throw new Error(`Cannot look the charge up: the provider answered ${found.status}`)
    }
    await charge(amount, key)
  }

  async function write(client: pg.Pool | pg.PoolClient, merchant: string, key: string, amount: number) {
    await client.query(
      `INSERT INTO ${payments} (id, merchant, amount, idempotency_key) VALUES ($1, $2, $3, $4) ON CONFLICT (merchant, idempotency_key) DO NOTHING`,
      [randomUUID(), merchant, amount, key],
    )
    const row = await client.query<Payment>(
      `SELECT id, merchant, amount FROM ${payments} WHERE merchant = $1 AND idempotency_key = $2`,
      [merchant, key],
    )
    return row.rows[0]!
  }

  async function start(options: Options = {}): Promise<RunningApp> {
    const behavior = options.behavior ?? {}
    const db = options.pool ?? pool
    const handler = async (ctx: IContext, deps: { readonly idempotency: HTTPIdempotencyContext }) => {
      const execution = deps.idempotency.execution!
      runs.count++
      const merchant = ctx.req.header('x-merchant')!
      const key = ctx.req.header('idempotency-key')!
      const { amount } = ctx.req.body() as { amount: number }
      // The key the plugin claimed, as it read it, beside the merchant: one tuple, never two strings run together.
      await (behavior.reference ? chargeOnce(amount, JSON.stringify([merchant, execution.key])) : charge(amount))
      if (behavior.failAfterCharge) {
        throw new Error('Cannot record the payment: the ledger write failed after the charge')
      }

      if (behavior.transactional === undefined) {
        const payment = await write(db, merchant, key, amount)
        behavior.written?.()
        await behavior.hold?.()
        return payment
      }

      const client = await db.connect()
      try {
        await client.query('BEGIN')
        const written = await write(client, merchant, key, amount)
        const payment = behavior.secret ? { ...written, secret: 'card on file' } : written
        await behavior.hold?.()
        try {
          await execution.complete(payment, { transaction: client, status: 201 })
        } catch (error) {
          behavior.refused?.((error as { code?: string }).code)
          throw error
        }
        await behavior.afterComplete?.(key, client)
        if (behavior.transactional === 'fail') {
          throw new Error('Cannot answer: the receipt could not be rendered')
        }
        await client.query('COMMIT')
        return payment
      } catch (error) {
        await client.query('ROLLBACK')
        throw error
      } finally {
        client.release()
        behavior.settled?.()
      }
    }

    const routers = (options.versions ?? [undefined]).map((v, at) => {
      const router = v === undefined ? new Router('') : new Router('').name(`PaymentsV${at}`).config(version(v))
      const route = router
        .post('/payments')
        .status(201)
        .config({ idempotency: {} })
        .inject({ idempotency: HTTPIdempotencyContext })
      if (options.schema) {
        route.schema({
          response: { 201: $t.Object({ id: $t.String(), merchant: $t.String(), amount: $t.Number() }) },
        })
      }
      if (behavior.timeout !== undefined) {
        route.timeout(behavior.timeout)
      }
      route.handler(handler)
      return router
    })

    const app = await startApp(a => {
      a.install(
        Idempotency(i => {
          const store = new PostgresIdempotencyStore(db, { table: records })
          i.store(options.encryption === undefined ? store : new EncryptedIdempotencyStore(store, [options.encryption]))
          if (options.lockTTL !== undefined) {
            i.lockTTL(options.lockTTL).storeTimeout(options.lockTTL / 4)
          }
          if (options.ttl !== undefined) {
            i.ttl(options.ttl)
          }
        }),
      )
      if (options.shutdownTimeout !== undefined) {
        a.shutdown(s => s.shutdownTimeout(options.shutdownTimeout!))
      }
      if (options.onError !== undefined) {
        a.onError(options.onError)
      }
      a.use(
        idempotency(i => {
          i.scope(ctx => ctx.req.header('x-merchant'))
          if (options.storeIf !== undefined) {
            i.storeIf(options.storeIf)
          }
        }),
      )
      a.mount(...routers)
    })
    running.push(app)
    return app
  }

  function pay(
    app: RunningApp,
    key: string,
    body: object = { amount: 1000 },
    merchant = 'm1',
    acceptVersion?: string,
  ): Promise<Response> {
    return fetch(`${app.origin}/payments`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'idempotency-key': key,
        'x-merchant': merchant,
        ...(acceptVersion === undefined ? {} : { 'accept-version': acceptVersion }),
      },
      body: JSON.stringify(body),
    })
  }

  async function count(): Promise<number> {
    return (await pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${payments}`)).rows[0]!.n
  }

  async function within<T>(budget: Duration, attempt: () => Promise<T | undefined>): Promise<T> {
    const deadline = performance.now() + budget
    for (;;) {
      const found = await attempt()
      if (found !== undefined) {
        return found
      }
      if (performance.now() > deadline) {
        throw new Error(`Nothing settled within ${budget}ms`)
      }
      await new Promise(resolve => setTimeout(resolve, 50))
    }
  }

  it('retry after success: one payment, one charge, and a byte-equal replay', async () => {
    const app = await start()
    const charges = provider.ledger.size

    const first = await pay(app, 'retry-1')
    const firstBody = await first.text()
    const second = await pay(app, 'retry-1')

    expect(first.status).toBe(201)
    expect(second.status).toBe(201)
    expect(await second.text()).toBe(firstBody)
    expect(second.headers.get('idempotent-replayed')).toBe('true')
    expect(await count()).toBe(1)
    expect(provider.ledger.size - charges).toBe(1)
  })

  it('lost response: the client hangs up, and its retry receives the stored 201', async () => {
    const written = latch()
    const app = await start({ behavior: { written: () => written.open() } })
    const charges = provider.ledger.size
    const body = JSON.stringify({ amount: 1000 })
    const socket = connect(Number(new URL(app.origin).port), '127.0.0.1')
    socket.on('error', () => undefined)
    socket.write(
      `POST /payments HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nIdempotency-Key: lost-1\r\nX-Merchant: m1\r\n\r\n${body}`,
    )
    await written.promise
    socket.destroy()

    await within(10 * Second, async () => {
      const stored = await pool.query(`SELECT 1 FROM ${records} WHERE outcome IS NOT NULL`)
      return stored.rows.length === 1 ? true : undefined
    })
    const retry = await pay(app, 'lost-1')

    expect(retry.status).toBe(201)
    expect(retry.headers.get('idempotent-replayed')).toBe('true')
    expect(await count()).toBe(1)
    expect(provider.ledger.size - charges).toBe(1)
  })

  it('double click: 32 simultaneous requests charge once, one 201 and 31 answered 409', async () => {
    const refused = latch()
    const app = await start({ behavior: { hold: () => refused.promise } })
    const charges = provider.ledger.size
    let conflicts = 0

    const responses = await Promise.all(
      Array.from({ length: 32 }, () =>
        pay(app, 'click-1').then(response => {
          if (response.status === 409 && ++conflicts === 31) {
            refused.open()
          }
          return response
        }),
      ),
    )
    const later = await pay(app, 'click-1')

    expect(responses.filter(r => r.status === 201)).toHaveLength(1)
    const rejected = responses.filter(r => r.status === 409)
    expect(rejected).toHaveLength(31)
    expect(rejected.every(r => r.headers.get('retry-after') === '1')).toBe(true)
    expect(later.status).toBe(201)
    expect(later.headers.get('idempotent-replayed')).toBe('true')
    expect(await count()).toBe(1)
    expect(provider.ledger.size - charges).toBe(1)
  })

  it('key reuse with another amount: 422, and still one payment', async () => {
    const app = await start()

    await pay(app, 'reuse-1', { amount: 1000 })
    const reused = await pay(app, 'reuse-1', { amount: 9999 })

    expect(reused.status).toBe(422)
    expect(((await reused.json()) as { code: string }).code).toBe('ERR_HTTP_IDEMPOTENCY_KEY_REUSED')
    expect(await count()).toBe(1)
  })

  it('two merchants, one key: two payments and two charges', async () => {
    const app = await start()
    const charges = provider.ledger.size

    await pay(app, 'shared-1', { amount: 1000 }, 'm1')
    await pay(app, 'shared-1', { amount: 1000 }, 'm2')

    expect(await count()).toBe(2)
    expect(provider.ledger.size - charges).toBe(2)
  })

  it('failure after the charge: the 500 is replayed and the provider charged once', async () => {
    const app = await start({ behavior: { failAfterCharge: true } })
    const charges = provider.ledger.size

    const first = await pay(app, 'fail-1')
    const retry = await pay(app, 'fail-1')

    expect(first.status).toBe(500)
    expect(retry.status).toBe(500)
    expect(retry.headers.get('idempotent-replayed')).toBe('true')
    expect(provider.ledger.size - charges).toBe(1)
  })

  it('two instances: a duplicate at the second waits out the first, then replays it', async () => {
    const started = latch()
    const release = latch()
    const first = await start({
      behavior: {
        written: () => started.open(),
        hold: () => release.promise,
      },
    })
    const second = await start()
    const charges = provider.ledger.size

    const original = pay(first, 'two-1')
    await started.promise
    const duplicate = await pay(second, 'two-1')
    release.open()
    const answered = await original
    const replay = await pay(second, 'two-1')

    expect(duplicate.status).toBe(409)
    expect(answered.status).toBe(201)
    expect(replay.status).toBe(201)
    expect(replay.headers.get('idempotent-replayed')).toBe('true')
    expect(await count()).toBe(1)
    expect(provider.ledger.size - charges).toBe(1)
  })

  it('crashed instance: its lease lapses, the retry runs again, and the unique key keeps one payment', async () => {
    const written = latch()
    const first = await start({
      lockTTL: 1 * Second,
      shutdownTimeout: 100 * Millisecond,
      behavior: { written: () => written.open(), hold: () => new Promise<never>(() => undefined) },
    })
    const second = await start({ lockTTL: 1 * Second })
    const charges = provider.ledger.size

    void pay(first, 'crash-1').catch(() => undefined)
    await written.promise
    const closed = await first.close().then(
      () => undefined,
      (error: unknown) => error,
    )
    running.splice(running.indexOf(first), 1)
    const retried = await within(10 * Second, async () => {
      const response = await pay(second, 'crash-1')
      return response.status === 409 ? undefined : response
    })

    expect(closed).toBeInstanceOf(AggregateError)
    expect(((closed as AggregateError).errors[0] as Error).name).toBe('ErrShutdownTimeout')
    expect(retried.status).toBe(201)
    expect(retried.headers.get('idempotent-replayed')).toBe(null)
    expect(runs.count).toBe(2)
    // The documented window without a transaction: the provider charged twice, and the unique key kept one payment.
    expect(provider.ledger.size - charges).toBe(2)
    expect(await count()).toBe(1)
  })

  // Once the handler's transactional complete succeeds, its transaction decides: a rollback stores nothing, so the
  // retry is refused while the lease lives and runs again once it lapses.
  it('transactional completion: a commit replays the payment, a rollback runs the retry again and leaves no payment', async () => {
    const committed = await start({ behavior: { transactional: 'commit' } })
    const first = await pay(committed, 'tx-1')
    const firstBody = await first.json()
    const retry = await pay(committed, 'tx-1')

    expect(first.status).toBe(201)
    expect(retry.status).toBe(201)
    expect(await retry.json()).toEqual(firstBody)
    expect(await count()).toBe(1)

    const failing = await start({ lockTTL: 1 * Second, behavior: { transactional: 'fail' } })
    const failed = await pay(failing, 'tx-2')
    const refused = await pay(failing, 'tx-2')
    const ranAgain = await within(10 * Second, async () => {
      const response = await pay(failing, 'tx-2')
      return response.status === 409 ? undefined : response
    })

    expect(failed.status).toBe(500)
    expect(refused.status).toBe(409)
    expect(ranAgain.status).toBe(500)
    expect(ranAgain.headers.get('idempotent-replayed')).toBe(null)
    expect(await count()).toBe(1)
  })

  it('timed-out handler: the 503 is replayed, and its late completion is refused and rolled back', async () => {
    const answered = latch()
    const refusedWith = latch()
    let refused: string | undefined
    const app = await start({
      behavior: {
        transactional: 'commit',
        timeout: 300 * Millisecond,
        hold: () => answered.promise,
        refused: code => {
          refused = code
          refusedWith.open()
        },
      },
    })

    const first = await pay(app, 'late-1')
    const retry = await pay(app, 'late-1')
    answered.open()
    await refusedWith.promise

    expect(first.status).toBe(503)
    expect(retry.status).toBe(503)
    expect(retry.headers.get('idempotent-replayed')).toBe('true')
    expect(refused).toBe('ERR_IDEMPOTENCY_LEASE_LOST')
    expect(runs.count).toBe(1)
    await within(10 * Second, async () => ((await count()) === 0 ? true : undefined))
  })

  // The timeout marks the request expired, then awaits its onError hooks before the 503 goes out. A handler that
  // resumed in between committed its payment while its caller was told 503, and the retry received the 201.
  it('timed-out handler: refused while the 503 waits on an onError hook, and its transaction rolled back', async () => {
    const hookEntered = latch()
    const hookHeld = latch()
    const ended = latch()
    let refused: string | undefined
    const app = await start({
      onError: async () => {
        hookEntered.open()
        await hookHeld.promise
      },
      behavior: {
        transactional: 'commit',
        timeout: 300 * Millisecond,
        hold: () => hookEntered.promise,
        refused: code => {
          refused = code
        },
        settled: () => ended.open(),
      },
    })
    const charges = provider.ledger.size

    const pending = pay(app, 'late-2')
    await ended.promise
    hookHeld.open()
    const first = await pending
    const retry = await pay(app, 'late-2')

    expect(refused).toBe('ERR_IDEMPOTENCY_LEASE_LOST')
    expect(first.status).toBe(503)
    expect(retry.status).toBe(503)
    expect(retry.headers.get('idempotent-replayed')).toBe('true')
    expect(await count()).toBe(0)
    expect(runs.count).toBe(1)
    expect(provider.ledger.size - charges).toBe(1)
  })

  // The reference flow: the provider key is derived from the request's, and looked up before every charge. An
  // instance that dies after the provider accepted leaves one charge, and the retry ends with one payment and a receipt.
  it('reference flow: an instance that dies after the provider charged, then a retry, charge once', async () => {
    const first = await start({
      lockTTL: 1 * Second,
      shutdownTimeout: 100 * Millisecond,
      behavior: { reference: true, transactional: 'commit' },
    })
    const second = await start({ lockTTL: 1 * Second, behavior: { reference: true, transactional: 'commit' } })
    const charges = provider.ledger.size
    // The provider charges the first attempt and never answers it: the instance dies not knowing.
    provider.fault({ kind: 'chargeThenHang' })

    void pay(first, 'ref-1').catch(() => undefined)
    await provider.charged(charges + 1)
    await first.close().catch(() => undefined)
    running.splice(running.indexOf(first), 1)
    const retried = await within(10 * Second, async () => {
      const response = await pay(second, 'ref-1')
      return response.status === 409 ? undefined : response
    })
    const receipt = await retried.text()
    const again = await pay(second, 'ref-1')

    expect(retried.status).toBe(201)
    expect(retried.headers.get('idempotent-replayed')).toBe(null)
    expect(again.headers.get('idempotent-replayed')).toBe('true')
    expect(await again.text()).toBe(receipt)
    expect(provider.ledger.size - charges).toBe(1)
    expect(await count()).toBe(1)
    // The retry looked the charge up and reused it: the provider was asked to charge once.
    expect(provider.requests.get(JSON.stringify(['m1', 'ref-1']))).toBe(1)
  })

  it('reference flow: an instance that dies after the charge, before its commit, then a retry, charge once', async () => {
    const charged = latch()
    const crashed = latch()
    const first = await start({
      lockTTL: 1 * Second,
      shutdownTimeout: 100 * Millisecond,
      behavior: {
        reference: true,
        transactional: 'commit',
        // Held until the instance is gone, then its transaction rolls back, as a connection that died would.
        hold: async () => {
          charged.open()
          await crashed.promise
          throw new Error('Cannot commit: the instance is gone')
        },
      },
    })
    const second = await start({ lockTTL: 1 * Second, behavior: { reference: true, transactional: 'commit' } })
    const charges = provider.ledger.size

    void pay(first, 'ref-2').catch(() => undefined)
    await charged.promise
    await first.close().catch(() => undefined)
    running.splice(running.indexOf(first), 1)
    crashed.open()
    const retried = await within(10 * Second, async () => {
      const response = await pay(second, 'ref-2')
      return response.status === 409 ? undefined : response
    })
    const receipt = await retried.text()
    const again = await pay(second, 'ref-2')

    expect(retried.status).toBe(201)
    expect(retried.headers.get('idempotent-replayed')).toBe(null)
    expect(await again.text()).toBe(receipt)
    expect(provider.ledger.size - charges).toBe(1)
    expect(await count()).toBe(1)
    expect(provider.requests.get(JSON.stringify(['m1', 'ref-2']))).toBe(1)
  })

  // A retry policy inside the one lease runs the method again before any outcome is stored: the provider key it
  // charges under is the call's own, so every attempt reaches the same charge.
  it('reference flow: a retry policy inside @Idempotent reaches the provider twice and charges once', async () => {
    class ProviderCharges {
      @Idempotent({ name: 'payments.charge', key: (key: string) => key })
      @Retry('charge')
      async charge(key: string, amount: number): Promise<string> {
        const response = await fetch(`http://127.0.0.1:${provider.port}/charges`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'idempotency-key': key },
          body: JSON.stringify({ amount, card: '4242' }),
          signal: AbortSignal.timeout(Math.ceil(100 * Millisecond)),
        })
        return ((await response.json()) as { chargeId: string }).chargeId
      }
    }
    const app = createApplication({ container: new CaffeineIoC({ decorators: false }) })
      .install(Idempotency(b => b.store(new PostgresIdempotencyStore(pool, { table: records }))))
      .install(Resilience(r => r.preset('charge', p => p.retry({ maxAttempts: 3, backoff: 400 * Millisecond }))))
    app.container.bind(ProviderCharges, t => t.toSelf())
    await app.bootstrap()
    const charges = provider.ledger.size
    const key = `inner-${randomUUID()}`
    // Charged at once, answered after the client gave up: the first attempt ends not knowing.
    provider.fault({ kind: 'chargeThenDelay', delay: 300 })

    try {
      const chargeID = await app.container.get(ProviderCharges).charge(key, 1000)

      expect(chargeID).toBe(provider.ledger.get(key)!.chargeId)
      expect(provider.ledger.size - charges).toBe(1)
      expect(provider.requests.get(key)).toBe(2)
    } finally {
      await app.close()
    }
  })

  it('response schema: the transactional receipt goes out and replays without the private field', async () => {
    const app = await start({ schema: true, behavior: { transactional: 'commit', secret: true } })

    const first = await pay(app, 'schema-1')
    const firstBody = await first.text()
    const retry = await pay(app, 'schema-1')
    const retryBody = await retry.text()

    expect(first.status).toBe(201)
    expect(retry.headers.get('idempotent-replayed')).toBe('true')
    expect(retryBody).toBe(firstBody)
    expect(firstBody.includes('secret')).toBe(false)
    expect(Object.keys(JSON.parse(firstBody) as object).toSorted()).toEqual(['amount', 'id', 'merchant'])
  })

  it('two API versions of the route: the same key and body on the second version is refused 422', async () => {
    const app = await start({ versions: ['1.0.0', '2.0.0'] })
    const charges = provider.ledger.size

    const first = await pay(app, 'version-1', { amount: 1000 }, 'm1', '1.x')
    const other = await pay(app, 'version-1', { amount: 1000 }, 'm1', '2.x')

    expect(first.status).toBe(201)
    expect(other.status).toBe(422)
    expect(provider.ledger.size - charges).toBe(1)
  })

  // A duplicate waited on the row lock of a payment transaction still open, holding a connection after its caller
  // had given up: duplicates of one slow payment filled the pool and stalled every other payment.
  it('small pool: duplicates of a payment still committing are answered, and another payment goes through', async () => {
    const small = newPool(2)
    const committing = latch()
    const release = latch()
    const app = await start({
      pool: small,
      behavior: {
        transactional: 'commit',
        afterComplete: async key => {
          if (key === 'pool-1') {
            committing.open()
            await release.promise
          }
        },
      },
    })

    try {
      const original = pay(app, 'pool-1')
      await committing.promise
      const duplicate = await pay(app, 'pool-1')
      const started = performance.now()
      const other = await pay(app, 'pool-2')
      const elapsed = performance.now() - started
      release.open()

      expect(duplicate.status).toBe(409)
      expect(other.status).toBe(201)
      expect(elapsed).toBeLessThan(2 * Second)
      expect((await original).status).toBe(201)
    } finally {
      release.open()
      await app.close()
      running.splice(running.indexOf(app), 1)
      await small.end()
    }
  })

  // Dated when its statement ran, the receipt of a transaction held open past the ttl was already expired when it
  // committed: the first retry after the commit ran the payment again.
  it('transaction held past the ttl: the receipt still replays right after the commit', async () => {
    const app = await start({
      ttl: 2 * Second,
      behavior: {
        transactional: 'commit',
        // As if the transaction had stayed open 3 s past the completion: the date its statement wrote is past the ttl.
        afterComplete: async (key, client) => {
          await client.query(`UPDATE ${records} SET expires_at = expires_at - interval '3 seconds'`)
          void key
        },
      },
    })
    const charges = provider.ledger.size

    const first = await pay(app, 'held-1')
    const retry = await pay(app, 'held-1')

    expect(first.status).toBe(201)
    expect(retry.status).toBe(201)
    expect(retry.headers.get('idempotent-replayed')).toBe('true')
    expect(provider.ledger.size - charges).toBe(1)
    expect(runs.count).toBe(1)
  })

  // Released, the key let the retry run beside a handler the timeout cut but that was still charging.
  it('storeIf that releases: a timed-out request is still never run twice', async () => {
    const release = latch()
    const app = await start({
      storeIf: () => false,
      behavior: {
        timeout: 300 * Millisecond,
        // Only the first run is held: a retry that ran beside it must answer rather than wait on the same latch.
        hold: () => (runs.count === 1 ? release.promise : Promise.resolve()),
      },
    })
    const charges = provider.ledger.size

    const first = await pay(app, 'released-1')
    const retry = await pay(app, 'released-1')
    release.open()

    expect(first.status).toBe(503)
    expect(retry.status).toBe(409)
    expect(runs.count).toBe(1)
    expect(provider.ledger.size - charges).toBe(1)
  })

  it('encryption at rest: the stored outcome hides the response, and the retry still replays', async () => {
    const app = await start({ encryption: randomBytes(32).toString('hex') })

    const first = await pay(app, 'sealed-1')
    const firstBody = await first.text()
    const retry = await pay(app, 'sealed-1')
    const stored = await pool.query<{ outcome: Buffer }>(`SELECT outcome FROM ${records}`)

    expect(stored.rows).toHaveLength(1)
    expect(stored.rows[0]!.outcome.includes(Buffer.from(firstBody))).toBe(false)
    expect(stored.rows[0]!.outcome.includes(Buffer.from('"merchant":"m1"'))).toBe(false)
    expect(await retry.text()).toBe(firstBody)
  })

  it('service method: @Idempotent through two instances refunds once and resolves the first value', async () => {
    let refunds = 0
    class RefundService {
      @Idempotent({ name: 'payments.refund', key: (id: string) => id })
      async refund(id: string): Promise<{ refund: string; n: number }> {
        refunds++
        await pool.query(
          `INSERT INTO ${payments} (id, merchant, amount, idempotency_key) VALUES ($1, 'refunds', -1, $1)`,
          [id],
        )
        return { refund: id, n: refunds }
      }
    }
    const instances: Application[] = []
    for (let i = 0; i < 2; i++) {
      const app = createApplication({ container: new CaffeineIoC({ decorators: false }) }).install(
        Idempotency(b => b.store(new PostgresIdempotencyStore(pool, { table: records }))),
      )
      app.container.bind(RefundService, t => t.toSelf())
      await app.bootstrap()
      instances.push(app)
    }

    try {
      const first = await instances[0]!.container.get(RefundService).refund('r-1')
      const second = await instances[1]!.container.get(RefundService).refund('r-1')

      expect(second).toEqual(first)
      expect(refunds).toBe(1)
      expect(await count()).toBe(1)
    } finally {
      for (const app of instances) {
        await app.close()
      }
    }
  })
})
