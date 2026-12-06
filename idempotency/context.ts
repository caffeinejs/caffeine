import { contextKey, type ContextStorage, ErrNoContextStorage } from '@caffeinejs/di'

import type { IdempotentExecution } from './idempotency.js'

/** The slot of the container's context storage that holds the execution the current code runs in. */
export const kIdempotentExecution = contextKey<IdempotentExecution>('@caffeinejs/idempotency:execution')

/**
 * The execution of the idempotent call the current code runs in, for code anywhere below it: a method annotated
 * with `@Idempotent`, or the function given to `IdempotencyService.run`, completes its record inside its own
 * transaction through it.
 *
 * Inside an HTTP request protected by `idempotency()` it is `undefined`: read the execution with `executionOf(ctx)`
 * from `@caffeinejs/idempotency/http` there, and pass it down to a service used from both.
 *
 * ```ts
 * @Injectable([IdempotencyContext])
 * class Payments {
 *   constructor(private readonly context: IdempotencyContext) {}
 *
 *   @Idempotent({ name: 'payments.charge', key: (orderID: string) => orderID })
 *   async charge(orderID: string, amount: number): Promise<string> {
 *     const receipt = `${orderID}:${amount}`
 *     // In a transaction: write the charge, then complete the record with it, so both commit together.
 *     await this.context.execution?.complete(receipt, { transaction })
 *     return receipt
 *   }
 * }
 * ```
 */
export class IdempotencyContext {
  readonly #storage: ContextStorage | undefined

  constructor(storage?: ContextStorage) {
    this.#storage = storage
  }

  /**
   * The current execution, or `undefined` outside every idempotent call.
   *
   * @throws {@link ErrNoContextStorage} when the container has no context storage.
   */
  get execution(): IdempotentExecution | undefined {
    if (this.#storage === undefined) {
      throw new ErrNoContextStorage('read IdempotencyContext.execution')
    }

    return this.#storage.getStore()?.get(kIdempotentExecution)
  }
}
