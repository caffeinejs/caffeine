import { token } from '@caffeinejs/di'
import type { Duration } from '@caffeinejs/std/duration'

/**
 * A lease one holder owns on a key.
 *
 * The holder id is what makes a release safe: a holder whose lease already lapsed must not be able to unlock the
 * replica that took the key over.
 */
export interface LockLease {
  readonly key: string

  /**
   * Identifies the holder. {@link DistLockBackend.extend} and {@link DistLockBackend.release} must do nothing unless
   * the stored holder id still matches.
   */
  readonly holderID: string

  /**
   * A whole number of at least 1, greater than every one this backend handed out for the key before, however the key
   * was freed: by a release or by its lease running out.
   *
   * {@link DistLockBackend.tryAcquire} draws it in the same atomic step that takes the key. It keeps growing for as
   * long as the backend's store keeps its state. A backend documents what loses that state, because a number handed
   * out twice lets a store that compares them accept a stale write.
   */
  readonly fencingToken: number

  /**
   * Epoch milliseconds after which the holder must treat the lease as gone.
   *
   * The backend computes it, not the caller. One that spends real time acquiring — a quorum round across
   * several nodes — subtracts what it spent and its own clock-drift budget, so this is the validity a caller
   * may rely on rather than `now + ttl`.
   *
   * The holder compares it against its own clock, so a backend whose clock runs ahead of the holder's leaves
   * the holder believing a lapsed lease is still good. A backend that stamps this from its own clock should
   * subtract the skew it tolerates.
   */
  readonly expiresAt: number
}

/**
 * The service-provider interface one locking technology implements.
 *
 * It is deliberately single-shot: waiting, retrying, backoff and jitter live in the lock service, so a
 * backend is only ever asked to make one attempt. A single-instance adapter is then one script that writes
 * the key if absent and increments a counter, plus a compare-and-delete and a compare-and-expire script; a
 * quorum implementation does its rounds, its minority cleanup and its drift arithmetic inside
 * {@link tryAcquire} and reports the outcome through {@link LockLease.expiresAt}.
 */
export interface DistLockBackend {
  /**
   * One attempt, no waiting: the lease, or `undefined` when the key is already held. `signal` aborts when the caller
   * gives up or when the lock service's `backendTimeout` passes.
   *
   * Two keys that differ in any character, such as case, a space or Unicode form, are two keys, for keys of up to 500
   * characters. A `ttl` can be weeks, more milliseconds than a signed 32-bit number holds.
   */
  tryAcquire(key: string, ttl: Duration, signal?: AbortSignal): Promise<LockLease | undefined>

  /**
   * Sets the key's validity to at least `ttl` from now, only while its holder id still matches: a key with more time
   * left keeps it. It resolves the new deadline, in the terms of {@link LockLease.expiresAt} and never earlier than the
   * one passed in. `undefined` means the lease was lost.
   *
   * It is compare-and-expire, never a write that could put the key back: a key that lapsed or was released
   * stays gone, and this reports the loss instead. A renewal can be in flight when its holder releases, and
   * one that recreated the key would leave it taken for a whole further lease with nobody holding it.
   *
   * A call can arrive while an earlier one for the same lease is unanswered, and they can land in any order.
   * `lease.expiresAt` can then be older than what is stored: the stored validity is what an extension never shortens.
   */
  extend(lease: LockLease, ttl: Duration): Promise<number | undefined>

  /**
   * Releases the key only while the lease's holder id still matches. It resolves `true` when this call freed the key,
   * and `false` when the lease had run out, the key was gone or another holder has it.
   */
  release(lease: LockLease): Promise<boolean>

  /**
   * Checks that the store can be used. The feature calls it once as an application starts, before the components that
   * inject the lock service bootstrap, and start-up fails with what it rejects with. Leave it out when there is nothing
   * to check. `backendTimeout` does not bound it.
   */
  checkOnStart?(): Promise<void>
}

/**
 * A key to bind a backend under, then hand to `.backend(DistLockBackend)`. Nothing binds or resolves it by default.
 */
export const DistLockBackend = token<DistLockBackend>(Symbol.for('@caffeinejs/distlock:dist-lock-backend'))
