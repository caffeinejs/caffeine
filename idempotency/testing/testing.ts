import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'

import { KiB } from '@caffeinejs/std/bytes'
import { Second, type Duration } from '@caffeinejs/std/duration'

import type { IdempotencyLease, IdempotencyStore } from '../store.js'

/** A store under test, with the means to move its clock and, where it has one, to open a transaction. */
export interface IdempotencyStoreHarness {
  readonly store: IdempotencyStore
  /** Moves the store's clock forward. */
  elapse(d: Duration): Promise<void>
  /** Runs `fn` in a transaction of the store's technology; a rejection rolls back. Omitted by a store without one. */
  transaction?<T>(fn: (transaction: unknown) => Promise<T>): Promise<T>
  close?(): Promise<void>
}

/** One check of the store contract. */
export interface IdempotencyStoreContractCase {
  readonly name: string
  run(): Promise<void>
}

const lockTTL = 30 * Second
const ttl = 60 * Second

const newKey = (): string => randomBytes(32).toString('hex')
const newOwner = (): string => randomUUID()

class RollbackMarker extends Error {}

/**
 * Returns the checks every {@link IdempotencyStore} must pass, for the runner to register.
 *
 * Each case calls `harness` for a store of its own and closes it when it ends, so cases share nothing. A case that
 * needs a transaction passes without checking anything on a harness that has none, and the case that refuses a
 * transaction passes on a harness that has one.
 *
 * @example
 * ```ts
 * for (const c of idempotencyStoreContract(harness)) it(c.name, () => c.run())
 * ```
 * @param options.concurrency - How many simultaneous `acquire` calls the race case makes. Defaults to 16.
 */
export function idempotencyStoreContract(
  harness: () => IdempotencyStoreHarness | Promise<IdempotencyStoreHarness>,
  options: { concurrency?: number } = {},
): IdempotencyStoreContractCase[] {
  const concurrency = options.concurrency ?? 16

  const define = (name: string, body: (h: IdempotencyStoreHarness) => Promise<void>): IdempotencyStoreContractCase => ({
    name,
    async run() {
      const h = await harness()
      try {
        await body(h)
      } finally {
        await h.close?.()
      }
    },
  })

  const claim = (lease: IdempotencyLease, fingerprint: string) => ({ ...lease, fingerprint, lockTTL })

  const lease = (): IdempotencyLease => ({ key: newKey(), owner: newOwner() })

  return [
    define('acquires a free key', async ({ store }) => {
      const l = lease()

      assert.deepEqual(await store.acquire(claim(l, 'fp-1')), { state: 'acquired' })
    }),

    define('answers in-flight with the first fingerprint while the lease lives', async h => {
      const { store } = h
      const l = lease()
      await store.acquire(claim(l, 'fp-1'))
      await h.elapse(lockTTL / 2)

      assert.deepEqual(await store.acquire(claim({ key: l.key, owner: newOwner() }, 'fp-2')), {
        state: 'in-flight',
        fingerprint: 'fp-1',
      })
    }),

    define('answers completed with the first fingerprint and the exact outcome', async ({ store }) => {
      const l = lease()
      const outcome = randomBytes(32)
      await store.acquire(claim(l, 'fp-1'))
      assert.equal(await store.complete(l, outcome, ttl), true)

      const found = await store.acquire(claim({ key: l.key, owner: newOwner() }, 'fp-2'))

      assert.equal(found.state, 'completed')
      assert.ok(found.state === 'completed')
      assert.equal(found.fingerprint, 'fp-1')
      assert.deepEqual(Buffer.from(found.outcome), Buffer.from(outcome))
    }),

    define('answers true to the owner repeating a complete, and keeps the first outcome', async h => {
      const { store } = h
      const l = lease()
      await store.acquire(claim(l, 'fp-1'))
      assert.equal(await store.complete(l, new Uint8Array([1]), ttl), true)
      await h.elapse(ttl * 0.6)

      assert.equal(await store.complete(l, new Uint8Array([2]), ttl), true)
      assert.equal(await store.extend(l, lockTTL), false)
      assert.equal(await store.release(l), false)

      const found = await store.acquire(claim({ key: l.key, owner: newOwner() }, 'fp-1'))
      assert.ok(found.state === 'completed')
      assert.deepEqual([...found.outcome], [1])

      // The repeat changed nothing: the record expires when it would have.
      await h.elapse(ttl * 0.6)
      assert.deepEqual(await store.acquire(claim({ key: l.key, owner: newOwner() }, 'fp-1')), { state: 'acquired' })
    }),

    define('answers false to a repeated complete once another owner holds or completed the key', async h => {
      const { store } = h
      const lapsed = lease()
      const next: IdempotencyLease = { key: lapsed.key, owner: newOwner() }
      await store.acquire(claim(lapsed, 'fp-1'))
      await h.elapse(lockTTL + Second)
      assert.deepEqual(await store.acquire(claim(next, 'fp-1')), { state: 'acquired' })
      assert.equal(await store.complete(next, new Uint8Array([2]), ttl), true)

      assert.equal(await store.complete(lapsed, new Uint8Array([1]), ttl), false)
      const found = await store.acquire(claim({ key: lapsed.key, owner: newOwner() }, 'fp-1'))
      assert.ok(found.state === 'completed')
      assert.deepEqual([...found.outcome], [2])

      const expired = lease()
      await store.acquire(claim(expired, 'fp-1'))
      assert.equal(await store.complete(expired, new Uint8Array([1]), ttl), true)
      await h.elapse(ttl + Second)
      assert.deepEqual(await store.acquire(claim({ key: expired.key, owner: newOwner() }, 'fp-1')), {
        state: 'acquired',
      })

      assert.equal(await store.complete(expired, new Uint8Array([1]), ttl), false)
    }),

    define('answers false to a transactional complete of a record already completed', async h => {
      if (h.transaction === undefined) {
        return
      }
      const l = lease()
      await h.store.acquire(claim(l, 'fp-1'))
      assert.equal(await h.store.complete(l, new Uint8Array([1]), ttl), true)

      const done = await h.transaction(tx => h.store.complete(l, new Uint8Array([2]), ttl, { transaction: tx }))

      assert.equal(done, false)
      const found = await h.store.acquire(claim({ key: l.key, owner: newOwner() }, 'fp-1'))
      assert.ok(found.state === 'completed')
      assert.deepEqual([...found.outcome], [1])
    }),

    define('refuses complete, extend and release from another owner', async ({ store }) => {
      const l = lease()
      const other: IdempotencyLease = { key: l.key, owner: newOwner() }
      await store.acquire(claim(l, 'fp-1'))

      assert.equal(await store.complete(other, new Uint8Array([1]), ttl), false)
      assert.equal(await store.extend(other, lockTTL), false)
      assert.equal(await store.release(other), false)
      assert.equal(await store.complete(l, new Uint8Array([2]), ttl), true)
    }),

    define('frees the key on release', async ({ store }) => {
      const l = lease()
      await store.acquire(claim(l, 'fp-1'))
      assert.equal(await store.release(l), true)

      assert.deepEqual(await store.acquire(claim({ key: l.key, owner: newOwner() }, 'fp-2')), { state: 'acquired' })
    }),

    define('hands a lapsed lease to the next acquire, and fences the first owner', async h => {
      const { store } = h
      const first = lease()
      const second: IdempotencyLease = { key: first.key, owner: newOwner() }
      await store.acquire(claim(first, 'fp-1'))
      await h.elapse(lockTTL + Second)

      assert.deepEqual(await store.acquire(claim(second, 'fp-2')), { state: 'acquired' })
      assert.equal(await store.complete(first, new Uint8Array([1]), ttl), false)
      assert.equal(await store.extend(first, lockTTL), false)
      assert.equal(await store.release(first), false)
      assert.equal(await store.complete(second, new Uint8Array([2]), ttl), true)
    }),

    define("keeps a lapsed lease its owner's until it is taken over", async h => {
      const { store } = h
      const l = lease()
      await store.acquire(claim(l, 'fp-1'))
      await h.elapse(2 * lockTTL)

      assert.equal(await store.complete(l, new Uint8Array([1]), ttl), true)
      assert.equal((await store.acquire(claim({ key: l.key, owner: newOwner() }, 'fp-2'))).state, 'completed')
    }),

    define('extends a lease past its first lockTTL', async h => {
      const { store } = h
      const l = lease()
      await store.acquire(claim(l, 'fp-1'))
      await h.elapse(lockTTL * 0.6)
      assert.equal(await store.extend(l, lockTTL), true)
      await h.elapse(lockTTL * 0.6)

      assert.equal((await store.acquire(claim({ key: l.key, owner: newOwner() }, 'fp-2'))).state, 'in-flight')
    }),

    define('forgets a completed record after ttl', async h => {
      const { store } = h
      const l = lease()
      await store.acquire(claim(l, 'fp-1'))
      assert.equal(await store.complete(l, new Uint8Array([1]), ttl), true)
      await h.elapse(ttl + Second)

      assert.deepEqual(await store.acquire(claim({ key: l.key, owner: newOwner() }, 'fp-2')), { state: 'acquired' })
    }),

    define('rejects a call given an aborted signal and changes nothing', async ({ store }) => {
      const l = lease()
      const signal = AbortSignal.abort()

      await assert.rejects(store.acquire(claim(l, 'fp-1'), { signal }))
      assert.deepEqual(await store.acquire(claim(l, 'fp-1')), { state: 'acquired' })

      await assert.rejects(store.extend(l, lockTTL, { signal }))
      await assert.rejects(store.release(l, { signal }))
      await assert.rejects(store.complete(l, new Uint8Array([1]), ttl, { signal }))
      assert.equal(await store.complete(l, new Uint8Array([1]), ttl), true)
    }),

    define('returns outcome bytes unchanged', async ({ store }) => {
      const roundTrip = async (outcome: Uint8Array): Promise<void> => {
        const l = lease()
        await store.acquire(claim(l, 'fp-1'))
        assert.equal(await store.complete(l, outcome, ttl), true)

        const found = await store.acquire(claim({ key: l.key, owner: newOwner() }, 'fp-2'))

        assert.ok(found.state === 'completed')
        assert.equal(found.outcome.byteLength, outcome.byteLength)
        assert.deepEqual(Buffer.from(found.outcome), Buffer.from(outcome))
      }

      await roundTrip(new Uint8Array(0))
      await roundTrip(randomBytes(256 * KiB))
    }),

    define('gives one of many simultaneous acquires the lease', async ({ store }) => {
      const key = newKey()

      const results = await Promise.all(
        Array.from({ length: concurrency }, () => store.acquire(claim({ key, owner: newOwner() }, 'fp-1'))),
      )

      assert.equal(results.filter(r => r.state === 'acquired').length, 1)
      assert.equal(results.filter(r => r.state === 'in-flight').length, concurrency - 1)
    }),

    define('completes with the transaction that commits', async h => {
      if (h.transaction === undefined) {
        return
      }
      const l = lease()
      await h.store.acquire(claim(l, 'fp-1'))

      const done = await h.transaction(tx => h.store.complete(l, new Uint8Array([1]), ttl, { transaction: tx }))

      assert.equal(done, true)
      assert.equal((await h.store.acquire(claim({ key: l.key, owner: newOwner() }, 'fp-2'))).state, 'completed')
    }),

    define('stays in flight when the completing transaction rolls back', async h => {
      if (h.transaction === undefined) {
        return
      }
      const l = lease()
      await h.store.acquire(claim(l, 'fp-1'))

      await assert.rejects(
        h.transaction(async tx => {
          await h.store.complete(l, new Uint8Array([1]), ttl, { transaction: tx })
          throw new RollbackMarker('roll back')
        }),
        RollbackMarker,
      )

      assert.equal((await h.store.acquire(claim({ key: l.key, owner: newOwner() }, 'fp-2'))).state, 'in-flight')
      assert.equal(await h.store.complete(l, new Uint8Array([1]), ttl), true)
    }),

    define('rejects a transaction it cannot join', async h => {
      if (h.transaction !== undefined) {
        return
      }
      const l = lease()
      await h.store.acquire(claim(l, 'fp-1'))

      await assert.rejects(h.store.complete(l, new Uint8Array([1]), ttl, { transaction: {} }), {
        code: 'ERR_IDEMPOTENCY_CONFIGURATION',
      })
    }),
  ]
}
