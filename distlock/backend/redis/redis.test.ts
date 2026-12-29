import { createApplication } from '@caffeinejs/application'
import { CaffeineIoC } from '@caffeinejs/di'
import { Millisecond, Second } from '@caffeinejs/std/duration'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { itNamesItsHolders } from '../../holder.testkit.js'
import { DistributedLock } from '../../plugin.js'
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

  it.each([
    [1, true],
    [0, false],
  ])('answers a release the script answered with %i with %s', async (reply, freed) => {
    const client = stubClient({ eval: reply })
    const lease = { key: 'k', holderID: 'h', fencingToken: 3, expiresAt: 0 }

    expect(await new RedisLockBackend(client).release(lease)).toBe(freed)
  })

  it('sends nothing to the server when the name function throws', async () => {
    const client = stubClient()
    const boom = new Error('boom')
    const backend = new RedisLockBackend(client, {
      holderName: () => {
        throw boom
      },
    })

    await expect(backend.tryAcquire('k', TTL)).rejects.toBe(boom)
    expect(client.eval).not.toHaveBeenCalled()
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
    expect(extended).toBe(start + 1001)
  })

  it('keeps the deadline of a lease with more time left than asked', async () => {
    const client = stubClient()
    const start = Date.now()
    const lease = { key: 'k', holderID: 'h', fencingToken: 3, expiresAt: start + 10_000 }

    const extended = await new RedisLockBackend(client).extend(lease, TTL)

    expect(extended).toBe(start + 10_000)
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
    await backend.extend(lease, 5 * Second)
    await backend.release(lease)

    expect(client.eval.mock.calls.map(call => (call[1] as { keys: string[] }).keys)).toEqual([
      ['{app}:k:k', '{app}:f'],
      ['{app}:k:k'],
      ['{app}:k:k'],
    ])
  })
})

describe('RedisLockBackend holder ids', () => {
  itNamesItsHolders(options => new RedisLockBackend(stubClient(), options))
})

describe('RedisLockBackend at start-up', () => {
  // The server is asked at the first lock, so an application starts while it is away.
  it('starts without sending the server anything', async () => {
    const client = stubClient()
    const app = createApplication({ container: new CaffeineIoC({ decorators: false }), logger: false }).install(
      DistributedLock(d => d.backend(new RedisLockBackend(client))),
    )

    await app.bootstrap()
    await app.close()

    expect(client.eval).not.toHaveBeenCalled()
  })
})
