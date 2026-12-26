import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'

import { Day, Millisecond, Second, type Duration } from '@caffeinejs/std/duration'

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

function granted<T>(value: T | undefined): T {
  assert.ok(value !== undefined)

  return value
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
      'keeps keys apart that differ only in case, spaces, Unicode form or the last of 500 characters',
      async ({ backend }, key) => {
        const filled = key.padEnd(499, '中')
        const keys = [
          `${key}:k`,
          `${key}:K`,
          `${key}:k `,
          ` ${key}:k`,
          `${key}:\u00e9`,
          `${key}:e\u0301`,
          `${filled}a`,
          `${filled}b`,
        ]
        const leases: LockLease[] = []
        for (const k of keys) {
          const lease = granted(await backend.tryAcquire(k, long))
          assert.equal(lease.key, k)
          leases.push(lease)
        }

        for (const k of keys) {
          assert.equal(await backend.tryAcquire(k, long), undefined)
        }

        for (const lease of leases) {
          await backend.release(lease)
        }
      },
    ),

    define('grants and extends a lease of 30 days', async (h, key) => {
      const { backend } = h
      const brief = granted(await backend.tryAcquire(`${key}:brief`, short))
      const expiresAt = granted(await backend.extend(brief, 30 * Day))
      const month = granted(await backend.tryAcquire(key, 30 * Day))

      assert.ok(Number.isFinite(month.expiresAt))
      assert.ok(Number.isFinite(expiresAt))
      // A signed 32-bit number of milliseconds ends before 25 days; the rest of the 30 leaves room for a drift budget.
      assert.ok(month.expiresAt - brief.expiresAt > 25 * Day)
      assert.ok(expiresAt - brief.expiresAt > 25 * Day)

      await h.elapse(past)
      assert.equal(await backend.tryAcquire(key, long), undefined)
      assert.equal(await backend.tryAcquire(`${key}:brief`, long), undefined)

      await backend.release(month)
      await backend.release(brief)
    }),

    define('keeps a lease its holder extends past its first deadline', async (h, key) => {
      const { backend } = h
      const lease = granted(await backend.tryAcquire(key, short))
      const expiresAt = granted(await backend.extend(lease, long))

      assert.ok(Number.isFinite(expiresAt))
      // The acquisition was sent no later than `lease.expiresAt - short`, so a deadline the holder can rely on through
      // the wait below lies past `past - short` after it. A backend may keep back a drift budget from the rest.
      assert.ok(expiresAt - lease.expiresAt > past - short)

      await h.elapse(past)
      assert.equal(await backend.tryAcquire(key, long), undefined)

      await backend.release(lease)
      const next = granted(await backend.tryAcquire(key, long))

      await backend.release(next)
    }),

    define('does not shorten a lease it is asked to extend for less than it has left', async (h, key) => {
      const { backend } = h
      const lease = granted(await backend.tryAcquire(key, long))
      const expiresAt = granted(await backend.extend(lease, short))
      // An older extension that lands last carries the lease as first granted.
      const stale = granted(await backend.tryAcquire(`${key}:stale`, short))
      granted(await backend.extend(stale, long))
      granted(await backend.extend(stale, short))
      await h.elapse(past)

      assert.ok(expiresAt >= lease.expiresAt)
      assert.equal(await backend.tryAcquire(key, long), undefined)
      assert.equal(await backend.tryAcquire(`${key}:stale`, long), undefined)

      await backend.release(lease)
      await backend.release(stale)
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

    define('answers a release with whether it freed the key for this holder', async (h, key) => {
      const { backend } = h
      const held = granted(await backend.tryAcquire(`${key}:held`, long))
      assert.equal(await backend.release(held), true)
      assert.equal(await backend.release(held), false)

      const lapsed = granted(await backend.tryAcquire(`${key}:lapsed`, short))
      const first = granted(await backend.tryAcquire(`${key}:taken`, short))
      await h.elapse(past)
      const second = granted(await backend.tryAcquire(`${key}:taken`, long))

      assert.equal(await backend.release(lapsed), false)
      assert.equal(await backend.release(first), false)
      assert.equal(await backend.release(second), true)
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
