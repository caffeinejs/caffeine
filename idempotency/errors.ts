import { formatDuration, type Duration } from '@caffeinejs/std/duration'
import { errMessage } from '@caffeinejs/std/err'

import type { IdempotentFailure } from './idempotency.js'

/** A store call the service makes. */
export type IdempotencyStoreOperation = 'acquire' | 'extend' | 'complete' | 'release'

/** Base error of `@caffeinejs/idempotency`. */
export class ErrIdempotency extends Error {
  readonly code: string

  constructor(message: string, code: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'ErrIdempotency'
    this.code = code
  }
}

/** Thrown when the feature, a plugin, a decorator or a call is given a setting that cannot work. */
export class ErrIdempotencyConfiguration extends ErrIdempotency {
  constructor(message: string) {
    super(message, 'ERR_IDEMPOTENCY_CONFIGURATION')
    this.name = 'ErrIdempotencyConfiguration'
  }
}

/** Thrown before any store call when the key is not 1 to 255 printable ASCII characters. */
export class ErrIdempotencyKeyInvalid extends ErrIdempotency {
  constructor(reason: string) {
    super(
      errMessage(`Cannot use the idempotency key: ${reason}`)
        .solutions('Send a key of 1 to 255 printable ASCII characters, such as a UUID')
        .reference('@caffeinejs/idempotency', ErrIdempotencyKeyInvalid)
        .build(),
      'ERR_IDEMPOTENCY_KEY_INVALID',
    )
    this.name = 'ErrIdempotencyKeyInvalid'
  }
}

/** Thrown when a key comes back with a fingerprint other than the one it was first used with. */
export class ErrIdempotencyKeyReused extends ErrIdempotency {
  constructor() {
    super(
      errMessage('Cannot run the operation: its idempotency key was already used for a different request')
        .solutions('Send a new idempotency key for a different request')
        .reference('@caffeinejs/idempotency', ErrIdempotencyKeyReused)
        .build(),
      'ERR_IDEMPOTENCY_KEY_REUSED',
    )
    this.name = 'ErrIdempotencyKeyReused'
  }
}

/** Thrown when another call with the same key holds the lease. Retry after {@link retryAfter}. */
export class ErrIdempotencyInFlight extends ErrIdempotency {
  readonly retryAfter: Duration

  constructor(retryAfter: Duration) {
    super(
      errMessage('Cannot run the operation: a call with the same idempotency key is still running')
        .solutions(`Retry the call with the same key after ${formatDuration(retryAfter)}`)
        .reference('@caffeinejs/idempotency', ErrIdempotencyInFlight)
        .build(),
      'ERR_IDEMPOTENCY_IN_FLIGHT',
    )
    this.name = 'ErrIdempotencyInFlight'
    this.retryAfter = retryAfter
  }
}

/** Thrown when an execution completes after its lease was taken over, or a second time. */
export class ErrIdempotencyLeaseLost extends ErrIdempotency {
  constructor() {
    super(
      errMessage('Cannot complete the operation: this call no longer holds an open lease on its idempotency key')
        .solutions('Look up what the operation did by its key before deciding to run it again')
        .reference('@caffeinejs/idempotency', ErrIdempotencyLeaseLost)
        .build(),
      'ERR_IDEMPOTENCY_LEASE_LOST',
    )
    this.name = 'ErrIdempotencyLeaseLost'
  }
}

/** Thrown when a store call rejects or does not answer within `storeTimeout`. */
export class ErrIdempotencyStore extends ErrIdempotency {
  readonly operation: IdempotencyStoreOperation
  /** Whether the call was cut at `storeTimeout`, rather than rejected by the store. */
  readonly timedOut: boolean

  constructor(operation: IdempotencyStoreOperation, options: { cause?: unknown; timeout?: Duration }) {
    const timedOut = options.timeout !== undefined
    super(
      errMessage(
        timedOut
          ? `Cannot ${operation} the idempotency record: the store did not answer within ${formatDuration(options.timeout!)}`
          : `Cannot ${operation} the idempotency record: the store failed`,
      )
        .solutions(
          timedOut
            ? 'Raise storeTimeout with .storeTimeout(...), keeping it below a third of lockTTL'
            : "Fix the store client's connection named in the error's cause",
        )
        .reference('@caffeinejs/idempotency', ErrIdempotencyStore)
        .build(),
      'ERR_IDEMPOTENCY_STORE',
      options.cause === undefined ? undefined : { cause: options.cause },
    )
    this.name = 'ErrIdempotencyStore'
    this.operation = operation
    this.timedOut = timedOut
  }
}

/**
 * Thrown when a stored outcome cannot be read: no configured secret opens it, encryption changed, or the configured
 * codec cannot decode it. A decode failure is the `cause`.
 */
export class ErrIdempotencyRecordUnreadable extends ErrIdempotency {
  constructor(options?: { cause?: unknown }) {
    super(
      errMessage(
        'Cannot read the stored outcome of the idempotency key: it cannot be opened with the configured encryption secrets, or decoded with the configured codec',
      )
        .solutions(
          'Keep every secret that sealed live records in EncryptedIdempotencyStore, the new one first',
          'Keep passing a codec option that still decodes the records written before, until their ttl ends',
        )
        .reference('@caffeinejs/idempotency', ErrIdempotencyRecordUnreadable)
        .build(),
      'ERR_IDEMPOTENCY_RECORD_UNREADABLE',
      options?.cause === undefined ? undefined : { cause: options.cause },
    )
    this.name = 'ErrIdempotencyRecordUnreadable'
  }
}

/** Thrown for a duplicate of a call that completed with an outcome too large, or impossible, to store. */
export class ErrIdempotencyOutcomeUnavailable extends ErrIdempotency {
  constructor() {
    super(
      errMessage('Cannot replay the operation: it completed, and its outcome was not stored')
        .solutions(
          'Look up what the operation did by its key before running it again',
          'Use a new idempotency key only for a new operation',
        )
        .reference('@caffeinejs/idempotency', ErrIdempotencyOutcomeUnavailable)
        .build(),
      'ERR_IDEMPOTENCY_OUTCOME_UNAVAILABLE',
    )
    this.name = 'ErrIdempotencyOutcomeUnavailable'
  }
}

/** Thrown for a duplicate of a call that failed, when its failure was stored. {@link failure} is what it threw. */
export class ErrIdempotentOperationFailed extends ErrIdempotency {
  readonly failure: IdempotentFailure

  constructor(failure: IdempotentFailure) {
    super(
      errMessage(`Cannot run the operation: the first call with this idempotency key failed with ${failure.name}`)
        .solutions(
          'Look up what the operation did by its key before running it again',
          'Use a new idempotency key only for a new operation',
          'Or pass storeIf to release failures known to have had no effect',
        )
        .reference('@caffeinejs/idempotency', ErrIdempotentOperationFailed)
        .build(),
      'ERR_IDEMPOTENT_OPERATION_FAILED',
    )
    this.name = 'ErrIdempotentOperationFailed'
    this.failure = failure
  }
}
