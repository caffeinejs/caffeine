import { randomUUID } from 'node:crypto'

import { describe, expect, it } from 'vitest'

import { Prisma, type PrismaClient } from '../../generated/prisma/client.js'
import { OrdersRepository } from './orders.repository.js'

/** A stand-in for the Prisma client: one order exists, and deleting it fails the way PostgreSQL does through Prisma. */
function stubPrisma(deleteError: Error) {
  return {
    order: {
      count: async () => 1,
      delete: async () => Promise.reject(deleteError),
      deleteMany: async () => Promise.reject(deleteError),
    },
  } as unknown as PrismaClient
}

describe('OrdersRepository.remove', () => {
  it('refuses to cancel a paid order with a 409, keeping its payment, rather than failing with a 500', async () => {
    const id = randomUUID()
    const paymentForeignKey = new Prisma.PrismaClientKnownRequestError('Prisma P2003', {
      code: 'P2003',
      clientVersion: '7.10.1',
    })

    const removing = new OrdersRepository(stubPrisma(paymentForeignKey)).remove(id, '4242')

    await expect(removing).rejects.toMatchObject({
      code: 'ERR_ORDER_PAID',
      statusCode: 409,
      message: `Cannot cancel order "${id}": it is paid`,
    })
  })

  // Checked, then deleted by ID: a second cancel racing the first passed the check, and its delete found nothing and
  // answered 500.
  it('answers false for an order deleted while it is being cancelled, not a 500', async () => {
    const client = {
      order: {
        count: async () => 1,
        delete: async () =>
          Promise.reject(
            new Prisma.PrismaClientKnownRequestError('Prisma P2025', { code: 'P2025', clientVersion: '7.10.1' }),
          ),
        deleteMany: async () => ({ count: 0 }),
      },
    } as unknown as PrismaClient

    expect(await new OrdersRepository(client).remove(randomUUID(), '4242')).toBe(false)
  })

  it('lets any other failure through unchanged', async () => {
    const failure = new Error('connection lost')

    await expect(new OrdersRepository(stubPrisma(failure)).remove(randomUUID(), '4242')).rejects.toBe(failure)
  })
})

/** A stand-in for the Prisma client holding one order of customer `4242`, found by the fields a query names. */
function stubOwnedOrder(id: string) {
  const deleted: string[] = []
  const row = {
    id,
    petId: randomUUID(),
    userId: null,
    ownerSub: '4242',
    status: 'PLACED',
    totalAmount: new Prisma.Decimal('100.00'),
    currency: 'USD',
    createdAt: new Date(),
    updatedAt: new Date(),
  }
  const matches = ({ where }: { where: { id: string; ownerSub?: string } }) =>
    where.id === id && (where.ownerSub === undefined || where.ownerSub === row.ownerSub)
  const client = {
    order: {
      findFirst: async (query: { where: { id: string; ownerSub?: string } }) => (matches(query) ? row : null),
      findUnique: async (query: { where: { id: string; ownerSub?: string } }) => (matches(query) ? row : null),
      count: async (query: { where: { id: string; ownerSub?: string } }) => (matches(query) ? 1 : 0),
      delete: async ({ where }: { where: { id: string } }) => {
        deleted.push(where.id)
        return row
      },
      deleteMany: async (query: { where: { id: string; ownerSub?: string } }) => {
        if (!matches(query)) {
          return { count: 0 }
        }
        deleted.push(id)
        return { count: 1 }
      },
    },
  } as unknown as PrismaClient

  return { client, deleted }
}

describe('OrdersRepository, by owner', () => {
  // Read by ID alone, any signed-in customer could read another's order.
  it("reads another customer's order as missing", async () => {
    const id = randomUUID()
    const { client } = stubOwnedOrder(id)
    const repository = new OrdersRepository(client)

    expect(await repository.get(id, '7')).toBe(undefined)
    expect((await repository.get(id, '4242'))?.id).toBe(id)
  })

  // Deleted by ID alone, any signed-in customer could cancel another's order.
  it("leaves another customer's order in place when they cancel it", async () => {
    const id = randomUUID()
    const { client, deleted } = stubOwnedOrder(id)

    expect(await new OrdersRepository(client).remove(id, '7')).toBe(false)
    expect(deleted).toEqual([])
  })
})

describe('OrdersRepository.create', () => {
  // A status the client chose let an order be placed APPROVED, so it never needed paying.
  it('places every order PLACED, whatever status the client sends', async () => {
    let written: { status?: unknown } | undefined
    const client = {
      pet: { findUnique: async () => ({ id: randomUUID(), price: new Prisma.Decimal('250.00'), currency: 'EUR' }) },
      order: {
        create: async ({ data }: { data: typeof written }) => {
          written = data
          return {
            id: randomUUID(),
            petId: randomUUID(),
            userId: null,
            status: data!.status,
            totalAmount: new Prisma.Decimal('250.00'),
            currency: 'EUR',
            createdAt: new Date(),
            updatedAt: new Date(),
          }
        },
      },
    } as unknown as PrismaClient

    const order = await new OrdersRepository(client).create(
      { petId: randomUUID(), ...({ status: 'APPROVED' } as object) },
      '4242',
    )

    expect([written!.status, order.status]).toEqual(['PLACED', 'PLACED'])
  })

  // A price the client sends is the price a payment would charge: an order is always priced from its pet.
  it('prices an order from its pet, whatever the client sends', async () => {
    const petId = randomUUID()
    let written: { totalAmount?: unknown; currency?: unknown; ownerSub?: unknown } | undefined
    const client = {
      pet: { findUnique: async () => ({ id: petId, price: new Prisma.Decimal('250.00'), currency: 'EUR' }) },
      order: {
        create: async ({ data }: { data: typeof written }) => {
          written = data
          return {
            id: randomUUID(),
            petId,
            userId: null,
            status: 'PLACED',
            totalAmount: data!.totalAmount,
            currency: data!.currency,
            createdAt: new Date(),
            updatedAt: new Date(),
          }
        },
      },
    } as unknown as PrismaClient

    const order = await new OrdersRepository(client).create(
      {
        petId,
        ...({ totalAmount: '0.01', currency: 'USD' } as object),
      },
      '4242',
    )

    expect(order.totalAmount).toBe('250')
    expect(order.currency).toBe('EUR')
    expect(String(written!.totalAmount)).toBe('250')
    // The customer who placed it: only they may pay it.
    expect(written!.ownerSub).toBe('4242')
  })
})
