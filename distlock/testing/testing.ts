import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'

import { Millisecond, Second, type Duration } from '@caffeinejs/std/duration'

import type { DistLockBackend, LockLease } from '../backend.js'
import type { LockClock } from '../clock.js'

const turn = (): Promise<void> => new Promise(resolve => setImmediate(resolve))

/**
 * A clock that moves only when the test calls {@link ManualClock.advance}. Hand the same one to `DistLockBuilder.clock()`
 * and to `new MemoryLockBackend({ clock })`, so that a lease runs out, renews or times out when the test says: a lease
 * stamped on one clock and judged on another runs out at the wrong time, and nothing reports it.
 *
 * It drives only work that settles without I/O, such as `MemoryLockBackend`'s: a backend that talks to a server keeps
 * its own clock.
 */
export class ManualClock implements LockClock {
  #now: number
  #nextID = 0
  readonly #timers = new Map<number, { due: number; callback: () => void }>()

  /** @param start - The epoch milliseconds it starts at. */
  constructor(start: number = Date.now()) {
    this.#now = start
  }

  now(): number {
    return this.#now
  }

  setTimeout(callback: () => void, delay: Duration): number {
    const id = ++this.#nextID
    this.#timers.set(id, { due: this.#now + Math.max(0, delay), callback })

    return id
  }

  clearTimeout(handle: unknown): void {
    this.#timers.delete(handle as number)
  }

  /**
   * Moves the clock forward by `d`, firing each timer that falls due on the way, in order, at its own time, including
   * those set meanwhile. It waits one turn of the event loop before the first timer, after each, and at the end, so the
   * promises already started settle. Await it before the next call.
   */
  async advance(d: Duration): Promise<void> {
    const target = this.#now + d
    await turn()

    for (;;) {
      let next: [number, { due: number; callback: () => void }] | undefined
      for (const entry of this.#timers) {
        if (entry[1].due <= target && (next === undefined || entry[1].due < next[1].due)) {
          next = entry
        }
      }

      if (next === undefined) {
        break
      }

      this.#timers.delete(next[0])
      this.#now = next[1].due
      next[1].callback()
      await turn()
    }

    this.#now = target
    await turn()
  }
}

/** A backend under test, with the means to move the clock its leases run out by. */
export interface DistLockBackendHarness {
  readonly backend: DistLockBackend
  /** Lets `d` pass on the clock the backend's leases run out by: a `ManualClock`'s `advance`, or a real wait. */
  elapse(d: Duration): Promise<void>
}

export interface DistLockBackendContractOptions {
  /** How many callers each race case starts at once. Defaults to 16. */
  concurrency?: number
  /**
   * The lease the cases let run out. Defaults to 100 milliseconds; a backend whose store keeps a lease for at least
   * a second passes that.
   */
  ttl?: Duration
}

/** One check of the backend contract. */
export interface DistLockBackendContractCase {
  readonly name: string
  run(): Promise<void>
}

function granted(lease: LockLease | undefined): LockLease {
  assert.ok(lease !== undefined)

  return lease
}

/**
 * Returns the checks every `DistLockBackend` must pass, for the test runner to register. Each case calls `harness` for
 * a backend and uses keys no other case uses. A harness that opens a connection shares it across cases, and the test
 * closes it after them.
 *
 * @example
 * ```ts
 * for (const c of distLockBackendContract(harness)) it(c.name, () => c.run())
 * ```
 */
export function distLockBackendContract(
  harness: () => DistLockBackendHarness | Promise<DistLockBackendHarness>,
  options: DistLockBackendContractOptions = {},
): DistLockBackendContractCase[] {
  const concurrency = options.concurrency ?? 16
  const short = options.ttl ?? 100 * Millisecond
  const past = short * 1.5
  const long = Math.max(5 * Second, short * 50)

  const define = (
    name: string,
    body: (h: DistLockBackendHarness, key: string) => Promise<void>,
  ): DistLockBackendContractCase => ({
    name,
    async run() {
      await body(await harness(), `contract:${randomUUID()}`)
    },
  })

  // Starts `count` callers on `key` at once and returns the leases they were granted.
  const race = async (backend: DistLockBackend, key: string, count: number): Promise<LockLease[]> => {
    const results = await Promise.all(Array.from({ length: count }, () => backend.tryAcquire(key, long)))

    return results.filter((lease): lease is LockLease => lease !== undefined)
  }

  return [
    define('grants a free key with a lease on that key', async ({ backend }, key) => {
      const lease = granted(await backend.tryAcquire(key, long))

      assert.equal(lease.key, key)
      assert.equal(typeof lease.holderID, 'string')
      assert.ok(Number.isFinite(lease.expiresAt))

      await backend.release(lease)
    }),

    define('refuses a key while its lease is good', async ({ backend }, key) => {
      const lease = granted(await backend.tryAcquire(key, long))

      assert.equal(await backend.tryAcquire(key, long), undefined)

      await backend.release(lease)
    }),

    define('frees a key its holder releases', async ({ backend }, key) => {
      const lease = granted(await backend.tryAcquire(key, long))
      await backend.release(lease)

      const next = granted(await backend.tryAcquire(key, long))

      await backend.release(next)
    }),

    define('frees a key once its lease runs out', async (h, key) => {
      const { backend } = h
      granted(await backend.tryAcquire(key, short))
      await h.elapse(past)

      const next = granted(await backend.tryAcquire(key, long))

      await backend.release(next)
    }),

    define('keeps different keys apart', async ({ backend }, key) => {
      const a = granted(await backend.tryAcquire(`${key}:a`, long))
      const b = granted(await backend.tryAcquire(`${key}:b`, long))
      await backend.release(a)

      assert.equal(await backend.tryAcquire(`${key}:b`, long), undefined)
      const again = granted(await backend.tryAcquire(`${key}:a`, long))

      await backend.release(again)
      await backend.release(b)
    }),

    define(
      'keeps a lease its holder extends past its first deadline, under the same key and fencing token',
      async (h, key) => {
        const { backend } = h
        const lease = granted(await backend.tryAcquire(key, short))
        const ext = granted(await backend.extend(lease, long))

        assert.equal(ext.key, key)
        assert.equal(ext.fencingToken, lease.fencingToken)
        assert.ok(Number.isFinite(ext.expiresAt))
        // The acquisition was sent no later than `lease.expiresAt - short`, so a deadline the holder can rely on through
        // the wait below lies past `past - short` after it. A backend may keep back a drift budget from the rest.
        assert.ok(ext.expiresAt - lease.expiresAt > past - short)

        await h.elapse(past)
        assert.equal(await backend.tryAcquire(key, long), undefined)

        await backend.release(ext)
        const next = granted(await backend.tryAcquire(key, long))

        await backend.release(next)
      },
    ),

    define('does not shorten a lease it is asked to extend for less than it has left', async (h, key) => {
      const { backend } = h
      const lease = granted(await backend.tryAcquire(key, long))
      const extended = granted(await backend.extend(lease, short))
      await h.elapse(past)

      assert.ok(extended.expiresAt >= lease.expiresAt)
      assert.equal(await backend.tryAcquire(key, long), undefined)

      await backend.release(extended)
    }),

    define('refuses to extend or release for a holder whose lease ran out and was taken over', async (h, key) => {
      const { backend } = h
      const first = granted(await backend.tryAcquire(key, short))
      await h.elapse(past)
      const second = granted(await backend.tryAcquire(key, long))

      assert.equal(await backend.extend(first, long), undefined)

      await backend.release(first)
      assert.equal(await backend.tryAcquire(key, long), undefined)

      await backend.release(second)
    }),

    define('does not bring back a released key when asked to extend it', async ({ backend }, key) => {
      const lease = granted(await backend.tryAcquire(key, long))
      await backend.release(lease)

      assert.equal(await backend.extend(lease, long), undefined)
      const next = granted(await backend.tryAcquire(key, long))

      await backend.release(next)
    }),

    define('grants a free key with a fencing token that is a positive safe integer', async ({ backend }, key) => {
      const lease = granted(await backend.tryAcquire(key, long))

      assert.ok(Number.isSafeInteger(lease.fencingToken))
      assert.ok(lease.fencingToken >= 1)

      await backend.release(lease)
    }),

    define('gives the next holder a greater fencing token after a release', async ({ backend }, key) => {
      const first = granted(await backend.tryAcquire(key, long))
      await backend.release(first)

      const second = granted(await backend.tryAcquire(key, long))

      assert.ok(second.fencingToken > first.fencingToken)

      await backend.release(second)
    }),

    define('keeps the fencing token a lease was acquired with when it extends', async ({ backend }, key) => {
      const lease = granted(await backend.tryAcquire(key, long))
      const extended = granted(await backend.extend(lease, long))

      assert.equal(extended.fencingToken, lease.fencingToken)

      await backend.release(extended)
    }),

    define('gives the holder that takes over a lapsed key a greater fencing token', async (h, key) => {
      const { backend } = h
      const first = granted(await backend.tryAcquire(key, short))
      await h.elapse(past)

      const second = granted(await backend.tryAcquire(key, long))

      assert.ok(second.fencingToken > first.fencingToken)

      await backend.release(second)
    }),

    define('grants a free key to exactly one of many callers at once', async ({ backend }, key) => {
      const winners = await race(backend, key, concurrency)

      assert.equal(winners.length, 1)

      await backend.release(winners[0])
    }),

    define('grants a lapsed key to exactly one of many callers, with a greater fencing token', async (h, key) => {
      const { backend } = h
      const stale = granted(await backend.tryAcquire(key, short))
      await h.elapse(past)

      const winners = await race(backend, key, concurrency)

      assert.equal(winners.length, 1)
      assert.ok(winners[0].fencingToken > stale.fencingToken)
      assert.equal(await backend.extend(stale, long), undefined)

      await backend.release(winners[0])
    }),

    define('grants each of many keys raced at once to exactly one caller', async ({ backend }, key) => {
      const keys = Math.max(1, Math.floor(concurrency / 2))
      const asked = Array.from({ length: concurrency }, (_, i) => `${key}:${i % keys}`)
      const results = await Promise.all(asked.map(k => backend.tryAcquire(k, long)))
      const winners = results.filter((lease): lease is LockLease => lease !== undefined)

      results.forEach((lease, i) => assert.ok(lease === undefined || lease.key === asked[i]))
      assert.equal(winners.length, keys)
      assert.equal(new Set(winners.map(lease => lease.key)).size, keys)

      for (const lease of winners) {
        await backend.release(lease)
      }
    }),

    define(
      'grants a key raced over several rounds to one caller each round, with a growing fencing token',
      async ({ backend }, key) => {
        let previous = 0
        for (let round = 0; round < 5; round++) {
          const winners = await race(backend, key, concurrency)

          assert.equal(winners.length, 1)
          assert.ok(winners[0].fencingToken > previous)
          previous = winners[0].fencingToken

          await backend.release(winners[0])
        }
      },
    ),

    define(
      'refuses the extension of a lapsed lease raced by many callers, and grants the key to exactly one of them',
      async (h, key) => {
        const { backend } = h
        const stale = granted(await backend.tryAcquire(key, short))
        await h.elapse(past)

        const [extension, ...acquisitions] = await Promise.all([
          backend.extend(stale, long),
          ...Array.from({ length: concurrency }, () => backend.tryAcquire(key, long)),
        ])
        const winners = acquisitions.filter((lease): lease is LockLease => lease !== undefined)

        assert.equal(extension, undefined)
        assert.equal(winners.length, 1)

        await backend.release(winners[0])
      },
    ),

    define('grants a key released while many callers race for it to at most one of them', async ({ backend }, key) => {
      const lease = granted(await backend.tryAcquire(key, long))

      const [, ...acquisitions] = await Promise.all([
        backend.release(lease),
        ...Array.from({ length: concurrency }, () => backend.tryAcquire(key, long)),
      ])
      const winners = acquisitions.filter((won): won is LockLease => won !== undefined)

      assert.ok(winners.length <= 1)

      const next = await backend.tryAcquire(key, long)
      assert.equal(next !== undefined, winners.length === 0)

      for (const held of [...winners, ...(next === undefined ? [] : [next])]) {
        await backend.release(held)
      }
    }),
  ]
}
