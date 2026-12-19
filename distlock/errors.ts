import type { Duration } from '@caffeinejs/std/duration'
import { errMessage } from '@caffeinejs/std/err'

/** Base error for the distributed lock integration. */
export class ErrDistLock extends Error {
  readonly code: string

  constructor(message: string, code: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'ErrDistLock'
    this.code = code
  }
}

/** Thrown when the feature is installed without a backend, or with a token nothing is bound to. */
export class ErrDistLockConfiguration extends ErrDistLock {
  constructor(message: string) {
    super(message, 'ERR_DIST_LOCK_CONFIGURATION')
    this.name = 'ErrDistLockConfiguration'
  }
}

/** Thrown when `acquire` spent its whole `wait` budget without taking the key. */
export class ErrLockNotAcquired extends ErrDistLock {
  constructor(key: string, wait: Duration) {
    super(
      errMessage(`Cannot acquire lock "${key}": still held after ${wait}ms`)
        .solutions(
          'Raise the wait budget with { wait: 30 * Second }',
          'Or use tryAcquire and handle the undefined it returns',
        )
        .reference('@caffeinejs/distlock', ErrLockNotAcquired)
        .build(),
      'ERR_LOCK_NOT_ACQUIRED',
    )
    this.name = 'ErrLockNotAcquired'
  }
}

/**
 * Thrown when a backend grants a key with a fencing token that is not a positive safe integer. The service tries to
 * hand the key back first; when that fails, its error is the `cause`.
 */
export class ErrLockFencingToken extends ErrDistLock {
  constructor(key: string, fencingToken: unknown, options?: ErrorOptions) {
    super(
      errMessage(
        `Cannot acquire lock "${key}": the backend granted it with a fencing token of type "${typeof fencingToken}" that is not a positive safe integer`,
      )
        .solutions(
          'Return a whole number of at least 1 as fencingToken from tryAcquire of the backend, greater on each acquisition of a key',
          'Convert a counter that a database driver returns as text or as a bigint with Number()',
        )
        .reference('@caffeinejs/distlock', ErrLockFencingToken)
        .build(),
      'ERR_LOCK_FENCING_TOKEN',
      options,
    )
    this.name = 'ErrLockFencingToken'
  }
}
