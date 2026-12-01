import { execFileSync } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { connect } from 'node:net'
import { fileURLToPath } from 'node:url'

import { PostgresIdempotencyStore } from '@caffeinejs/idempotency/store/postgres'
import { Second } from '@caffeinejs/std/duration'
import { PrismaPg } from '@prisma/adapter-pg'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { PrismaClient } from '../../generated/prisma/client.js'
import { prismaTransaction } from '../util/idempotency/index.js'
import { PaymentsRepository } from './payments.repository.js'

// Against the example's own PostgreSQL (docker-compose.yml): what a stubbed Prisma cannot show is that the receipt
// and the payment commit, or roll back, as one. Skipped when the database is down, as the default suite runs offline,
// and failed instead under CAFFEINE_E2E_STRICT=1.
const DATABASE_URL = process.env.DATABASE_URL

function reachable(url: string | undefined): Promise<boolean> {
  if (url === undefined) {
    return Promise.resolve(false)
  }

  const { hostname, port } = new URL(url)
  return new Promise(resolve => {
    const socket = connect({ host: hostname, port: Number(port || 5432), timeout: 2000 })
    const done = (up: boolean) => {
      socket.destroy()
      resolve(up)
    }

    socket.once('connect', () => done(true))
    socket.once('timeout', () => done(false))
    socket.once('error', () => done(false))
  })
}

const up = await reachable(DATABASE_URL)
if (!up && process.env.CAFFEINE_E2E_STRICT === '1') {
  throw new Error('Cannot run the petstore database tests: DATABASE_URL is not set or not reachable')
}

describe.skipIf(!up)('PaymentsRepository on PostgreSQL', { timeout: 60_000 }, () => {
  let prisma: PrismaClient
  let pool: pg.Pool
  let store: PostgresIdempotencyStore
  let repository: PaymentsRepository
  const seeded: { pets: string[]; orders: string[] } = { pets: [], orders: [] }

  beforeAll(() => {
    execFileSync('npx', ['prisma', 'migrate', 'deploy'], {
      cwd: fileURLToPath(new URL('../..', import.meta.url)),
      env: process.env,
      stdio: 'ignore',
    })
    prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: DATABASE_URL! }) })
    pool = new pg.Pool({ connectionString: DATABASE_URL })
    store = new PostgresIdempotencyStore(pool)
    repository = new PaymentsRepository(prisma)
  })

  afterAll(async () => {
    await prisma.payment.deleteMany({ where: { orderId: { in: seeded.orders } } })
    await prisma.order.deleteMany({ where: { id: { in: seeded.orders } } })
    await prisma.pet.deleteMany({ where: { id: { in: seeded.pets } } })
    await prisma.$disconnect()
    await pool.end()
  })

  async function placedOrder(owner: string | null = '4242'): Promise<string> {
    const pet = await prisma.pet.create({
      data: { species: 'DOG', name: 'Rex', ageMonths: 12, price: '120.00', currency: 'USD' },
    })
    const order = await prisma.order.create({
      data: { petId: pet.id, ownerSub: owner, totalAmount: pet.price, currency: pet.currency },
    })
    seeded.pets.push(pet.id)
    seeded.orders.push(order.id)
    return order.id
  }

  async function claim(): Promise<{ key: string; owner: string }> {
    const lease = { key: randomBytes(32).toString('hex'), owner: randomUUID() }
    await store.acquire({ ...lease, fingerprint: 'f', lockTTL: 30 * Second })
    return lease
  }

  // A crash between a committed payment and a receipt written after it turned the retry into "already paid": written
  // in the payment's transaction, the receipt commits with it.
  it('commits the receipt with the payment, so a retry after a crash finds the receipt', async () => {
    const orderId = await placedOrder()
    const lease = await claim()

    const payment = await repository.pay({ orderId, method: 'CARD' }, '4242', async (paid, tx) => {
      expect(
        await store.complete(lease, new TextEncoder().encode(JSON.stringify(paid)), 60 * Second, {
          transaction: prismaTransaction(tx),
        }),
      ).toBe(true)
    })

    const found = await store.acquire({ key: lease.key, owner: randomUUID(), fingerprint: 'f', lockTTL: 30 * Second })
    expect(found.state).toBe('completed')
    expect(JSON.parse(new TextDecoder().decode((found as { outcome: Uint8Array }).outcome))).toEqual(payment)
    expect(await prisma.payment.count({ where: { orderId } })).toBe(1)
  })

  it('rolls the payment back with a receipt that fails, and leaves the order payable', async () => {
    const orderId = await placedOrder()

    const paying = repository.pay({ orderId, method: 'CARD' }, '4242', async () => {
      throw new Error('Cannot write the receipt')
    })

    await expect(paying).rejects.toThrow('Cannot write the receipt')
    expect(await prisma.payment.count({ where: { orderId } })).toBe(0)
    expect((await prisma.order.findUnique({ where: { id: orderId } }))!.status).toBe('PLACED')
  })

  // Paid by any signed-in customer, one could approve another's order and be charged for it.
  it("refuses another customer's order as missing, and leaves it payable by its owner", async () => {
    const orderId = await placedOrder('4242')

    const paying = repository.pay({ orderId, method: 'CARD' }, '7')

    await expect(paying).rejects.toMatchObject({ code: 'ERR_ORDER_NOT_FOUND', statusCode: 404 })
    expect(await prisma.payment.count({ where: { orderId } })).toBe(0)
    expect((await prisma.order.findUnique({ where: { id: orderId } }))!.status).toBe('PLACED')
    expect((await repository.pay({ orderId, method: 'CARD' }, '4242')).orderId).toBe(orderId)
  })

  // Approved by status alone, paying one order would approve every PLACED order.
  it('approves only the order it pays', async () => {
    const paid = await placedOrder()
    const other = await placedOrder()

    await repository.pay({ orderId: paid, method: 'CARD' }, '4242')

    const statuses = await prisma.order.findMany({
      where: { id: { in: [paid, other] } },
      select: { id: true, status: true },
    })
    expect(Object.fromEntries(statuses.map(o => [o.id, o.status]))).toEqual({ [paid]: 'APPROVED', [other]: 'PLACED' })
  })

  // An order placed before owners were recorded has none: no customer can show it is theirs.
  it('refuses an order that has no owner, and leaves it unpaid', async () => {
    const orderId = await placedOrder(null)

    await expect(repository.pay({ orderId, method: 'CARD' }, '4242')).rejects.toMatchObject({
      code: 'ERR_ORDER_NOT_FOUND',
      statusCode: 404,
    })
    expect(await prisma.payment.count({ where: { orderId } })).toBe(0)
  })

  it("reads a payment as its payer's only", async () => {
    const orderId = await placedOrder()
    const payment = await repository.pay({ orderId, method: 'CARD' }, '4242')

    expect(await repository.get(payment.id, '4242')).toEqual(payment)
    expect(await repository.get(payment.id, '7')).toBe(undefined)
  })
})
