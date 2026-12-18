import { createHash } from 'node:crypto'

import { type Duration, Millisecond } from '@caffeinejs/std/duration'

import { withStoreSignal } from './store_signal.js'

/** A lease on one key, held until it is released or its `ttl` lapses. */
export interface HTTPCacheLease {
  /** Gives the key back. Must do nothing once the lease lapsed and another holder took the key. */
  release(): Promise<void>
}

/**
 * Mutual exclusion across the replicas that share one store, so the misses that overlap one handler run are answered
 * by that run.
 *
 * One attempt per call, never a wait: the cache waits itself, reading the store between attempts. Keys are
 * `http-cache:` and a hash, never a URL. A `DistLock` from `@caffeinejs/distlock` is one as it is.
 */
export interface HTTPCacheLock {
  /** The lease, or `undefined` when another holder has the key. */
  tryAcquire(key: string, options: { ttl: Duration; signal?: AbortSignal }): Promise<HTTPCacheLease | undefined>
}

const LOCK_KEY_PREFIX = 'http-cache:'
const RETRY_DELAY = 50 * Millisecond
const RETRY_JITTER = 0.5

/** The lock key of a store key: fixed length, and nothing of the request in clear. */
export function lockKey(storeKey: string): string {
  return LOCK_KEY_PREFIX + createHash('sha256').update(storeKey).digest('base64url')
}

/** One attempt, bounded by `signal` and `timeout`. Rejects as the lock or `withStoreSignal` rejects. */
export function tryLock(
  lock: HTTPCacheLock,
  key: string,
  ttl: Duration,
  signal: AbortSignal,
  timeout: Duration | undefined,
): Promise<HTTPCacheLease | undefined> {
  return withStoreSignal('lock', signal, timeout, s => Promise.try(() => lock.tryAcquire(key, { ttl, signal: s })))
}

/** Releases, bounded by `timeout` alone: the next replica waits on it, whatever became of the request. */
export function releaseLock(lease: HTTPCacheLease, timeout: Duration | undefined): Promise<void> {
  return withStoreSignal('lock', undefined, timeout, () => Promise.try(() => lease.release()))
}

/**
 * The pause before the next attempt: `RETRY_DELAY` and up to half of it again at random, so replicas waiting on one
 * holder do not ask on the same tick. `false` when `signal` aborted first.
 */
export function pauseFor(signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) {
    return Promise.resolve(false)
  }

  return new Promise(resolve => {
    // `Math.random` is jitter, not security.
    const timer = setTimeout(
      () => {
        signal.removeEventListener('abort', onAbort)
        resolve(true)
      },
      RETRY_DELAY * (1 + Math.random() * RETRY_JITTER),
    )
    timer.unref()

    function onAbort() {
      clearTimeout(timer)
      signal.removeEventListener('abort', onAbort)
      resolve(false)
    }

    signal.addEventListener('abort', onAbort, { once: true })
  })
}
