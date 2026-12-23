import type { Duration } from '@caffeinejs/std/duration'

import type { DistLockBackend, LockLease } from './backend.js'
import { MemoryLockBackend } from './backend/memory/index.js'
import type { LockBackendOperation } from './errors.js'

/** Follows a promise without awaiting it, so a test can see whether it settled while it drives the clock. */
export function track<T>(promise: Promise<T>): {
  readonly settled: boolean
  readonly value?: T
  readonly error?: unknown
} {
  const tracked: { settled: boolean; value?: T; error?: unknown } = { settled: false }
  promise.then(
    value => {
      tracked.settled = true
      tracked.value = value
    },
    (error: unknown) => {
      tracked.settled = true
      tracked.error = error
    },
  )

  return tracked
}

/** A backend whose failures a test switches on: a key taken behind the holder's back, or a backend that is down. */
export class FaultyBackend implements DistLockBackend {
  stolen = false
  failAcquire = false
  failExtend = false
  failRelease = false

  /** When set, replaces the fencing token of every lease `tryAcquire` hands out. */
  forgedFencingToken: unknown = undefined

  readonly #inner = new MemoryLockBackend()

  tryAcquire(key: string, ttl: Duration): Promise<LockLease | undefined> {
    if (this.failAcquire) {
      return Promise.reject(new Error('backend down'))
    }

    return this.#inner
      .tryAcquire(key, ttl)
      .then(lease =>
        lease === undefined || this.forgedFencingToken === undefined
          ? lease
          : { ...lease, fencingToken: this.forgedFencingToken as number },
      )
  }

  extend(lease: LockLease, ttl: Duration): Promise<LockLease | undefined> {
    if (this.failExtend) {
      return Promise.reject(new Error('backend down'))
    }

    return this.stolen ? Promise.resolve(undefined) : this.#inner.extend(lease, ttl)
  }

  release(lease: LockLease): Promise<void> {
    if (this.failRelease) {
      return Promise.reject(new Error('backend down'))
    }

    return this.#inner.release(lease)
  }
}

/**
 * Holds every call of an operation in `stalled` until the test answers it, then answers as the memory backend does.
 * Records what reached it, and can rotate the holder id on every extension or report the key taken.
 */
export class StalledBackend implements DistLockBackend {
  readonly stalled = new Set<LockBackendOperation>()
  readonly sent: Record<LockBackendOperation, number> = { acquire: 0, extend: 0, release: 0 }
  /** The signal each `tryAcquire` got, `undefined` included. */
  readonly signals: Array<AbortSignal | undefined> = []
  /** The `ttl` each `extend` got. */
  readonly ttls: Duration[] = []
  /** The holder id each `extend` and `release` was sent with. */
  readonly holderIDs: Record<'extend' | 'release', string[]> = { extend: [], release: [] }
  failRelease = false
  /** Every extension answers with a new holder id: `<id>#1`, `<id>#2`, … */
  rotate = false
  /** Every extension answers that the key is gone. */
  stolen = false

  readonly #inner = new MemoryLockBackend()
  readonly #gates: Record<LockBackendOperation, Array<() => void>> = { acquire: [], extend: [], release: [] }
  readonly #waiters: Record<LockBackendOperation, Array<() => void>> = { acquire: [], extend: [], release: [] }
  #rotations = 0

  /** Answers every call of `operation` held so far. */
  answer(operation: LockBackendOperation): void {
    for (const open of this.#gates[operation].splice(0)) {
      open()
    }
  }

  /**
   * Resolves when the next call of `operation` reaches the backend, before it is held. Only calls made after this is
   * called count: call it before the step that makes the call.
   */
  nextCall(operation: LockBackendOperation): Promise<void> {
    return new Promise(resolve => {
      this.#waiters[operation].push(resolve)
    })
  }

  async tryAcquire(key: string, ttl: Duration, signal?: AbortSignal): Promise<LockLease | undefined> {
    this.signals.push(signal)
    await this.#reach('acquire')

    return this.#inner.tryAcquire(key, ttl)
  }

  async extend(lease: LockLease, ttl: Duration): Promise<LockLease | undefined> {
    this.ttls.push(ttl)
    this.holderIDs.extend.push(lease.holderID)
    await this.#reach('extend')

    if (this.stolen) {
      return undefined
    }

    const next = await this.#inner.extend({ ...lease, holderID: baseID(lease.holderID) }, ttl)
    if (next === undefined || !this.rotate) {
      return next
    }

    return { ...next, holderID: `${baseID(lease.holderID)}#${++this.#rotations}` }
  }

  async release(lease: LockLease): Promise<void> {
    this.holderIDs.release.push(lease.holderID)
    await this.#reach('release')

    if (this.failRelease) {
      throw new Error('backend down')
    }

    return this.#inner.release({ ...lease, holderID: baseID(lease.holderID) })
  }

  // Counts the call, wakes whoever waits for it, then holds it when its operation is stalled.
  async #reach(operation: LockBackendOperation): Promise<void> {
    this.sent[operation] += 1

    for (const resolve of this.#waiters[operation].splice(0)) {
      resolve()
    }

    if (this.stalled.has(operation)) {
      await new Promise<void>(resolve => {
        this.#gates[operation].push(resolve)
      })
    }
  }
}

function baseID(holderID: string): string {
  return holderID.split('#', 1)[0]
}
