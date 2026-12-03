import { randomUUID } from 'node:crypto'

import { describe, expect, it } from 'vitest'

import { Prisma, type PrismaClient } from '../../generated/prisma/client.js'
import { PaymentsRepository } from './payments.repository.js'

interface StoredOrder {
  id: string
  status: 'PLACED' | 'APPROVED' | 'SHIPPED' | 'DELIVERED' | 'CANCELLED'
  totalAmount: Prisma.Decimal
  currency: string
  ownerSub: string | null
  payment: object | null
}

/**
 * A stand-in for the Prisma client the repository is given: one order, found by the fields a query names as the
 * database finds it, a transaction that runs its callback, and a `payment.create` the test decides. It answers the
 * way PostgreSQL does through Prisma, with the error codes a unique constraint (`P2002`) and a foreign key (`P2003`)
 * raise, so the repository's own branches are what is tested.
 */
function stubPrisma(order: StoredOrder | null, create: () => Promise<unknown>) {
  const writes: string[] = []
  const reads: unknown[] = []
  // A copy, as a database row is: a later change to the stored order does not reach a row already read.
  const find = async ({ where }: { where: { id: string; ownerSub?: string } }) =>
    order !== null && where.id === order.id && (where.ownerSub === undefined || where.ownerSub === order.ownerSub)
      ? { ...order }
      : null
  const tx = {
    order: {
      findFirst: find,
      findUnique: find,
      update: async ({ data }: { data: { status: StoredOrder['status'] } }) => {
        writes.push(`order.status=${data.status}`)
        order!.status = data.status
        return order
      },
      // Matches the status a query names against the order as it stands at the write, as PostgreSQL re-checks it.
      updateMany: async ({
        where,
        data,
      }: {
        where: { id?: string; status?: string }
        data: { status: StoredOrder['status'] }
      }) => {
        if (order === null || where.id !== order.id || (where.status !== undefined && where.status !== order.status)) {
          return { count: 0 }
        }
        writes.push(`order.status=${data.status}`)
        order.status = data.status
        return { count: 1 }
      },
    },
    payment: {
      create: async () => {
        writes.push('payment.create')
        return create()
      },
    },
  }
  const client = {
    $transaction: (fn: (t: typeof tx) => Promise<unknown>) => fn(tx),
    payment: {
      findFirst: async (query: unknown) => {
        reads.push(query)
        return null
      },
    },
  } as unknown as PrismaClient

  return { client, writes, reads }
}

const knownError = (code: string) =>
  new Prisma.PrismaClientKnownRequestError(`Prisma ${code}`, { code, clientVersion: '7.10.1' })

function placedOrder(status: StoredOrder['status'] = 'PLACED', payment: object | null = null): StoredOrder {
  return {
    id: randomUUID(),
    status,
    totalAmount: new Prisma.Decimal('100.00'),
    currency: 'USD',
    ownerSub: '4242',
    payment,
  }
}

describe('PaymentsRepository.pay', () => {
  it('refuses an order that is not PLACED, and writes nothing, so a cancelled order is never approved', async () => {
    const order = placedOrder('CANCELLED')
    const { client, writes } = stubPrisma(order, async () => ({}))

    const paying = new PaymentsRepository(client).pay({ orderId: order.id, method: 'CARD' }, '4242')

    await expect(paying).rejects.toMatchObject({
      code: 'ERR_ORDER_NOT_PAYABLE',
      statusCode: 409,
      message: `Cannot pay order "${order.id}": it is CANCELLED`,
    })
    expect(writes).toEqual([])
  })

  it('refuses an order that already has a payment as already paid, whatever its status became', async () => {
    const order = placedOrder('APPROVED', { id: randomUUID() })
    const { client, writes } = stubPrisma(order, async () => ({}))

    const paying = new PaymentsRepository(client).pay({ orderId: order.id, method: 'CARD' }, '4242')

    await expect(paying).rejects.toMatchObject({ code: 'ERR_ORDER_ALREADY_PAID', statusCode: 409 })
    expect(writes).toEqual([])
  })

  it('answers already paid when a payment racing this one wins the unique orderId', async () => {
    const order = placedOrder()
    const { client, writes } = stubPrisma(order, async () => Promise.reject(knownError('P2002')))

    const paying = new PaymentsRepository(client).pay({ orderId: order.id, method: 'CARD' }, '4242')

    await expect(paying).rejects.toMatchObject({ code: 'ERR_ORDER_ALREADY_PAID', statusCode: 409 })
    expect(writes).toEqual(['payment.create'])
  })

  it('answers not found when the order is deleted while it is being paid, not a 500 a retry would replay', async () => {
    const order = placedOrder()
    const { client, writes } = stubPrisma(order, async () => Promise.reject(knownError('P2003')))

    const paying = new PaymentsRepository(client).pay({ orderId: order.id, method: 'CARD' }, '4242')

    await expect(paying).rejects.toMatchObject({
      code: 'ERR_ORDER_NOT_FOUND',
      statusCode: 404,
      message: `Cannot pay order "${order.id}": it does not exist`,
    })
    expect(writes).toEqual(['payment.create'])
  })
})

describe('PaymentsRepository.pay, against a concurrent change', () => {
  // Approved by ID alone, an order cancelled between the read and the write was paid and turned APPROVED again.
  it('refuses an order cancelled while it is being paid, and approves nothing', async () => {
    const order = placedOrder()
    const { client, writes } = stubPrisma(order, async () => {
      order.status = 'CANCELLED'
      return {
        id: randomUUID(),
        orderId: order.id,
        method: 'CARD',
        amount: order.totalAmount,
        currency: order.currency,
        payerSub: '4242',
        createdAt: new Date(),
      }
    })

    const paying = new PaymentsRepository(client).pay({ orderId: order.id, method: 'CARD' }, '4242')

    await expect(paying).rejects.toMatchObject({
      code: 'ERR_ORDER_NOT_PAYABLE',
      statusCode: 409,
      message: `Cannot pay order "${order.id}": it is CANCELLED`,
    })
    expect([writes, order.status]).toEqual([['payment.create'], 'CANCELLED'])
  })
})

describe('PaymentsRepository.pay, by owner', () => {
  // Looked up by ID alone, any signed-in customer could pay another's order: another customer's reads as missing.
  it("refuses another customer's order as missing, and writes nothing", async () => {
    const order = placedOrder()
    const { client, writes } = stubPrisma(order, async () => ({}))

    const paying = new PaymentsRepository(client).pay({ orderId: order.id, method: 'CARD' }, '7')

    await expect(paying).rejects.toMatchObject({ code: 'ERR_ORDER_NOT_FOUND', statusCode: 404 })
    expect(writes).toEqual([])
  })

  // An order placed before owners were recorded has none: no customer can show it is theirs.
  it('refuses an order that has no owner, and writes nothing', async () => {
    const order = { ...placedOrder(), ownerSub: null }
    const { client, writes } = stubPrisma(order, async () => ({}))

    const paying = new PaymentsRepository(client).pay({ orderId: order.id, method: 'CARD' }, '4242')

    await expect(paying).rejects.toMatchObject({ code: 'ERR_ORDER_NOT_FOUND', statusCode: 404 })
    expect(writes).toEqual([])
  })
})

describe('PaymentsRepository.get', () => {
  // By ID alone, a payment was anyone's to read: the payer is part of the query, so another customer finds nothing.
  it("reads a payment only as its payer's", async () => {
    const { client, reads } = stubPrisma(null, async () => ({}))
    const id = randomUUID()

    expect(await new PaymentsRepository(client).get(id, 'a')).toBe(undefined)
    expect(reads).toEqual([{ where: { id, payerSub: 'a' } }])
  })
})
