import { Millisecond, Second } from '@caffeinejs/std/duration'
import type { RedisClient } from 'bun'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { itNamesItsHolders } from '../../holder.testkit.js'
import { RELEASE } from '../redis/protocol.js'
import { BunRedisLockBackend } from './index.js'

// Answers as a server would, and records what it was sent.
function stubClient({ eval: evaluated = 1 }: { eval?: number } = {}) {
  const commands = {
    eval: vi.fn((..._args: (string | number)[]) => Promise.resolve(evaluated)),
  }

  return { ...commands, client: commands as unknown as RedisClient }
}

const TTL = 1 * Second + 0.5 * Millisecond

describe('BunRedisLockBackend', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] })
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  // `PX` takes whole milliseconds. Rounded up, the key never expires before the lease says it does.
  it('takes the key only when absent and draws its fencing token in the same call, for the ttl in whole milliseconds rounded up', async () => {
    const { client, eval: evaluate } = stubClient({ eval: 7 })
    const start = Date.now()

    const lease = await new BunRedisLockBackend(client).tryAcquire('k', TTL)

    const holderID = evaluate.mock.calls[0][4]
    expect(evaluate.mock.calls).toEqual([[expect.any(String), 2, 'locks:k:k', 'locks:f', holderID, 1001]])
    expect(lease).toEqual({ key: 'k', holderID, fencingToken: 7, expiresAt: start + 1001 })
  })

  it('hands out no lease when the key is held', async () => {
    const { client } = stubClient({ eval: 0 })

    expect(await new BunRedisLockBackend(client).tryAcquire('k', TTL)).toBeUndefined()
  })

  it.each([
    [1, true],
    [0, false],
  ])('answers a release the script answered with %i with %s', async (reply, freed) => {
    const { client } = stubClient({ eval: reply })
    const lease = { key: 'k', holderID: 'h', fencingToken: 3, expiresAt: 0 }

    expect(await new BunRedisLockBackend(client).release(lease)).toBe(freed)
  })

  it('sends nothing to the server when the name function throws', async () => {
    const { client, eval: evaluate } = stubClient()
    const boom = new Error('boom')
    const backend = new BunRedisLockBackend(client, {
      holderName: () => {
        throw boom
      },
    })

    await expect(backend.tryAcquire('k', TTL)).rejects.toBe(boom)
    expect(evaluate).not.toHaveBeenCalled()
  })

  it('asks nothing of the server once the signal has aborted', async () => {
    const { client, eval: evaluate } = stubClient()

    await expect(new BunRedisLockBackend(client).tryAcquire('k', TTL, AbortSignal.abort())).rejects.toThrow()
    expect(evaluate).not.toHaveBeenCalled()
  })

  it('extends a lease it still holds, for the ttl in whole milliseconds rounded up', async () => {
    const { client, eval: evaluate } = stubClient()
    const start = Date.now()
    const lease = { key: 'k', holderID: 'h', fencingToken: 3, expiresAt: start }

    const extended = await new BunRedisLockBackend(client).extend(lease, TTL)

    expect(evaluate.mock.calls).toEqual([[expect.any(String), 1, 'locks:k:k', 'h', 1001]])
    expect(extended).toBe(start + 1001)
  })

  it('keeps the deadline of a lease with more time left than asked', async () => {
    const { client } = stubClient()
    const start = Date.now()
    const lease = { key: 'k', holderID: 'h', fencingToken: 3, expiresAt: start + 10_000 }

    const extended = await new BunRedisLockBackend(client).extend(lease, TTL)

    expect(extended).toBe(start + 10_000)
  })

  it('extends nothing once another holder has the key', async () => {
    const { client } = stubClient({ eval: 0 })
    const lease = { key: 'k', holderID: 'h', fencingToken: 3, expiresAt: 0 }

    expect(await new BunRedisLockBackend(client).extend(lease, TTL)).toBeUndefined()
  })

  it('releases the key of the lease it holds, under its holder id', async () => {
    const { client, eval: evaluate } = stubClient()
    const lease = { key: 'k', holderID: 'h', fencingToken: 3, expiresAt: 0 }

    await new BunRedisLockBackend(client).release(lease)

    expect(evaluate.mock.calls).toEqual([[RELEASE, 1, 'locks:k:k', 'h']])
  })

  it('puts the prefix in front of the lock and of the counter, as given', async () => {
    const { client, eval: evaluate } = stubClient()
    evaluate.mockResolvedValueOnce(5)
    const backend = new BunRedisLockBackend(client, { prefix: '{app}:' })

    const lease = (await backend.tryAcquire('k', 5 * Second))!
    await backend.extend(lease, 5 * Second)
    await backend.release(lease)

    expect(evaluate.mock.calls).toEqual([
      [expect.any(String), 2, '{app}:k:k', '{app}:f', lease.holderID, 5000],
      [expect.any(String), 1, '{app}:k:k', lease.holderID, 5000],
      [expect.any(String), 1, '{app}:k:k', lease.holderID],
    ])
  })
})

describe('BunRedisLockBackend holder ids', () => {
  itNamesItsHolders(options => new BunRedisLockBackend(stubClient().client, options))
})
