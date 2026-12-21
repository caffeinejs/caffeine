import { Millisecond, Second } from '@caffeinejs/std/duration'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { RedisLockBackend, type RedisLockClient } from './index.js'

// Answers as a server would, and records what it was sent.
function stubClient({ eval: evaluated = 1 }: { eval?: number } = {}) {
  return {
    eval: vi.fn<RedisLockClient['eval']>(() => Promise.resolve(evaluated)),
  }
}

const TTL = 1 * Second + 0.5 * Millisecond

describe('RedisLockBackend', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] })
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  // `PX` takes whole milliseconds. Rounded up, the key never expires before the lease says it does.
  it('takes the key only when absent and draws its fencing token in the same call, for the ttl in whole milliseconds rounded up', async () => {
    const client = stubClient({ eval: 7 })
    const start = Date.now()

    const lease = await new RedisLockBackend(client).tryAcquire('k', TTL)

    expect(client.eval).toHaveBeenCalledTimes(1)
    const holderID = (client.eval.mock.calls[0][1] as { arguments: string[] }).arguments[0]
    expect(client.eval.mock.calls[0][1]).toEqual({ keys: ['locks:k:k', 'locks:f'], arguments: [holderID, '1001'] })
    expect(lease).toEqual({ key: 'k', holderID, fencingToken: 7, expiresAt: start + 1001 })
  })

  it('hands out no lease when the key is held', async () => {
    const client = stubClient({ eval: 0 })

    expect(await new RedisLockBackend(client).tryAcquire('k', TTL)).toBeUndefined()
  })

  it('asks nothing of the server once the signal has aborted', async () => {
    const client = stubClient()

    await expect(new RedisLockBackend(client).tryAcquire('k', TTL, AbortSignal.abort())).rejects.toThrow()
    expect(client.eval).not.toHaveBeenCalled()
  })

  it('extends a lease it still holds, for the ttl in whole milliseconds rounded up', async () => {
    const client = stubClient()
    const start = Date.now()
    const lease = { key: 'k', holderID: 'h', fencingToken: 3, expiresAt: start }

    const extended = await new RedisLockBackend(client).extend(lease, TTL)

    expect(client.eval.mock.calls[0][1]).toEqual({ keys: ['locks:k:k'], arguments: ['h', '1001'] })
    expect(extended).toEqual({ key: 'k', holderID: 'h', fencingToken: 3, expiresAt: start + 1001 })
  })

  it('keeps the deadline of a lease with more time left than asked', async () => {
    const client = stubClient()
    const start = Date.now()
    const lease = { key: 'k', holderID: 'h', fencingToken: 3, expiresAt: start + 10_000 }

    const extended = await new RedisLockBackend(client).extend(lease, TTL)

    expect(extended?.expiresAt).toBe(start + 10_000)
  })

  it('extends nothing once another holder has the key', async () => {
    const client = stubClient({ eval: 0 })
    const lease = { key: 'k', holderID: 'h', fencingToken: 3, expiresAt: 0 }

    expect(await new RedisLockBackend(client).extend(lease, TTL)).toBeUndefined()
  })

  it('puts the prefix in front of the lock and of the counter, as given', async () => {
    const client = stubClient()
    client.eval.mockResolvedValueOnce(5)
    const backend = new RedisLockBackend(client, { prefix: '{app}:' })

    const lease = (await backend.tryAcquire('k', 5 * Second))!
    const extended = (await backend.extend(lease, 5 * Second))!
    await backend.release(extended)

    expect(client.eval.mock.calls.map(call => (call[1] as { keys: string[] }).keys)).toEqual([
      ['{app}:k:k', '{app}:f'],
      ['{app}:k:k'],
      ['{app}:k:k'],
    ])
  })
})
