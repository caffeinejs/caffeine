import { Millisecond, Second } from '@caffeinejs/std/duration'
import type { RedisClient } from 'bun'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { BunRedisLockBackend } from './index.js'

// Answers as a server would, and records what it was sent.
function stubClient({ set = 'OK', eval: evaluated = 1 }: { set?: 'OK' | null; eval?: number } = {}) {
  const commands = {
    set: vi.fn((..._args: string[]) => Promise.resolve(set)),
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
  it('writes the key only when absent, for the ttl in whole milliseconds rounded up', async () => {
    const { client, set } = stubClient()
    const start = Date.now()

    const lease = await new BunRedisLockBackend(client).tryAcquire('k', TTL)

    const [key, token, ...options] = set.mock.calls[0]
    expect(key).toBe('k')
    expect(options).toEqual(['PX', '1001', 'NX'])
    expect(lease).toEqual({ key: 'k', token, expiresAt: start + 1001 })
  })

  it('hands out no lease when the key is held', async () => {
    const { client } = stubClient({ set: null })

    expect(await new BunRedisLockBackend(client).tryAcquire('k', TTL)).toBeUndefined()
  })

  it('asks nothing of the server once the signal has aborted', async () => {
    const { client, set } = stubClient()

    await expect(new BunRedisLockBackend(client).tryAcquire('k', TTL, AbortSignal.abort())).rejects.toThrow()
    expect(set).not.toHaveBeenCalled()
  })

  it('extends a lease it still holds, for the ttl in whole milliseconds rounded up', async () => {
    const { client, eval: evaluate } = stubClient()
    const start = Date.now()

    const extended = await new BunRedisLockBackend(client).extend({ key: 'k', token: 't', expiresAt: start }, TTL)

    expect(evaluate.mock.calls).toEqual([[expect.any(String), 1, 'k', 't', 1001]])
    expect(extended).toEqual({ key: 'k', token: 't', expiresAt: start + 1001 })
  })

  it('extends nothing once another holder has the key', async () => {
    const { client } = stubClient({ eval: 0 })

    expect(await new BunRedisLockBackend(client).extend({ key: 'k', token: 't', expiresAt: 0 }, TTL)).toBeUndefined()
  })

  it('releases the key of the lease it holds, under its token', async () => {
    const { client, eval: evaluate } = stubClient()

    await new BunRedisLockBackend(client).release({ key: 'k', token: 't', expiresAt: 0 })

    expect(evaluate.mock.calls).toEqual([[expect.stringMatching(/"del"/), 1, 'k', 't']])
  })
})
