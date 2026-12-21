import { token } from '@caffeinejs/di'
import type { Duration } from '@caffeinejs/std/duration'

/** The lease one caller holds on a record key. */
export interface IdempotencyLease {
  /** The record key: an opaque string of at most 64 characters. */
  readonly key: string
  /** A token unique to the caller holding the lease. */
  readonly owner: string
}

/** What {@link IdempotencyStore.acquire} asks for: a lease on `key` for `owner`, for `lockTTL`. */
export interface IdempotencyClaim extends IdempotencyLease {
  /** What tells this call apart from another with the same key. Stored with the lease and the outcome. */
  readonly fingerprint: string
  readonly lockTTL: Duration
}

export interface IdempotencyStoreCallOptions {
  /** The caller's bound on the call. A call given an already aborted signal rejects without doing anything. */
  signal?: AbortSignal
}

export interface IdempotencyCompleteOptions extends IdempotencyStoreCallOptions {
  /**
   * What the caller passed to `complete`, unchanged: each store says what it accepts. The write joins it, and a store
   * that has none rejects.
   */
  transaction?: unknown
}

/** What {@link IdempotencyStore.acquire} found. */
export type IdempotencyAcquireResult =
  | { readonly state: 'acquired' }
  | { readonly state: 'in-flight'; readonly fingerprint: string }
  | { readonly state: 'completed'; readonly fingerprint: string; readonly outcome: Uint8Array }

/**
 * Where idempotency records live: a lease while the work runs, then the outcome a duplicate replays.
 *
 * Every implementation keeps this contract, which `idempotencyStoreContract` from
 * `@caffeinejs/idempotency/testing` checks:
 *
 * - `acquire` is atomic. It takes a key that has no record, a lapsed lease, or an expired completed record, and
 *   answers `acquired`. A live lease answers `in-flight`; a live completed record answers `completed`. Both carry
 *   the fingerprint stored with the record.
 * - A lease belongs to its owner until another `acquire` takes the key, lapsed or not. `extend`, `complete` and
 *   `release` succeed and answer `true` exactly when the record is still that owner's lease, and otherwise change
 *   nothing and answer `false`, with one exception: `complete` without a `transaction` also answers `true`, and
 *   changes nothing, when that same owner already completed the record. With a `transaction` it answers `false`
 *   there, so the caller rolls back. So a holder that was slow, but that nobody replaced, can still complete.
 * - `complete` turns the lease into a completed record kept for `ttl` from when it becomes visible to other callers.
 *   `extend` sets the lease to lapse `lockTTL` from now. `release` removes the lease.
 * - `key` is an opaque string of at most 64 characters; `outcome` is opaque bytes, returned unchanged.
 * - `acquire` may reject with `ErrIdempotencyRecordUnreadable` for a completed record it cannot read; that error
 *   reaches the caller unchanged.
 * - The signal is the caller's bound on the call: a call given an already aborted one rejects without doing
 *   anything.
 * - `complete` given a `transaction` writes inside it, so the record commits or rolls back with it. A store that
 *   cannot join the transaction rejects rather than writing outside it.
 */
export interface IdempotencyStore {
  acquire(claim: IdempotencyClaim, options?: IdempotencyStoreCallOptions): Promise<IdempotencyAcquireResult>
  extend(lease: IdempotencyLease, lockTTL: Duration, options?: IdempotencyStoreCallOptions): Promise<boolean>
  complete(
    lease: IdempotencyLease,
    outcome: Uint8Array,
    ttl: Duration,
    options?: IdempotencyCompleteOptions,
  ): Promise<boolean>
  release(lease: IdempotencyLease, options?: IdempotencyStoreCallOptions): Promise<boolean>
}

/**
 * A key to bind a store under, then hand to `.store(IdempotencyStore)`. Nothing binds or resolves it by default.
 */
export const IdempotencyStore = token<IdempotencyStore>(Symbol.for('@caffeinejs/idempotency:idempotency-store'))
