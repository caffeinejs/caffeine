import {
  $i,
  Conditional,
  contextKey,
  ContextStorage,
  ErrNoContextStorage,
  Injectable,
  Lifetime,
  Scopes,
  token,
} from '@caffeinejs/di'

import type { IdempotencyService, IdempotentExecution } from './idempotency.js'

/** The slot of the container's context storage that holds the execution the current code runs in. */
export const kIdempotentExecution = contextKey<IdempotentExecution>('@caffeinejs/idempotency:execution')

// The name every installed instance's service answers to.
export const kIdempotencyInstances = token<IdempotencyService>(Symbol.for('@caffeinejs/idempotency:instances'))

/**
 * The execution of the idempotent call the current code runs in, for code anywhere below it: a method annotated
 * with `@Idempotent`, or the function given to `IdempotencyService.run`, completes its record inside its own
 * transaction through it. One context serves every instance: it holds the innermost call's execution, whichever
 * instance runs it.
 *
 * Inside an HTTP request protected by `idempotency()`, and outside every idempotent call it makes, it is `undefined`:
 * the request's own execution is `HTTPIdempotencyContext.execution`, from `@caffeinejs/idempotency/http`. Inside an
 * idempotent call the request makes, this one is that call's, and `HTTPIdempotencyContext` still holds the request's.
 * A service also called outside every request scope takes the execution as a parameter: in an HTTP application,
 * resolving `HTTPIdempotencyContext` there throws `ErrOutOfScope`, and a container that serves no HTTP request has no
 * binding for it.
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
 *
 * Bound by its decorator once any instance is installed. A container built with `decorators: false` that has no unnamed
 * instance binds it by hand:
 * `container.bind(IdempotencyContext, t => t.toSelf([$i.optional(ContextStorage)]).lifetime(Scopes.SINGLETON))`.
 */
@Conditional(c => c.present(kIdempotencyInstances))
@Injectable([$i.optional(ContextStorage)])
@Lifetime(Scopes.SINGLETON)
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
