import { createHash } from 'node:crypto'

import type { Duration } from '@caffeinejs/std/duration'

import { withStoreSignal } from './store_signal.js'

/** A key taken, held until it is released or the lock lets it lapse. */
export interface HTTPCacheLease {
  /** Gives the key back. Must do nothing once the lease lapsed and another holder took the key. */
  release(): Promise<unknown>
}

/**
 * Mutual exclusion across the replicas that share one store, so that they share a handler run. The lock decides how
 * long it waits, how long a lease lasts and whether it renews one.
 */
export interface HTTPCacheLock {
  /** Waits until `key` is free and takes it. Rejects when the lock gives up, and should reject when `signal` aborts. */
  acquire(key: string, options: { signal: AbortSignal }): Promise<HTTPCacheLease>
}

const LOCK_KEY_PREFIX = 'http-cache:'

/** The lock key of a store key: fixed length, and nothing of the request in clear. */
export function lockKey(storeKey: string): string {
  return LOCK_KEY_PREFIX + createHash('sha256').update(storeKey).digest('base64url')
}

/** Takes the lock, bounded by `signal` and `timeout`, and releases a lease granted after that. */
export function acquireLock(
  lock: HTTPCacheLock,
  key: string,
  signal: AbortSignal,
  timeout: Duration,
  onReleaseError: (error: unknown) => void,
): Promise<HTTPCacheLease> {
  let attempt: Promise<HTTPCacheLease> | undefined
  const bounded = withStoreSignal('lock', signal, timeout, s => {
    // `s` is set: `withStoreSignal` makes one whenever `timeout` is.
    attempt = lock.acquire(key, { signal: s! })
    return attempt
  })

  bounded.catch(() => {
    attempt?.then(
      lease => {
        releaseLock(lease).catch(onReleaseError)
      },
      () => undefined,
    )
  })

  return bounded
}

/** Releases a lease, with no timeout. */
export function releaseLock(lease: HTTPCacheLease): Promise<unknown> {
  return Promise.try(() => lease.release())
}
