import { Injectable } from '@caffeinejs/di'
import { ErrHTTPConflict, ErrHTTPNotFound } from '@caffeinejs/http'

import {
  Prisma,
  type OrderStatus,
  type PrismaClient,
  type Payment as PaymentRow,
} from '../../generated/prisma/client.js'
import { kPrisma } from '../util/db/prisma.js'
import type { CreatePaymentDTO, PaymentDTO } from './payments.schemas.js'

/** Maps a Prisma row to the API DTO: Decimal to string, Date to RFC 3339. */
function toPaymentDTO(row: PaymentRow): PaymentDTO {
  return {
    id: row.id,
    orderId: row.orderId,
    method: row.method,
    amount: row.amount.toString(),
    currency: row.currency,
    createdAt: row.createdAt.toISOString(),
  }
}

// A 404 ErrHTTP so the global error handler renders it without controller special-casing.
export class ErrOrderNotFound extends ErrHTTPNotFound {
  constructor(orderId: string) {
    super(`Cannot pay order "${orderId}": it does not exist`, { code: 'ERR_ORDER_NOT_FOUND' })
    this.name = 'ErrOrderNotFound'
  }
}

// A 409: the order has a payment already, made with another idempotency key or with none.
export class ErrOrderAlreadyPaid extends ErrHTTPConflict {
  constructor(orderId: string) {
    super(`Cannot pay order "${orderId}": it is already paid`, { code: 'ERR_ORDER_ALREADY_PAID' })
    this.name = 'ErrOrderAlreadyPaid'
  }
}

// A 409: only a PLACED order is paid; one cancelled, shipped or delivered is not.
export class ErrOrderNotPayable extends ErrHTTPConflict {
  constructor(orderId: string, status: OrderStatus) {
    super(`Cannot pay order "${orderId}": it is ${status}`, { code: 'ERR_ORDER_NOT_PAYABLE' })
    this.name = 'ErrOrderNotPayable'
  }
}

@Injectable([kPrisma])
export class PaymentsRepository {
  constructor(private readonly prisma: PrismaClient) {}

  /**
   * Records the payment of an order by `payer`, for the order's amount, and approves the order, both in one
   * transaction. `receipt` runs inside that transaction once the payment is written: what it writes commits with the
   * payment, or with it not at all.
   *
   * @throws {@link ErrOrderNotFound} when `payer` placed no order with the ID, so another customer's order reads as
   * missing, or when the order is deleted while it is being paid.
   * @throws {@link ErrOrderAlreadyPaid} when the order has a payment: the unique `orderId` refuses a second one, even
   * from a payment racing this one.
   * @throws {@link ErrOrderNotPayable} when the order is unpaid and not `PLACED`, or stops being `PLACED` while it is
   * being paid.
   */
  async pay(
    dto: CreatePaymentDTO,
    payer: string,
    receipt?: (payment: PaymentDTO, tx: Prisma.TransactionClient) => Promise<void>,
  ): Promise<PaymentDTO> {
    return this.prisma.$transaction(async tx => {
      // Only the customer who placed the order pays it.
      const order = await tx.order.findFirst({
        where: { id: dto.orderId, ownerSub: payer },
        include: { payment: true },
      })
      if (!order) {
        throw new ErrOrderNotFound(dto.orderId)
      }
      if (order.payment) {
        throw new ErrOrderAlreadyPaid(dto.orderId)
      }
      if (order.status !== 'PLACED') {
        throw new ErrOrderNotPayable(dto.orderId, order.status)
      }

      let row: PaymentRow
      try {
        row = await tx.payment.create({
          data: {
            orderId: order.id,
            method: dto.method,
            amount: order.totalAmount,
            currency: order.currency,
            payerSub: payer,
          },
        })
      } catch (error) {
        if (error instanceof Prisma.PrismaClientKnownRequestError) {
          // A payment racing this one took the unique orderId first.
          if (error.code === 'P2002') {
            throw new ErrOrderAlreadyPaid(dto.orderId)
          }
          // The order was deleted after it was read: the foreign key refuses the payment.
          if (error.code === 'P2003') {
            throw new ErrOrderNotFound(dto.orderId)
          }
        }
        throw error
      }

      // Only an order still PLACED is approved: one cancelled since it was read keeps its status, and the payment rolls
      // back with this refusal.
      const approved = await tx.order.updateMany({
        where: { id: order.id, status: 'PLACED' },
        data: { status: 'APPROVED' },
      })
      if (approved.count === 0) {
        const now = await tx.order.findUnique({ where: { id: order.id } })
        throw now ? new ErrOrderNotPayable(dto.orderId, now.status) : new ErrOrderNotFound(dto.orderId)
      }

      const payment = toPaymentDTO(row)
      await receipt?.(payment, tx)
      return payment
    })
  }

  /** The payment, when `payer` made it: another customer's reads as missing. */
  async get(id: string, payer: string): Promise<PaymentDTO | undefined> {
    const row = await this.prisma.payment.findFirst({ where: { id, payerSub: payer } })
    return row ? toPaymentDTO(row) : undefined
  }
}
