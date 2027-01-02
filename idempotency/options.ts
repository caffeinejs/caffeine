import { MiB, formatBytes, type ByteSize } from '@caffeinejs/std/bytes'
import { Hour, Millisecond, Second, formatDuration, type Duration } from '@caffeinejs/std/duration'
import { errMessage } from '@caffeinejs/std/err'

import { ErrIdempotencyConfiguration } from './errors.js'

/** The settings an idempotency service runs on, resolved. */
export interface IdempotencyOptions {
  /** How long a completed record is replayed. */
  ttl: Duration
  /** How long a lease lasts once it stops being renewed. */
  lockTTL: Duration
  /** How long after the claim renewals, and completion retries, stop. */
  maxLockHold: Duration
  /** The wait carried by `ErrIdempotencyInFlight`, and by HTTP's `Retry-After`. */
  retryAfter: Duration
  /** The bound on each store call, below a third of `lockTTL`. */
  storeTimeout: Duration
  /** Larger outcomes are not stored: a duplicate is told the outcome is unavailable. */
  maxOutcomeSize: ByteSize
}

/** The timings one route, method or call can set for itself, each in place of the instance's. */
export type IdempotentTimings = Partial<Pick<IdempotencyOptions, 'ttl' | 'lockTTL' | 'maxLockHold' | 'retryAfter'>>

export const DEFAULT_IDEMPOTENCY_OPTIONS: Readonly<IdempotencyOptions> = Object.freeze({
  ttl: 24 * Hour,
  lockTTL: 30 * Second,
  maxLockHold: 1 * Hour,
  retryAfter: 1 * Second,
  storeTimeout: 5 * Second,
  maxOutcomeSize: 1 * MiB,
})

/**
 * What `IdempotencyBuilder.config` accepts. In a configuration tree a duration is written as text (`'30s'`) and a
 * size as text or a bare count of bytes (`'1mb'`).
 */
export interface IdempotencyConfig {
  ttl?: Duration
  lockTtl?: Duration
  maxLockHold?: Duration
  retryAfter?: Duration
  storeTimeout?: Duration
  maxOutcomeSize?: ByteSize
}

const DURATIONS = ['ttl', 'lockTTL', 'maxLockHold', 'retryAfter', 'storeTimeout'] as const

/** The longest wait a timer takes: Node fires one set beyond it after 1 ms. */
export const MAX_TIMER_DELAY: Duration = 2_147_483_647 * Millisecond

// The options a timer waits on: the heartbeat (a third of lockTTL), the hold deadline and every store call.
const TIMED = ['lockTTL', 'maxLockHold', 'storeTimeout'] as const

/** `partial` over `base`, validated and frozen. */
export function resolveIdempotencyOptions(
  partial: Partial<IdempotencyOptions>,
  base: Readonly<IdempotencyOptions>,
  subject = 'idempotency',
): Readonly<IdempotencyOptions> {
  const resolved: IdempotencyOptions = {
    ttl: partial.ttl ?? base.ttl,
    lockTTL: partial.lockTTL ?? base.lockTTL,
    maxLockHold: partial.maxLockHold ?? base.maxLockHold,
    retryAfter: partial.retryAfter ?? base.retryAfter,
    storeTimeout: partial.storeTimeout ?? base.storeTimeout,
    maxOutcomeSize: partial.maxOutcomeSize ?? base.maxOutcomeSize,
  }

  for (const name of DURATIONS) {
    const value = resolved[name]
    if (!Number.isFinite(value) || value <= 0) {
      throw invalid(
        `Cannot use ${subject} option ${name}: "${formatDuration(value)}" is not a positive duration`,
        'Pass a positive duration such as 30 * Second',
      )
    }
  }

  for (const name of TIMED) {
    if (resolved[name] > MAX_TIMER_DELAY) {
      throw invalid(
        `Cannot use ${subject} option ${name}: "${formatDuration(resolved[name])}" is longer than a timer can wait ("${formatDuration(MAX_TIMER_DELAY)}")`,
        'Pass a duration up to 24 * Day, such as 1 * Hour',
      )
    }
  }

  if (!Number.isSafeInteger(resolved.maxOutcomeSize) || resolved.maxOutcomeSize < 1) {
    throw invalid(
      `Cannot use ${subject} option maxOutcomeSize: "${formatBytes(resolved.maxOutcomeSize)}" is not a positive whole number of bytes`,
      'Pass a size such as 1 * MiB',
    )
  }

  // A renewal waits on at most two store calls after the beat before it, so the lease is renewed in time only when
  // lockTTL / 3 + 2 * storeTimeout stays below lockTTL.
  if (resolved.storeTimeout * 3 >= resolved.lockTTL) {
    throw invalid(
      `Cannot use ${subject} option storeTimeout: "${formatDuration(resolved.storeTimeout)}" is not below a third of lockTTL "${formatDuration(resolved.lockTTL)}"`,
      'Raise lockTTL above three times storeTimeout, such as lockTTL 30 * Second with storeTimeout 5 * Second',
    )
  }

  return Object.freeze(resolved)
}

function invalid(message: string, solution: string): ErrIdempotencyConfiguration {
  return new ErrIdempotencyConfiguration(
    errMessage(message).solutions(solution).reference('@caffeinejs/idempotency', ErrIdempotencyConfiguration).build(),
  )
}
