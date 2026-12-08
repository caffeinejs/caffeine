import { $i, type Provider } from '@caffeinejs/di'
import { Authorize, Controller, ErrHTTPNotFound, Get, Post, Schema, Status, type IContext } from '@caffeinejs/http'
import { HTTPIdempotencyContext, HTTPIdempotent } from '@caffeinejs/idempotency/http'
import { APIGroup, Operation } from '@caffeinejs/openapi'

import { customerOf } from '../util/customer/index.js'
import { APIErrorSchema } from '../util/errors/index.js'
import { prismaTransaction } from '../util/idempotency/index.js'
import { PaymentsRepository } from './payments.repository.js'
import { type CreatePaymentDTO, CreatePaymentSchema, PaymentIdParamSchema, PaymentSchema } from './payments.schemas.js'

// Documents the header the idempotency plugin reads. It is declared to OpenAPI only, never in `@Schema`: a header
// schema would refuse a request without it as a validation failure, ahead of the plugin's own 400.
const IDEMPOTENCY_KEY_HEADER = {
  name: 'Idempotency-Key',
  in: 'header' as const,
  required: true,
  description: 'A key of your choosing, one per payment. A retry with the same key receives the first response.',
  schema: { type: 'string', minLength: 1, maxLength: 255 },
}

/**
 * Payments, the one feature where a retry must never act twice: a client that timed out does not know whether the
 * order was charged, so it retries, and the retry has to answer what the first request did.
 *
 * `@HTTPIdempotent()` on the class covers every route whose method is not safe, so `POST /payments` needs an
 * `Idempotency-Key` and `GET /payments/:id` does not. The first request with a key runs; a retry with the same key and
 * body receives the stored response with `Idempotent-Replayed: true`, and the handler does not run again. The records
 * are scoped by the signed-in caller in `app.ts`, so one caller's key never replays another's payment.
 *
 * The response a retry replays is written inside the payment's own transaction: the payment and its receipt commit
 * together, so a process that dies after the commit still has the receipt to replay, and one that dies before it
 * leaves neither. A payment is read only by the customer who made it.
 */
@APIGroup({ name: 'Payments', description: 'Pay adoption orders, safely retried with an Idempotency-Key.' })
@HTTPIdempotent()
@Authorize()
@Controller('/payments', [PaymentsRepository, $i.provide(HTTPIdempotencyContext)])
export class PaymentsController {
  constructor(
    private readonly payments: PaymentsRepository,
    private readonly idempotency: Provider<HTTPIdempotencyContext>,
  ) {}

  @Post('/', p => [p.body(), p.context()])
  @Status(201)
  @Schema({
    body: CreatePaymentSchema,
    response: { 201: PaymentSchema, 404: APIErrorSchema, 409: APIErrorSchema, 422: APIErrorSchema },
  })
  @Operation({
    operationId: 'payOrder',
    summary: 'Pay an order',
    parameters: [IDEMPOTENCY_KEY_HEADER],
    responses: {
      404: { description: 'No order exists with the given orderId' },
      409: {
        description:
          'The order is already paid or is not PLACED, or a request with this key is still running (see Retry-After)',
      },
      422: { description: 'The body is invalid, or the key was first used for a different payment' },
    },
  })
  pay(dto: CreatePaymentDTO, ctx: IContext) {
    const execution = this.idempotency.get().execution
    return this.payments.pay(
      dto,
      customerOf(ctx),
      execution && ((payment, tx) => execution.complete(payment, { transaction: prismaTransaction(tx), status: 201 })),
    )
  }

  @Get('/:id', p => [p.param('id'), p.context()])
  @Schema({
    params: PaymentIdParamSchema,
    response: { 200: PaymentSchema, 404: APIErrorSchema },
  })
  @Operation({ operationId: 'getPayment', summary: 'Get a payment by ID' })
  async get(id: string, ctx: IContext) {
    const payment = await this.payments.get(id, customerOf(ctx))
    if (!payment) {
      throw new ErrHTTPNotFound(`The requested payment with ID "${id}" was not found`)
    }
    return payment
  }
}
