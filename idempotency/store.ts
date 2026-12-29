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
 * Where idempotency records live: a lease while the work runs, then the outcome a duplicate replays. Check an
 * implementation with `idempotencyStoreContract` from `@caffeinejs/idempotency/testing`.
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
