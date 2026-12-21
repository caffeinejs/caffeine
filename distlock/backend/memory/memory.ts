import { randomUUID } from 'node:crypto'

import type { Duration } from '@caffeinejs/std/duration'

import type { DistLockBackend, LockLease } from '../../backend.js'

interface Held {
  holderID: string
  expiresAt: number
}

/**
 * A backend that keeps its keys in one process.
 *
 * It is a real lock only for the replicas sharing the instance — which is one, unless a test wires two
 * applications to the same object. Use it for tests and for a deployment that genuinely runs a single
 * replica; anything else needs a backend backed by something the replicas share.
 *
 * Its fencing tokens come from one counter per instance and start again at 1 in a new one. A store that kept the last
 * token of an earlier process refuses the writes of the next while its numbers are lower, and once the counter
 * reaches that token it cannot tell the holders of the two processes apart.
 */
export class MemoryLockBackend implements DistLockBackend {
  readonly #held = new Map<string, Held>()
  #fencingToken = 0

  tryAcquire(key: string, ttl: Duration): Promise<LockLease | undefined> {
    if (this.#live(key) !== undefined) {
      return Promise.resolve(undefined)
    }

    const lease = { key, holderID: randomUUID(), fencingToken: ++this.#fencingToken, expiresAt: Date.now() + ttl }
    this.#held.set(key, { holderID: lease.holderID, expiresAt: lease.expiresAt })

    return Promise.resolve(lease)
  }

  extend(lease: LockLease, ttl: Duration): Promise<LockLease | undefined> {
    const held = this.#live(lease.key)
    if (held === undefined || held.holderID !== lease.holderID) {
      return Promise.resolve(undefined)
    }

    held.expiresAt = Math.max(held.expiresAt, Date.now() + ttl)

    return Promise.resolve({
      key: lease.key,
      holderID: lease.holderID,
      fencingToken: lease.fencingToken,
      expiresAt: held.expiresAt,
    })
  }

  release(lease: LockLease): Promise<void> {
    const held = this.#live(lease.key)
    if (held !== undefined && held.holderID === lease.holderID) {
      this.#held.delete(lease.key)
    }

    return Promise.resolve()
  }

  // Expiry is lazy: a lapsed key is indistinguishable from a free one, and dropping it on read keeps the map
  // from growing for keys nobody asks about again.
  #live(key: string): Held | undefined {
    const held = this.#held.get(key)
    if (held === undefined) {
      return undefined
    }

    if (Date.now() >= held.expiresAt) {
      this.#held.delete(key)
      return undefined
    }

    return held
  }
}
