import { randomUUID } from 'node:crypto'

import { MemoryIdempotencyStore } from '@caffeinejs/idempotency/store/memory'
import { TestContainer } from '@caffeinejs/testing'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { type PetstoreApp, buildApp } from '../app.js'
import { kIdempotencyStore } from '../util/idempotency/index.js'
import { sessionHeader, signInWithGithub, stubGithub } from '../util/testing/github.js'
import { paymentsModule } from './payments.gen.mod.js'
import { ErrOrderNotFound, PaymentsRepository } from './payments.repository.js'
import type { CreatePaymentDTO, PaymentDTO } from './payments.schemas.js'

/**
 * In-memory stand-in for the Prisma-backed repository, so the feature is tested with no database. It counts the
 * charges, which is what idempotency is about, and can hold the next one until the test releases it.
 */
class FakePaymentsRepository {
  readonly #payments = new Map<string, PaymentDTO>()
  readonly #payers = new Map<string, string>()
  readonly orders = new Set<string>()
  charges = 0
  // Whether the controller handed the last payment a receipt to write inside its transaction.
  receipted = false
  #hold: { started: () => void; held: Promise<void> } | undefined

  reset(): void {
    this.#payments.clear()
    this.#payers.clear()
    this.orders.clear()
    this.charges = 0
    this.#hold = undefined
  }

  /** Holds the next charge: `started` resolves once it runs, and it finishes when `release` is called. */
  holdNext(): { started: Promise<void>; release: () => void } {
    let started!: () => void
    let release!: () => void
    const startedPromise = new Promise<void>(resolve => (started = resolve))
    const held = new Promise<void>(resolve => (release = resolve))
    this.#hold = { started, held }

    return { started: startedPromise, release }
  }

  async pay(dto: CreatePaymentDTO, payer: string, receipt?: unknown): Promise<PaymentDTO> {
    this.receipted = receipt !== undefined
    this.charges++
    const hold = this.#hold
    this.#hold = undefined
    if (hold !== undefined) {
      hold.started()
      await hold.held
    }

    if (!this.orders.has(dto.orderId)) {
      throw new ErrOrderNotFound(dto.orderId)
    }

    const payment: PaymentDTO = {
      id: randomUUID(),
      orderId: dto.orderId,
      method: dto.method,
      amount: '100.00',
      currency: 'USD',
      createdAt: new Date().toISOString(),
    }
    this.#payments.set(payment.id, payment)
    this.#payers.set(payment.id, payer)

    return payment
  }

  async get(id: string, payer: string): Promise<PaymentDTO | undefined> {
    return this.#payers.get(id) === payer ? this.#payments.get(id) : undefined
  }
}

describe('payments feature (idempotent via @HTTPIdempotent)', () => {
  const fake = new FakePaymentsRepository()
  let app: PetstoreApp
  let session: string
  let orderId: string

  beforeAll(async () => {
    const container = new TestContainer()
      .modules(paymentsModule)
      .overrideWithMock(PaymentsRepository, fake)
      .overrideWithMock(kIdempotencyStore, new MemoryIdempotencyStore())
      .build()

    app = buildApp(container, { logger: false })
    await app.bootstrap()

    stubGithub()
    session = await signInWithGithub(app)
  })

  afterAll(async () => {
    await app.close()
    vi.unstubAllGlobals()
  })

  beforeEach(() => {
    fake.reset()
    orderId = randomUUID()
    fake.orders.add(orderId)
  })

  function pay(body: CreatePaymentDTO, key: string | undefined): Promise<Response> {
    return app.request('/payments', {
      method: 'POST',
      headers: {
        ...sessionHeader(session),
        'content-type': 'application/json',
        ...(key === undefined ? {} : { 'idempotency-key': key }),
      },
      body: JSON.stringify(body),
    })
  }

  it('charges once when a payment is retried with the same key, and replays the first response', async () => {
    const key = randomUUID()

    const first = await pay({ orderId, method: 'CARD' }, key)
    const retry = await pay({ orderId, method: 'CARD' }, key)

    expect(first.status).toBe(201)
    expect(first.headers.get('idempotent-replayed')).toBe(null)
    expect(retry.status).toBe(201)
    expect(retry.headers.get('idempotent-replayed')).toBe('true')
    expect(await retry.json()).toEqual(await first.json())
    expect(fake.charges).toBe(1)
  })

  // Written after the payment's commit, a receipt is lost to a crash in between: the controller hands the repository
  // one to write inside the payment's transaction.
  it('hands the repository the receipt to write inside the payment transaction', async () => {
    await pay({ orderId, method: 'CARD' }, randomUUID())

    expect(fake.receipted).toBe(true)
  })

  it('refuses a payment without an Idempotency-Key, before anything is charged', async () => {
    const res = await pay({ orderId, method: 'CARD' }, undefined)

    expect(res.status).toBe(400)
    expect(await res.json()).toEqual({
      code: 'BAD_REQUEST',
      message: 'Cannot accept the request: the Idempotency-Key header is required',
    })
    expect(fake.charges).toBe(0)
  })

  it('refuses a key reused for a different payment, rather than replaying the wrong one', async () => {
    const key = randomUUID()
    await pay({ orderId, method: 'CARD' }, key)

    const res = await pay({ orderId, method: 'BANK_TRANSFER' }, key)

    expect(res.status).toBe(422)
    expect(await res.json()).toEqual({
      code: 'VALIDATION_ERROR',
      message: 'Cannot accept the request: this idempotency key was already used for a different request',
    })
    expect(fake.charges).toBe(1)
  })

  it('tells a duplicate that arrives while the first is charging to retry later', async () => {
    const key = randomUUID()
    const charge = fake.holdNext()

    const first = pay({ orderId, method: 'CARD' }, key)
    await charge.started
    const duplicate = await pay({ orderId, method: 'CARD' }, key)
    charge.release()

    expect(duplicate.status).toBe(409)
    expect(duplicate.headers.get('retry-after')).toBe('1')
    expect(await duplicate.json()).toEqual({
      code: 'CONFLICT',
      message: 'Cannot accept the request: a request with this idempotency key is still being processed',
    })
    expect((await first).status).toBe(201)
    expect(fake.charges).toBe(1)
  })

  it('replays a refused payment rather than running it again on retry', async () => {
    const key = randomUUID()
    const unknown = randomUUID()

    const first = await pay({ orderId: unknown, method: 'CARD' }, key)
    const retry = await pay({ orderId: unknown, method: 'CARD' }, key)

    expect(first.status).toBe(404)
    expect(retry.status).toBe(404)
    expect(retry.headers.get('idempotent-replayed')).toBe('true')
    expect(await retry.json()).toEqual({
      code: 'NOT_FOUND',
      message: `Cannot pay order "${unknown}": it does not exist`,
    })
    expect(fake.charges).toBe(1)
  })

  // A payment ID is not a secret: read by ID alone, any signed-in customer could read another's payment.
  it("answers 404 to a customer reading another customer's payment", async () => {
    const created = (await (await pay({ orderId, method: 'CARD' }, randomUUID())).json()) as PaymentDTO
    stubGithub({ id: 7, login: 'another' })
    const other = await signInWithGithub(app)
    stubGithub()

    const res = await app.request(`/payments/${created.id}`, { headers: sessionHeader(other) })

    expect(res.status).toBe(404)
  })

  it('reads a payment without an Idempotency-Key: a GET is never protected', async () => {
    const created = (await (await pay({ orderId, method: 'CARD' }, randomUUID())).json()) as PaymentDTO

    const res = await app.request(`/payments/${created.id}`, { headers: sessionHeader(session) })

    expect(res.status).toBe(200)
    expect(await res.json()).toEqual(created)
  })
})
