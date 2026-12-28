import { formatDuration, type Duration } from '@caffeinejs/std/duration'
import { errMessage } from '@caffeinejs/std/err'

import type { LostReason } from './observability/channels.js'

/** Base error for the distributed lock integration. */
export class ErrDistLock extends Error {
  readonly code: string

  constructor(message: string, code: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'ErrDistLock'
    this.code = code
  }
}

/**
 * Thrown when the feature is installed without a backend or with a setting out of range, when a call passes an empty lock
 * key or a `ttl`, `wait` or `retryDelay` out of range, when the PostgreSQL backend is given a table name that is not an
 * identifier, and when that backend cannot read its table at start-up: the `cause` is what its client rejected with.
 */
export class ErrDistLockConfiguration extends ErrDistLock {
  constructor(message: string, options?: ErrorOptions) {
    super(message, 'ERR_DIST_LOCK_CONFIGURATION', options)
    this.name = 'ErrDistLockConfiguration'
  }
}

/**
 * Thrown when a lock is not granted. `reason` is `taken` when `acquire` or `withLock` spent its whole `wait` budget
 * without taking the key, and `shutdown` when the lock service is disposed and grants no more locks.
 */
export class ErrLockNotAcquired extends ErrDistLock {
  readonly key: string
  /** The `wait` budget the call had, not the time it spent. `0` from `once`, which does not wait. */
  readonly wait: Duration
  readonly reason: 'taken' | 'shutdown'

  constructor(key: string, wait: Duration, reason: 'taken' | 'shutdown' = 'taken') {
    super(
      (reason === 'shutdown'
        ? errMessage(`Cannot acquire lock "${key}": the lock service is shutting down`).solutions(
            'Stop the timers and consumers that take locks before the application closes',
            'Or retry on another instance when error.reason is "shutdown", for example by answering 503',
          )
        : errMessage(`Cannot acquire lock "${key}": still held after ${formatDuration(wait)}`).solutions(
            'Raise the wait budget with { wait: 30 * Second }',
            'Or use tryAcquire and handle the undefined it returns',
          )
      )
        .reference('@caffeinejs/distlock', ErrLockNotAcquired)
        .build(),
      'ERR_LOCK_NOT_ACQUIRED',
    )
    this.name = 'ErrLockNotAcquired'
    this.key = key
    this.wait = wait
    this.reason = reason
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

/** What `Lock.signal` aborts with when the lease is lost, so work that takes the signal stops with this error. */
export class ErrLockLost extends ErrDistLock {
  readonly key: string
  readonly fencingToken: number
  readonly reason: LostReason

  constructor(key: string, fencingToken: number, reason: LostReason) {
    super(
      errMessage(
        reason === 'taken'
          ? `Cannot keep lock ${JSON.stringify(key)}: the backend no longer holds it for this holder, and another holder may have it`
          : `Cannot keep lock ${JSON.stringify(key)}: its lease ran out before a renewal was confirmed, and another holder may take it`,
      )
        .solutions(
          'Raise the lease, such as { ttl: 2 * Minute }, so it outlasts a pause of the process or an outage of the backend',
          'Have the store that takes the writes refuse, in the same step as the write, a lock.fencingToken lower than the last one it accepted',
        )
        .reference('@caffeinejs/distlock', ErrLockLost)
        .build(),
      'ERR_LOCK_LOST',
    )
    this.name = 'ErrLockLost'
    this.key = key
    this.fencingToken = fencingToken
    this.reason = reason
  }
}

/** Which backend call an {@link ErrLockBackendTimeout} gave up on. */
export type LockBackendOperation = 'acquire' | 'extend' | 'release'

/**
 * Thrown when a backend call takes longer than its limit: `backendTimeout`, or for a background renewal a third of the
 * lease when that is shorter. `timeout` is the limit that passed. For an extension that includes the wait for the one
 * before it, so it may have been sent only as it timed out, or never.
 *
 * A call that was sent may still take effect. A key granted after the timeout is handed back, or left to its lease
 * once the lock service is disposed. An extension that answers late is applied.
 */
export class ErrLockBackendTimeout extends ErrDistLock {
  readonly key: string
  readonly operation: LockBackendOperation
  readonly timeout: Duration

  constructor(operation: LockBackendOperation, key: string, timeout: Duration) {
    super(
      errMessage(
        `Cannot ${operation} lock ${JSON.stringify(key)}: the backend call took longer than ${formatDuration(timeout)}`,
      )
        .solutions(
          'Raise the limit with .backendTimeout(...) on the distlock feature, such as .backendTimeout(8 * Second), keeping it below a third of the lease',
        )
        .reference('@caffeinejs/distlock', ErrLockBackendTimeout)
        .build(),
      'ERR_LOCK_BACKEND_TIMEOUT',
    )
    this.name = 'ErrLockBackendTimeout'
    this.key = key
    this.operation = operation
    this.timeout = timeout
  }
}
