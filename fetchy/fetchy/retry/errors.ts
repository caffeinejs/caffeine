import { errMessage } from '@caffeinejs/std/err'

import { ErrFetchy } from '../errors.js'

/**
 * Thrown by `@Retry()`, `exponential()` and the `RetryInterceptor` constructor when their options cannot work, by
 * `FetchyClient.create()` when an `attemptTimeout` is not shorter than its call timeout or an `idempotencyKeyHeader`
 * has a fixed value, all before any request is sent, and by a call whose `backoff` or `shouldRetry` function returns a value the retry cannot use.
 */
export class ErrFetchyInvalidRetryOptions extends ErrFetchy {
  /**
   * @param where - The API in the message, e.g. `@Retry`
   */
  constructor(where: string, reason: string, ...solutions: string[]) {
    super(
      errMessage(`Cannot apply ${where}: ${reason}`)
        .solutions(...solutions)
        .reference('@caffeinejs/fetchy', ErrFetchyInvalidRetryOptions)
        .build(),
      'ERR_FETCHY_INVALID_RETRY_OPTIONS',
    )
    this.name = 'ErrFetchyInvalidRetryOptions'
  }
}

/**
 * Thrown by `FetchyClient.create()` when an operation carries `@Retry()` and the client has no `RetryInterceptor`,
 * which would leave the retry silently undone.
 */
export class ErrFetchyRetryNotInstalled extends ErrFetchy {
  /**
   * @param label - The operation, e.g. `UsersAPI.getUser`
   */
  constructor(label: string) {
    super(
      errMessage(`Cannot create "${label}": it has @Retry() but the client has no RetryInterceptor`)
        .solutions(
          'Add it with FetchyBuilder.addInterceptor(RetryInterceptor.INSTANCE)',
          'Remove @Retry() from the operation, or mark it @NoRetry()',
        )
        .reference('@caffeinejs/fetchy', ErrFetchyRetryNotInstalled)
        .build(),
      'ERR_FETCHY_RETRY_NOT_INSTALLED',
    )
    this.name = 'ErrFetchyRetryNotInstalled'
  }
}
