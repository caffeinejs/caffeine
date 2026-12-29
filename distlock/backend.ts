import { token } from '@caffeinejs/di'
import type { Duration } from '@caffeinejs/std/duration'

/** A lease one holder owns on a key. */
export interface LockLease {
  readonly key: string

  /**
   * Identifies the holder. {@link DistLockBackend.extend} and {@link DistLockBackend.release} must do nothing unless
   * the stored holder id still matches.
   */
  readonly holderID: string

  /**
   * A whole number of at least 1, greater than every one handed out for the key before, however the key was freed.
   * Document what makes the store lose its count: a repeated number lets a stale write through.
   */
  readonly fencingToken: number

  /**
   * Epoch milliseconds after which the holder must treat the lease as gone. The holder compares it with its own clock,
   * so subtract the time spent acquiring and the clock skew the backend tolerates.
   */
  readonly expiresAt: number
}

/** What a lock store implements. Each method makes one attempt: the lock service does the waiting and the retries. */
export interface DistLockBackend {
  /**
   * Makes one attempt: the lease, or `undefined` when the key is held. Keys of up to 500 characters that differ in any
   * character are different keys.
   *
   * @param signal - Aborts when the caller gives up or `backendTimeout` passes.
   */
  tryAcquire(key: string, ttl: Duration, signal?: AbortSignal): Promise<LockLease | undefined>

  /**
   * Extends the key to at least `ttl` from now while its holder ID matches. Resolves the new deadline, or `undefined`
   * when the lease was lost; it must never shorten a lease or recreate a key.
   */
  extend(lease: LockLease, ttl: Duration): Promise<number | undefined>

  /** Releases the key only while the lease's holder ID still matches. Resolves `true` when this call freed the key. */
  release(lease: LockLease): Promise<boolean>

  /** Checks that the store can be used. It is called once at start-up, which fails with what this rejects with. */
  checkOnStart?(): Promise<void>
}

/**
 * A key to bind a backend under, then hand to `.backend(DistLockBackend)`. Nothing binds or resolves it by default.
 */
export const DistLockBackend = token<DistLockBackend>(Symbol.for('@caffeinejs/distlock:dist-lock-backend'))
