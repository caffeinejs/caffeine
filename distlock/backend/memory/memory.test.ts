import { Minute, Second } from '@caffeinejs/std/duration'
import { describe, expect, it } from 'vitest'

import { itNamesItsHolders } from '../../holder.testkit.js'
import { distLockBackendContract, ManualClock } from '../../testing/index.js'
import { MemoryLockBackend } from './index.js'

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

describe('MemoryLockBackend', () => {
  it('hands out a lease good until the requested duration has passed', async () => {
    const backend = new MemoryLockBackend()
    const before = Date.now()

    const lease = await backend.tryAcquire('k', 1_000)

    expect(lease?.key).toBe('k')
    expect(lease?.holderID).toBeTypeOf('string')
    expect(lease!.expiresAt).toBeGreaterThanOrEqual(before + 1_000)
  })

  it('turns down a second acquisition while the first lease is good', async () => {
    const backend = new MemoryLockBackend()
    await backend.tryAcquire('k', 1_000)

    expect(await backend.tryAcquire('k', 1_000)).toBeUndefined()
  })

  it('hands the key to the next caller once the lease has lapsed', async () => {
    const backend = new MemoryLockBackend()
    await backend.tryAcquire('k', 20)

    await sleep(40)

    expect(await backend.tryAcquire('k', 1_000)).toBeDefined()
  })

  it('gives each holder an id of its own', async () => {
    const backend = new MemoryLockBackend()
    const first = await backend.tryAcquire('k', 20)
    await sleep(40)
    const second = await backend.tryAcquire('k', 1_000)

    expect(second!.holderID).not.toBe(first!.holderID)
  })

  // The two rules the SPI puts on every backend, in the one implementation that ships: a holder id that no
  // longer matches must neither extend nor release.
  it('refuses to extend a lease whose holder id no longer matches', async () => {
    const backend = new MemoryLockBackend()
    const lapsed = (await backend.tryAcquire('k', 20))!
    await sleep(40)
    await backend.tryAcquire('k', 1_000)

    expect(await backend.extend(lapsed, 1_000)).toBeUndefined()
  })

  it('refuses to release a key whose holder id no longer matches', async () => {
    const backend = new MemoryLockBackend()
    const lapsed = (await backend.tryAcquire('k', 20))!
    await sleep(40)
    await backend.tryAcquire('k', 1_000)

    await backend.release(lapsed)

    expect(await backend.tryAcquire('k', 1_000)).toBeUndefined()
  })

  it('extends a lease whose holder id still matches, and frees the key when its holder releases', async () => {
    const backend = new MemoryLockBackend()
    const lease = (await backend.tryAcquire('k', 30))!

    const extended = await backend.extend(lease, 1_000)
    expect(extended).toBeGreaterThan(lease.expiresAt)

    await sleep(40)
    expect(await backend.tryAcquire('k', 1_000)).toBeUndefined()

    await backend.release(lease)
    expect(await backend.tryAcquire('k', 1_000)).toBeDefined()
  })

  it('draws the fencing token of every key from one counter per instance', async () => {
    const backend = new MemoryLockBackend()

    expect((await backend.tryAcquire('a', 1_000))!.fencingToken).toBe(1)
    expect((await backend.tryAcquire('b', 1_000))!.fencingToken).toBe(2)
    expect((await new MemoryLockBackend().tryAcquire('a', 1_000))!.fencingToken).toBe(1)
  })
})

describe('MemoryLockBackend on a clock it is given', () => {
  it('runs its leases out by the clock it is given', async () => {
    const clock = new ManualClock(0)
    const backend = new MemoryLockBackend({ clock })

    const lease = await backend.tryAcquire('k', 1 * Second)
    expect(lease?.expiresAt).toBe(1000)

    await clock.advance(1 * Second)

    expect(await backend.tryAcquire('k', 1 * Second)).toBeDefined()
  })

  it('keeps lapsed keys it is not asked about until the 1000th acquisition', async () => {
    const clock = new ManualClock(0)
    const backend = new MemoryLockBackend({ clock })
    for (let i = 0; i < 999; i++) {
      await backend.tryAcquire(`k${i}`, 1 * Second)
    }

    await clock.advance(1 * Second)
    expect(backend.size).toBe(999)

    await backend.tryAcquire('last', 1 * Second)

    expect(backend.size).toBe(1)
  })

  it('counts a refused acquisition toward the sweep', async () => {
    const clock = new ManualClock(0)
    const backend = new MemoryLockBackend({ clock })
    await backend.tryAcquire('held', 1 * Minute)
    for (let i = 0; i < 998; i++) {
      await backend.tryAcquire(`k${i}`, 1 * Second)
    }

    await clock.advance(1 * Second)
    expect(backend.size).toBe(999)

    expect(await backend.tryAcquire('held', 1 * Second)).toBeUndefined()

    expect(backend.size).toBe(1)
  })

  it('keeps the keys still held when it sweeps', async () => {
    const clock = new ManualClock(0)
    const backend = new MemoryLockBackend({ clock })
    await backend.tryAcquire('long', 1 * Minute)
    for (let i = 0; i < 998; i++) {
      await backend.tryAcquire(`k${i}`, 1 * Second)
    }

    await clock.advance(1 * Second)
    await backend.tryAcquire('last', 1 * Second)

    expect(backend.size).toBe(2)
    expect(await backend.tryAcquire('long', 1 * Second)).toBeUndefined()
  })

  it('no longer counts a key its holder released', async () => {
    const backend = new MemoryLockBackend({ clock: new ManualClock(0) })
    const lease = await backend.tryAcquire('k', 1 * Second)
    expect(backend.size).toBe(1)

    await backend.release(lease!)

    expect(backend.size).toBe(0)
  })
})

describe('MemoryLockBackend holder ids', () => {
  itNamesItsHolders(options => new MemoryLockBackend(options))
})

describe('MemoryLockBackend contract', () => {
  for (const c of distLockBackendContract(() => {
    const clock = new ManualClock()

    return { backend: new MemoryLockBackend({ clock }), elapse: d => clock.advance(d) }
  })) {
    it(c.name, () => c.run())
  }
})

describe('MemoryLockBackend sweeping again and dropping on demand', () => {
  it('sweeps lapsed keys again on the 2000th acquisition', async () => {
    const clock = new ManualClock(0)
    const backend = new MemoryLockBackend({ clock })
    for (let i = 0; i < 1000; i++) {
      await backend.tryAcquire(`a${i}`, 1 * Second)
    }
    await clock.advance(1 * Second)
    for (let i = 0; i < 999; i++) {
      await backend.tryAcquire(`b${i}`, 1 * Minute)
    }
    expect(backend.size).toBe(1999)

    await backend.tryAcquire('last', 1 * Minute)

    expect(backend.size).toBe(1000)
  })

  it('drops a lapsed key its holder asks to extend', async () => {
    const clock = new ManualClock(0)
    const backend = new MemoryLockBackend({ clock })
    const lease = await backend.tryAcquire('k', 1 * Second)
    await clock.advance(1 * Second)

    expect(await backend.extend(lease!, 1 * Second)).toBeUndefined()

    expect(backend.size).toBe(0)
  })
})
