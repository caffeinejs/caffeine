import { $t, type InferSchema } from '@caffeinejs/application/schema'

/** Every schema this feature declares, and the types inferred from them. */

const PAYMENT_METHOD = ['CARD', 'BANK_TRANSFER'] as const

export const PaymentMethodSchema = $t.UnionEnum(PAYMENT_METHOD)

// The amount and currency are the order's, so a client never sends them.
export const CreatePaymentSchema = $t.Object({
  orderId: $t.String({ format: 'uuid' }),
  method: PaymentMethodSchema,
})

export const PaymentIdParamSchema = $t.Object({
  id: $t.String({ format: 'uuid' }),
})

/** The `$id` puts it in components.schemas as `Payment`. */
export const PaymentSchema = $t.Object(
  {
    id: $t.String({ format: 'uuid' }),
    orderId: $t.String({ format: 'uuid' }),
    method: PaymentMethodSchema,
    amount: $t.String(),
    currency: $t.String({ pattern: '^[A-Z]{3}$' }),
    createdAt: $t.String({ format: 'date-time' }),
  },
  { $id: 'Payment' },
)

export type PaymentMethod = InferSchema<typeof PaymentMethodSchema>
export type PaymentDTO = InferSchema<typeof PaymentSchema>
export type CreatePaymentDTO = InferSchema<typeof CreatePaymentSchema>
