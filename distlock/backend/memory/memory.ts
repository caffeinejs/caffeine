import type { Duration } from '@caffeinejs/std/duration'

import type { DistLockBackend, LockLease } from '../../backend.js'
import { systemClock, type LockClock } from '../../clock.js'
import { holderIDs, type HolderNameOptions } from '../../holder.js'

interface Held {
  holderID: string
  expiresAt: number
}

export interface MemoryLockBackendOptions extends HolderNameOptions {
  /** Where the backend reads the time, the runtime's by default. In a test, pass the lock service's. */
  clock?: LockClock
}

// Every this-many `tryAcquire` calls, granted or refused, drops every lapsed key.
const SWEEP_EVERY = 1000

/**
 * Keeps its keys in one process, so it locks only the replicas that share the instance. Use it for tests and for a
 * service that runs a single replica.
 */
export class MemoryLockBackend implements DistLockBackend {
  readonly #held = new Map<string, Held>()
  readonly #clock: LockClock
  readonly #newHolderID: () => string
  #fencingToken = 0
  #acquisitions = 0

  constructor(options?: MemoryLockBackendOptions) {
    this.#clock = options?.clock ?? systemClock
    this.#newHolderID = holderIDs(options)
  }

  /** How many keys the backend stores, lapsed ones it has not dropped yet included. */
  get size(): number {
    return this.#held.size
  }

  async tryAcquire(key: string, ttl: Duration): Promise<LockLease | undefined> {
    const holderID = this.#newHolderID()

    if (++this.#acquisitions % SWEEP_EVERY === 0) {
      this.#sweep()
    }

    if (this.#live(key) !== undefined) {
      return undefined
    }

    const lease = {
      key,
      holderID,
      fencingToken: ++this.#fencingToken,
      expiresAt: this.#clock.now() + ttl,
    }
    this.#held.set(key, { holderID: lease.holderID, expiresAt: lease.expiresAt })

    return lease
  }

  extend(lease: LockLease, ttl: Duration): Promise<number | undefined> {
    const held = this.#live(lease.key)
    if (held === undefined || held.holderID !== lease.holderID) {
      return Promise.resolve(undefined)
    }

    held.expiresAt = Math.max(held.expiresAt, this.#clock.now() + ttl)

    return Promise.resolve(held.expiresAt)
  }

  release(lease: LockLease): Promise<boolean> {
    const held = this.#live(lease.key)
    if (held === undefined || held.holderID !== lease.holderID) {
      return Promise.resolve(false)
    }

    this.#held.delete(lease.key)

    return Promise.resolve(true)
  }

  // Expiry is lazy: a lapsed key is indistinguishable from a free one. It is dropped when it is asked for, and every
  // lapsed key once every 1000 `tryAcquire` calls, so keys nobody asks about again do not pile up.
  #live(key: string): Held | undefined {
    const held = this.#held.get(key)
    if (held === undefined) {
      return undefined
    }

    if (this.#clock.now() >= held.expiresAt) {
      this.#held.delete(key)
      return undefined
    }

    return held
  }

  #sweep(): void {
    const now = this.#clock.now()
    for (const [key, held] of this.#held) {
      if (now >= held.expiresAt) {
        this.#held.delete(key)
      }
    }
  }
}
