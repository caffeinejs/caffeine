import { Injectable } from '@caffeinejs/di'
import { ErrHTTPConflict, ErrHTTPNotFound } from '@caffeinejs/http'
import { Counted, Traced } from '@caffeinejs/o11y/aop'

import { Prisma, type PrismaClient, type Order as OrderRow } from '../../generated/prisma/client.js'
import { kPrisma } from '../util/db/prisma.js'
import type { CreateOrderDTO, OrderDTO } from './orders.schemas.js'

/** Maps a Prisma row to the API DTO: Decimal to string, Date to RFC 3339. */
function toOrderDTO(row: OrderRow): OrderDTO {
  return {
    id: row.id,
    petId: row.petId,
    userId: row.userId ?? undefined,
    status: row.status,
    totalAmount: row.totalAmount.toString(),
    currency: row.currency,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  }
}

// A 409: a paid order keeps its payment, so it is not deleted.
export class ErrOrderPaid extends ErrHTTPConflict {
  constructor(orderId: string) {
    super(`Cannot cancel order "${orderId}": it is paid`, { code: 'ERR_ORDER_PAID' })
    this.name = 'ErrOrderPaid'
  }
}

// A 404 ErrHTTP so the global error handler renders it without controller special-casing.
export class ErrPetNotFound extends ErrHTTPNotFound {
  constructor(petId: string) {
    super(`Cannot create order: pet "${petId}" does not exist`, {
      code: 'ERR_PET_NOT_FOUND',
    })
    this.name = 'ErrPetNotFound'
  }
}

@Injectable([kPrisma])
export class OrdersRepository {
  constructor(private readonly prisma: PrismaClient) {}

  /** Places an order for `owner`, the signed-in customer, who alone may pay it. */
  @Traced({ name: 'orders.place', attributes: dto => ({ 'petstore.pet.id': dto.petId }) })
  @Counted({ name: 'petstore.orders', description: 'Orders placed, refused ones included', unit: '{order}' })
  async create(dto: CreateOrderDTO, owner: string) {
    // Priced from the pet: the amount a payment charges is never one the caller chose.
    const pet = await this.prisma.pet.findUnique({ where: { id: dto.petId } })
    if (!pet) {
      throw new ErrPetNotFound(dto.petId)
    }

    const row = await this.prisma.order.create({
      data: {
        petId: dto.petId,
        userId: dto.userId,
        ownerSub: owner,
        status: 'PLACED',
        totalAmount: pet.price,
        currency: pet.currency,
      },
    })
    return toOrderDTO(row)
  }

  /** The order, when `owner` placed it: another customer's reads as missing. */
  async get(id: string, owner: string) {
    const row = await this.prisma.order.findFirst({ where: { id, ownerSub: owner } })
    return row ? toOrderDTO(row) : undefined
  }

  /** Cancels the order when `owner` placed it; another customer's is left in place, as though it were missing. */
  async remove(id: string, owner: string): Promise<boolean> {
    try {
      // One statement, with the owner on the delete itself: an order another cancel removed first counts as none.
      const { count } = await this.prisma.order.deleteMany({ where: { id, ownerSub: owner } })
      return count !== 0
    } catch (error) {
      // The payment's foreign key refuses the delete: the order is paid.
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2003') {
        throw new ErrOrderPaid(id)
      }
      throw error
    }
  }
}
