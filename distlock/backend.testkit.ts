import { randomUUID } from 'node:crypto'

import { Millisecond, Second, type Duration } from '@caffeinejs/std/duration'
import { describe, expect, it } from 'vitest'

import type { DistLockBackend, LockLease } from './backend.js'
import { MemoryLockBackend } from './backend/memory/index.js'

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
 * What every {@link DistLockBackend} owes a fencing token, stated once. `factory` hands back a backend; `elapse`
 * lets `ms` pass on the clock its leases run out by.
 */
export function describeFencingTokenContract(
  name: string,
  factory: () => DistLockBackend,
  elapse: (ms: number) => void | Promise<void>,
): void {
  describe(`${name}: fencing token contract`, () => {
    it('grants a free key with a fencing token that is a positive safe integer', async () => {
      const backend = factory()
      const lease = (await backend.tryAcquire(`fencing:${randomUUID()}`, 5 * Second))!

      expect(Number.isSafeInteger(lease.fencingToken)).toBe(true)
      expect(lease.fencingToken).toBeGreaterThanOrEqual(1)

      await backend.release(lease)
    })

    it('gives the next holder a greater fencing token after a release', async () => {
      const backend = factory()
      const key = `fencing:${randomUUID()}`
      const first = (await backend.tryAcquire(key, 5 * Second))!
      await backend.release(first)

      const second = (await backend.tryAcquire(key, 5 * Second))!

      expect(second.fencingToken).toBeGreaterThan(first.fencingToken)

      await backend.release(second)
    })

    it('keeps the fencing token a lease was acquired with when it extends', async () => {
      const backend = factory()
      const lease = (await backend.tryAcquire(`fencing:${randomUUID()}`, 5 * Second))!

      const extended = (await backend.extend(lease, 5 * Second))!

      expect(extended.fencingToken).toBe(lease.fencingToken)

      await backend.release(extended)
    })

    it('gives the holder that takes over a lapsed key a greater fencing token', async () => {
      const backend = factory()
      const key = `fencing:${randomUUID()}`
      const first = (await backend.tryAcquire(key, 100 * Millisecond))!
      await elapse(150)

      const second = (await backend.tryAcquire(key, 5 * Second))!

      expect(second.fencingToken).toBeGreaterThan(first.fencingToken)

      await backend.release(second)
    })
  })
}
