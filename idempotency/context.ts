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
 * Gives code below an idempotent call that call's execution, to complete it inside a transaction. In a request that
 * `idempotency()` protects, the request's own execution is `HTTPIdempotencyContext.execution`.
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
