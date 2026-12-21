import type { Duration } from '@caffeinejs/std/duration'
import { errMessage } from '@caffeinejs/std/err'

import { ErrIdempotencyConfiguration } from '../../errors.js'
import type {
  IdempotencyAcquireResult,
  IdempotencyClaim,
  IdempotencyCompleteOptions,
  IdempotencyLease,
  IdempotencyStore,
  IdempotencyStoreCallOptions,
} from '../../store.js'

interface Entry {
  fingerprint: string
  owner: string
  outcome: Uint8Array | null
  expiresAt: number
}

/**
 * An {@link IdempotencyStore} that keeps records in the memory of one process.
 *
 * Use it for development and tests: records are not shared between processes and are lost on restart. It never
 * shrinks on its own: an entry is only replaced by a later `acquire` of its key or removed by `release`, never swept.
 */
export class MemoryIdempotencyStore implements IdempotencyStore {
  readonly #entries = new Map<string, Entry>()

  async acquire(claim: IdempotencyClaim, options?: IdempotencyStoreCallOptions): Promise<IdempotencyAcquireResult> {
    throwIfAborted(options)
    const now = Date.now()
    const entry = this.#entries.get(claim.key)

    if (entry !== undefined && entry.expiresAt > now) {
      return entry.outcome === null
        ? { state: 'in-flight', fingerprint: entry.fingerprint }
        : { state: 'completed', fingerprint: entry.fingerprint, outcome: entry.outcome.slice() }
    }

    this.#entries.set(claim.key, {
      fingerprint: claim.fingerprint,
      owner: claim.owner,
      outcome: null,
      expiresAt: now + claim.lockTTL,
    })
    return { state: 'acquired' }
  }

  async extend(lease: IdempotencyLease, lockTTL: Duration, options?: IdempotencyStoreCallOptions): Promise<boolean> {
    throwIfAborted(options)
    const entry = this.#held(lease)
    if (entry === undefined) {
      return false
    }

    entry.expiresAt = Date.now() + lockTTL
    return true
  }

  async complete(
    lease: IdempotencyLease,
    outcome: Uint8Array,
    ttl: Duration,
    options?: IdempotencyCompleteOptions,
  ): Promise<boolean> {
    throwIfAborted(options)
    if (options?.transaction !== undefined) {
      throw new ErrIdempotencyConfiguration(
        errMessage('Cannot complete the idempotency record in a transaction: the memory store has none')
          .solutions(
            'Use a store that joins the transactions of your database, such as PostgresIdempotencyStore from @caffeinejs/idempotency/store/postgres',
          )
          .reference('@caffeinejs/idempotency', ErrIdempotencyConfiguration)
          .build(),
      )
    }

    const entry = this.#entries.get(lease.key)
    if (entry?.owner !== lease.owner) {
      return false
    }

    if (entry.outcome === null) {
      entry.outcome = new Uint8Array(outcome)
      entry.expiresAt = Date.now() + ttl
    }

    return true
  }

  async release(lease: IdempotencyLease, options?: IdempotencyStoreCallOptions): Promise<boolean> {
    throwIfAborted(options)
    if (this.#held(lease) === undefined) {
      return false
    }

    this.#entries.delete(lease.key)
    return true
  }

  #held(lease: IdempotencyLease): Entry | undefined {
    const entry = this.#entries.get(lease.key)
    return entry?.outcome === null && entry.owner === lease.owner ? entry : undefined
  }
}

function throwIfAborted(options: IdempotencyStoreCallOptions | undefined): void {
  if (options?.signal?.aborted) {
    throw options.signal.reason
  }
}
