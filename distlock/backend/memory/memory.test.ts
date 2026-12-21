import { describe, expect, it, onTestFinished, vi } from 'vitest'

import { describeExtendContract, describeFencingTokenContract } from '../../backend.testkit.js'
import { MemoryLockBackend } from './index.js'

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

// The clock the backend reads: moves `Date` forward by `ms`, faking it from the first call until the test ends.
function elapseDate(ms: number): void {
  if (!vi.isFakeTimers()) {
    vi.useFakeTimers({ toFake: ['Date'] })
    onTestFinished(() => {
      vi.useRealTimers()
    })
  }
  vi.setSystemTime(Date.now() + ms)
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
    expect(extended!.expiresAt).toBeGreaterThan(lease.expiresAt)

    await sleep(40)
    expect(await backend.tryAcquire('k', 1_000)).toBeUndefined()

    await backend.release(extended!)
    expect(await backend.tryAcquire('k', 1_000)).toBeDefined()
  })

  it('draws the fencing token of every key from one counter per instance', async () => {
    const backend = new MemoryLockBackend()

    expect((await backend.tryAcquire('a', 1_000))!.fencingToken).toBe(1)
    expect((await backend.tryAcquire('b', 1_000))!.fencingToken).toBe(2)
    expect((await new MemoryLockBackend().tryAcquire('a', 1_000))!.fencingToken).toBe(1)
  })
})

describeFencingTokenContract('MemoryLockBackend', () => new MemoryLockBackend(), elapseDate)
describeExtendContract('MemoryLockBackend', () => new MemoryLockBackend(), elapseDate)
