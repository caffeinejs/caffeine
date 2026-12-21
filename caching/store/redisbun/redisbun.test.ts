import { Day, Hour, Millisecond, Second } from '@caffeinejs/std/duration'
import type { RedisClient } from 'bun'
import { describe, expect, it, vi } from 'vitest'

import { describeHTTPCacheStoreContract, elapseDate, versionsOf } from '../../http/store.testkit.js'
import { BunRedisHTTPCacheStore, ErrRedisCache } from './index.js'

interface SentCommand {
  command: string
  key: string
  /** How many replies had settled when the command was issued: `0` for everything in the first batch. */
  batch: number
}

/**
 * The three commands `BunRedisHTTPCacheStore` sends, over one map, with the replies Bun's client types: bytes from
 * `getBuffer`, text from `get`. Records every command with the batch it was issued in. Faithful to a server for these
 * commands and nothing else.
 */
function fakeServer() {
  const strings = new Map<string, { value: Buffer; expiresAt: number }>()
  const sent: SentCommand[] = []
  let settled = 0

  const run = <T>(command: string, key: string, reply: () => T): Promise<T> => {
    sent.push({ command, key, batch: settled })

    return new Promise(resolve => {
      setImmediate(() => {
        settled++
        resolve(reply())
      })
    })
  }

  const live = (key: string): Buffer | undefined => {
    const record = strings.get(key)

    return record === undefined || record.expiresAt <= Date.now() ? undefined : record.value
  }

  const commands = {
    getBuffer: (key: string) =>
      run('getBuffer', key, () => {
        const value = live(key)

        return value === undefined ? null : new Uint8Array(value)
      }),
    get: (key: string) => run('get', key, () => live(key)?.toString() ?? null),
    set: (key: string, value: string | Buffer, ...options: (string | number)[]) =>
      run('set', key, () => {
        if (options.includes('NX') && live(key) !== undefined) {
          return null
        }

        const px = options.indexOf('PX')
        strings.set(key, {
          value: Buffer.from(value as string),
          expiresAt: px === -1 ? Number.POSITIVE_INFINITY : Date.now() + Number(options[px + 1]),
        })

        return 'OK'
      }),
  }

  return {
    client: commands as unknown as RedisClient,
    sent,
    /** Forgets a key, as a server does under an `allkeys-*` eviction policy. */
    drop(key: string): boolean {
      return strings.delete(key)
    },
    /** Forgets what was sent, and starts the batch count over. */
    reset() {
      sent.length = 0
      settled = 0
    },
  }
}

/** What was sent in one batch, sorted: the commands of a batch go out together, so their order says nothing. */
function sentIn(sent: SentCommand[], batch: number): string[] {
  return sent
    .filter(item => item.batch === batch)
    .map(item => `${item.command} ${item.key}`)
    .sort()
}

const httpEntry = { payload: 'v', statusCode: 200, headers: {} }

describeHTTPCacheStoreContract(
  'BunRedisHTTPCacheStore',
  () => new BunRedisHTTPCacheStore(fakeServer().client),
  elapseDate,
)

describe('BunRedisHTTPCacheStore and the commands it sends', () => {
  // The keys are the ones `RedisHTTPCacheStore` uses: both stores may share a server.
  it('reads an entry and its named markers in one batch, and a tag the read left out in a second', async () => {
    const server = fakeServer()
    const { sent } = server
    const store = new BunRedisHTTPCacheStore(server.client)
    await store.put('k', httpEntry, { ttl: 60 * Second, tags: await versionsOf(store, 'pets', 'all') })
    server.reset()

    expect((await store.get('k', { tags: ['pets'] })).entry?.payload).toBe('v')

    expect(sent).toHaveLength(3)
    expect(sentIn(sent, 0)).toEqual(['get caffeinejs:cache:t:pets', 'getBuffer caffeinejs:cache:e:k'])
    expect(sentIn(sent, 2)).toEqual(['get caffeinejs:cache:t:all'])
  })

  it('evicts with one batch of SETs, and sends nothing for an empty eviction', async () => {
    const { client, sent } = fakeServer()
    const store = new BunRedisHTTPCacheStore(client)

    await store.evictByTag([])
    expect(sent).toEqual([])

    await store.evictByTag(['a', 'b'])
    expect(sent).toHaveLength(2)
    expect(sentIn(sent, 0)).toEqual(['set caffeinejs:cache:t:a', 'set caffeinejs:cache:t:b'])
  })

  it('puts the prefix in front of every key as given', async () => {
    const { client, sent } = fakeServer()
    const store = new BunRedisHTTPCacheStore(client, { prefix: 'app:' })

    await store.put('k', httpEntry, { ttl: 60 * Second, tags: new Map([['pets', undefined]]) })

    expect(sent.map(item => item.key)).toEqual(['app:t:pets', 'app:e:k'])
  })

  it.each([
    [1 * Hour, 3_600_000],
    [1.5 * Second, 1500],
    [1 * Millisecond, 1],
  ])('keeps an entry put with a ttl of %s for %ims, and no longer', async (ttl, ms) => {
    const store = new BunRedisHTTPCacheStore(fakeServer().client)
    elapseDate(0)
    await store.put('k', httpEntry, { ttl })

    elapseDate(ms - 1)
    expect((await store.get('k')).entry?.payload).toBe('v')

    elapseDate(1)
    expect((await store.get('k')).entry).toBeUndefined()
  })

  it.each([
    ['an eviction writes', true],
    ['a put creates', false],
  ])('gives the marker %s the tagTtl, and none by default', async (_name, evictFirst) => {
    const bounded = new BunRedisHTTPCacheStore(fakeServer().client, { tagTtl: 1 * Hour })
    const unbounded = new BunRedisHTTPCacheStore(fakeServer().client)
    elapseDate(0)
    for (const store of [bounded, unbounded]) {
      if (evictFirst) {
        await store.evictByTag('pets')
      }
      await store.put('k', httpEntry, { ttl: 1 * Day, tags: await versionsOf(store, 'pets') })
    }

    elapseDate(1 * Hour - 1)
    expect((await bounded.get('k')).entry?.payload).toBe('v')

    elapseDate(1)
    expect((await bounded.get('k')).entry).toBeUndefined()
    expect((await unbounded.get('k')).entry?.payload).toBe('v')
  })

  // Two responses that read a tag before it had a marker compete to create it: the one that loses records the
  // winner's, so neither entry is left out, and one eviction reaches both.
  it('stores both entries put at once under the versions of a tag that had no marker, and evicts both', async () => {
    const store = new BunRedisHTTPCacheStore(fakeServer().client)
    const versions = await versionsOf(store, 'pets')

    await Promise.all([
      store.put('a', httpEntry, { ttl: 60 * Second, tags: versions }),
      store.put('b', httpEntry, { ttl: 60 * Second, tags: versions }),
    ])

    expect((await store.get('a')).entry?.payload).toBe('v')
    expect((await store.get('b')).entry?.payload).toBe('v')

    await store.evictByTag('pets')
    expect((await store.get('a')).entry).toBeUndefined()
    expect((await store.get('b')).entry).toBeUndefined()
  })

  it('reads the marker once when another put created it first', async () => {
    const server = fakeServer()
    const store = new BunRedisHTTPCacheStore(server.client)
    const versions = await versionsOf(store, 'pets')
    server.reset()

    await Promise.all([
      store.put('a', httpEntry, { ttl: 60 * Second, tags: versions }),
      store.put('b', httpEntry, { ttl: 60 * Second, tags: versions }),
    ])

    const onMarker = server.sent.filter(item => item.key === 'caffeinejs:cache:t:pets').map(item => item.command)
    expect(onMarker.sort()).toEqual(['get', 'set', 'set'])
  })

  // A server under an `allkeys-*` policy may drop a marker at any time. What an eviction hid must stay hidden.
  it('hides an evicted entry once the server dropped the marker', async () => {
    const server = fakeServer()
    const store = new BunRedisHTTPCacheStore(server.client)
    await store.put('k', httpEntry, { ttl: 60 * Second, tags: await versionsOf(store, 'pets') })
    await store.evictByTag('pets')

    expect(server.drop('caffeinejs:cache:t:pets')).toBe(true)

    expect((await store.get('k')).entry).toBeUndefined()
    expect((await store.get('k', { tags: ['pets'] })).entry).toBeUndefined()
  })

  // The marker that beat this put's own may have been an eviction's, and nothing is left to tell.
  it('stores nothing when the marker another call wrote first is gone before it is read', async () => {
    const server = fakeServer()
    const store = new BunRedisHTTPCacheStore(server.client)
    const versions = await versionsOf(store, 'pets')
    await store.evictByTag('pets')
    server.reset()

    const { client } = server
    const read = client.get.bind(client)
    const dropped: boolean[] = []
    client.get = key => {
      dropped.push(server.drop(String(key)))
      return read(key)
    }
    await store.put('k', httpEntry, { ttl: 60 * Second, tags: versions })

    expect(dropped).toEqual([true])
    expect(server.sent.map(item => `${item.command} ${item.key}`)).toEqual([
      'set caffeinejs:cache:t:pets',
      'get caffeinejs:cache:t:pets',
    ])
    expect((await store.get('k')).entry).toBeUndefined()
  })

  it('refuses a brace in the prefix, and a tagTtl that is not a duration', () => {
    const { client } = fakeServer()

    expect(() => new BunRedisHTTPCacheStore(client, { prefix: 'app:{x}:' })).toThrow(ErrRedisCache)
    expect(() => new BunRedisHTTPCacheStore(client, { tagTtl: -1 })).toThrow(ErrRedisCache)
  })
})

// Bun's client takes no signal: what an abort can still stop is the next command.
describe('BunRedisHTTPCacheStore and a signal', () => {
  it('stores no entry for a put aborted while its marker is on the way', async () => {
    const { client, sent } = fakeServer()
    const store = new BunRedisHTTPCacheStore(client)
    const controller = new AbortController()

    const putting = store.put('k', httpEntry, {
      ttl: 60 * Second,
      tags: new Map([['pets', undefined]]),
      signal: controller.signal,
    })
    controller.abort()

    await expect(putting).rejects.toBe(controller.signal.reason)
    expect(sent.map(item => item.key)).toEqual(['caffeinejs:cache:t:pets'])
  })

  it('reads no marker for a put aborted while the one it tried to create is on the way', async () => {
    const server = fakeServer()
    const store = new BunRedisHTTPCacheStore(server.client)
    const versions = await versionsOf(store, 'pets')
    await store.put('first', httpEntry, { ttl: 60 * Second, tags: versions })
    server.reset()
    const controller = new AbortController()

    const putting = store.put('k', httpEntry, { ttl: 60 * Second, tags: versions, signal: controller.signal })
    controller.abort()

    await expect(putting).rejects.toBe(controller.signal.reason)
    expect(server.sent.map(item => `${item.command} ${item.key}`)).toEqual(['set caffeinejs:cache:t:pets'])
  })

  it('reads no marker for a get aborted while its entry is on the way', async () => {
    const server = fakeServer()
    const store = new BunRedisHTTPCacheStore(server.client)
    await store.put('k', httpEntry, { ttl: 60 * Second, tags: await versionsOf(store, 'pets') })
    server.reset()
    const controller = new AbortController()

    const getting = store.get('k', { signal: controller.signal })
    controller.abort()

    await expect(getting).rejects.toBe(controller.signal.reason)
    expect(server.sent.map(item => item.key)).toEqual(['caffeinejs:cache:e:k'])
  })
})

// `@redis/client` is an optional peer: an application on Bun's own client does not install it.
describe('the module', () => {
  it('loads where @redis/client is not installed', async () => {
    vi.resetModules()
    vi.doMock('@redis/client', () => {
      throw new Error('not installed')
    })

    try {
      const loaded = await import('./index.js')

      expect(typeof loaded.BunRedisHTTPCacheStore).toBe('function')
    } finally {
      vi.doUnmock('@redis/client')
      vi.resetModules()
    }
  })
})
