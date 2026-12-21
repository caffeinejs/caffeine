import { Day, Second, Hour, Millisecond } from '@caffeinejs/std/duration'
import {
  AbortError,
  RESP_TYPES,
  type RedisClientType,
  type RedisClusterType,
  type RedisModules,
  createClient,
  type createCluster,
} from '@redis/client'
import { describe, expect, expectTypeOf, it, vi } from 'vitest'

import { describeHTTPCacheStoreContract, elapseDate, versionsOf } from '../../http/store.testkit.js'
import {
  ErrRedisCache,
  RedisHTTPCacheStore,
  type RedisHTTPCacheClient,
  type RedisHTTPCacheCommands,
  type RedisHTTPCacheView,
} from './index.js'

interface SentCommand {
  command: string
  key: string
  /** How many replies had settled when the command was issued: `0` for everything in the first batch. */
  batch: number
  signal: AbortSignal | undefined
}

/**
 * The two commands `RedisHTTPCacheStore` sends, over one map, shaped like a single-server client (a view with
 * `withAbortSignal`) or like a cluster client (without it). Records every command with the signal it was bound
 * to and the batch it was issued in. `hold()` makes the server stop answering, as a paused one would; a held
 * command settles only through its signal. Like a node-redis client, it answers bulk replies as Buffers only to
 * a view made with the Buffer type mapping, and as text otherwise. Faithful to a server for these commands and
 * nothing else.
 */
function fakeHTTPServer(shape: 'client' | 'cluster' = 'client', replyAs: (value: Buffer) => unknown = value => value) {
  const strings = new Map<string, { value: Buffer; expiresAt: number | undefined }>()
  const sent: SentCommand[] = []
  const withCommandOptions = vi.fn()
  let settled = 0
  let held = false

  function commandsWith(signal: AbortSignal | undefined, buffers: boolean): RedisHTTPCacheCommands {
    const run = <T>(command: string, key: string, reply: () => T): Promise<T> => {
      sent.push({ command, key, batch: settled, signal })
      if (signal?.aborted) {
        return Promise.reject(new AbortError())
      }

      return new Promise<T>((resolve, reject) => {
        if (held) {
          signal?.addEventListener('abort', () => reject(new AbortError()), { once: true })
          return
        }

        setImmediate(() => {
          settled++
          resolve(reply())
        })
      })
    }

    const commands = {
      get: (key: string) =>
        run('get', key, () => {
          const value = live(key)

          return value === undefined ? null : buffers ? replyAs(value) : value.toString()
        }),
      set: (
        key: string,
        value: string | Buffer,
        options?: { expiration?: { type: 'PX'; value: number }; condition?: 'NX' },
      ) =>
        run('set', key, () => {
          if (options?.condition === 'NX' && live(key) !== undefined) {
            return null
          }

          strings.set(key, {
            value: Buffer.isBuffer(value) ? value : Buffer.from(value),
            expiresAt: options?.expiration === undefined ? undefined : Date.now() + options.expiration.value,
          })

          return 'OK'
        }),
    }

    return commands as unknown as RedisHTTPCacheCommands
  }

  function live(key: string): Buffer | undefined {
    const record = strings.get(key)

    return record === undefined || (record.expiresAt !== undefined && record.expiresAt <= Date.now())
      ? undefined
      : record.value
  }

  const asBuffers = (mapping: { [RESP_TYPES.BLOB_STRING]?: unknown } | undefined) =>
    mapping?.[RESP_TYPES.BLOB_STRING] === Buffer

  const client: RedisHTTPCacheClient = {
    withTypeMapping: mapping => {
      const buffers = asBuffers(mapping)
      const view: RedisHTTPCacheView = commandsWith(undefined, buffers)
      if (shape === 'client') {
        view.withAbortSignal = signal => commandsWith(signal, buffers)
      }
      return view
    },
    withCommandOptions: options => {
      withCommandOptions(options)
      return commandsWith(options.abortSignal, asBuffers(options.typeMapping))
    },
  }

  return {
    client,
    sent,
    withCommandOptions,
    hold() {
      held = true
    },
    /** Forgets a string key, as a server does under an `allkeys-*` eviction policy. */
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
  'RedisHTTPCacheStore',
  () => new RedisHTTPCacheStore(fakeHTTPServer().client),
  elapseDate,
)
describeHTTPCacheStoreContract(
  'RedisHTTPCacheStore on a cluster-shaped client',
  () => new RedisHTTPCacheStore(fakeHTTPServer('cluster').client),
  elapseDate,
)

describe('RedisHTTPCacheStore and the commands it sends', () => {
  // The hooks hand over the route's tags, so the entry and its markers go out together: one round trip.
  it('reads an entry and the markers of the tags the read names in one batch', async () => {
    const server = fakeHTTPServer()
    const { sent } = server
    const store = new RedisHTTPCacheStore(server.client)
    await store.put('k', httpEntry, { ttl: 60 * Second, tags: await versionsOf(store, 'pets', 'all') })
    server.reset()

    expect((await store.get('k', { tags: ['pets', 'all'] })).entry?.payload).toBe('v')

    expect(sent).toHaveLength(3)
    expect(sentIn(sent, 0)).toEqual([
      'get caffeinejs:cache:e:k',
      'get caffeinejs:cache:t:all',
      'get caffeinejs:cache:t:pets',
    ])
  })

  it('reads a tag the read left out in a second batch, and nothing more for an untagged entry', async () => {
    const server = fakeHTTPServer()
    const { sent } = server
    const store = new RedisHTTPCacheStore(server.client)
    await store.put('tagged', httpEntry, { ttl: 60 * Second, tags: await versionsOf(store, 'pets', 'all') })
    await store.put('plain', httpEntry, { ttl: 60 * Second })
    server.reset()

    expect((await store.get('tagged', { tags: ['pets'] })).entry?.payload).toBe('v')
    expect(sent).toHaveLength(3)
    expect(sentIn(sent, 0)).toEqual(['get caffeinejs:cache:e:tagged', 'get caffeinejs:cache:t:pets'])
    expect(sentIn(sent, 2)).toEqual(['get caffeinejs:cache:t:all'])

    server.reset()
    expect((await store.get('plain', { tags: ['pets'] })).entry?.payload).toBe('v')
    expect(sent).toHaveLength(2)
    expect(sentIn(sent, 0)).toEqual(['get caffeinejs:cache:e:plain', 'get caffeinejs:cache:t:pets'])

    server.reset()
    expect((await store.get('plain')).entry?.payload).toBe('v')
    expect(sent.map(item => item.key)).toEqual(['caffeinejs:cache:e:plain'])
  })

  it('writes alone under known versions, after one batch of SETs for new tags, and evicts with one batch of SETs', async () => {
    const server = fakeHTTPServer()
    const { sent } = server
    const store = new RedisHTTPCacheStore(server.client)
    await store.evictByTag(['a', 'b', 'c'])
    const known = await versionsOf(store, 'a', 'b', 'c')

    server.reset()
    await store.put('k', httpEntry, { ttl: 60 * Second, tags: known })
    expect(sent.map(item => [item.command, item.key])).toEqual([['set', 'caffeinejs:cache:e:k']])

    server.reset()
    await store.put('k', httpEntry, {
      ttl: 60 * Second,
      tags: new Map([
        ['d', undefined],
        ['e', undefined],
        ['f', undefined],
      ]),
    })
    expect(sent).toHaveLength(4)
    expect(sentIn(sent, 0)).toEqual([
      'set caffeinejs:cache:t:d',
      'set caffeinejs:cache:t:e',
      'set caffeinejs:cache:t:f',
    ])
    expect(sentIn(sent, 3)).toEqual(['set caffeinejs:cache:e:k'])

    server.reset()
    await store.evictByTag(['a', 'b', 'c'])
    expect(sent.map(item => [item.command, item.batch])).toEqual([
      ['set', 0],
      ['set', 0],
      ['set', 0],
    ])
  })

  it('sends nothing for an empty eviction, or for a ttl that is not positive', async () => {
    const { client, sent } = fakeHTTPServer()
    const store = new RedisHTTPCacheStore(client)

    await store.evictByTag([])
    await store.put('a', httpEntry, { ttl: 0, tags: new Map([['pets', undefined]]) })
    await store.put('b', httpEntry, { ttl: Number.NaN })

    expect(sent).toEqual([])
  })

  // A `ttl` is milliseconds and so is `PX`: an hour that became 3.6 seconds, or a second and a half rounded away,
  // shows as an entry gone too soon or kept too long.
  it.each([
    [1 * Hour, 3_600_000],
    [1.5 * Second, 1500],
    [1 * Millisecond, 1],
  ])('keeps an entry put with a ttl of %s for %ims, and no longer', async (ttl, ms) => {
    const store = new RedisHTTPCacheStore(fakeHTTPServer().client)
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      await store.put('k', httpEntry, { ttl })

      vi.setSystemTime(Date.now() + ms - 1)
      expect((await store.get('k')).entry?.payload).toBe('v')

      vi.setSystemTime(Date.now() + 1)
      expect((await store.get('k')).entry).toBeUndefined()
    } finally {
      vi.useRealTimers()
    }
  })

  it('puts the prefix in front of every key as given, nothing for an empty one, and caffeinejs:cache: unset', async () => {
    async function keysWith(prefix?: string) {
      const server = fakeHTTPServer()
      const store = new RedisHTTPCacheStore(server.client, prefix === undefined ? {} : { prefix })
      await store.put('k', httpEntry, { ttl: 60 * Second, tags: await versionsOf(store, 'pets') })
      await store.evictByTag('pets')

      return server.sent.map(item => item.key)
    }

    const bare = await keysWith('')

    expect(await keysWith('app:')).toEqual(bare.map(key => `app:${key}`))
    expect(await keysWith()).toEqual(bare.map(key => `caffeinejs:cache:${key}`))
  })

  // Redis hashes the first `{...}` of a key: a brace in the prefix would decide the slot.
  it('refuses a brace in the prefix', () => {
    const { client } = fakeHTTPServer()

    expect(() => new RedisHTTPCacheStore(client, { prefix: 'app:{x}:' })).toThrow(ErrRedisCache)
  })

  // The store keeps an entry's metadata and its payload in one value: neither may run into the other.
  it.each([
    ['empty text', ''],
    ['text', '\nv\n'],
    ['bytes', Buffer.from([0x0a, 0xff, 0x0a])],
  ])('keeps a payload and a tag that hold newlines apart, for a payload of %s', async (_name, payload) => {
    const store = new RedisHTTPCacheStore(fakeHTTPServer().client)
    await store.put('k', { ...httpEntry, payload }, { ttl: 60 * Second, tags: await versionsOf(store, 'a\nb') })

    expect((await store.get('k')).entry).toEqual({ ...httpEntry, payload })

    await store.evictByTag('a\nb')
    expect((await store.get('k')).entry).toBeUndefined()
  })

  // The interface is structural: a client whose view hands the marker back as text must evict just the same.
  it('compares markers when the client hands them back as text', async () => {
    const store = new RedisHTTPCacheStore(fakeHTTPServer('client', value => value.toString()).client)

    await store.evictByTag('pets')
    await store.put('k', httpEntry, { ttl: 60 * Second, tags: await versionsOf(store, 'pets') })
    expect((await store.get('k', { tags: ['pets'] })).entry?.payload).toBe('v')

    await store.evictByTag('pets')
    expect((await store.get('k')).entry).toBeUndefined()
  })

  // A server under an `allkeys-*` policy may drop a marker at any time. What an eviction hid must stay hidden.
  it('hides an evicted entry once the server dropped the marker', async () => {
    const server = fakeHTTPServer()
    const store = new RedisHTTPCacheStore(server.client)
    await store.put('k', httpEntry, { ttl: 60 * Second, tags: await versionsOf(store, 'pets') })
    expect((await store.get('k')).entry?.payload).toBe('v')
    await store.evictByTag('pets')
    expect((await store.get('k')).entry).toBeUndefined()

    expect(server.drop('caffeinejs:cache:t:pets')).toBe(true)
    expect((await store.get('k')).entry).toBeUndefined()
    expect((await store.get('k', { tags: ['pets'] })).entry).toBeUndefined()

    // The next response under the tag gives it a marker again, which must not be the one `k` was stored under.
    await store.put('fresh', httpEntry, { ttl: 60 * Second, tags: await versionsOf(store, 'pets') })
    expect((await store.get('fresh')).entry?.payload).toBe('v')
    expect((await store.get('k')).entry).toBeUndefined()
  })

  it('sends no command that writes for a read', async () => {
    const server = fakeHTTPServer()
    const { sent } = server
    const store = new RedisHTTPCacheStore(server.client)
    await store.put('k', httpEntry, { ttl: 60 * Second, tags: await versionsOf(store, 'pets') })
    server.reset()

    await store.get('absent', { tags: ['pets', 'all'] })
    await store.get('k', { tags: ['pets'] })
    await store.get('k')

    expect(new Set(sent.map(item => item.command))).toEqual(new Set(['get']))
  })

  // Two responses that read a tag before it had a marker compete to create it: the one that loses records the
  // winner's, so neither entry is left out, and one eviction reaches both.
  it('stores both entries put at once under the versions of a tag that had no marker, and evicts both', async () => {
    const store = new RedisHTTPCacheStore(fakeHTTPServer().client)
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
    const server = fakeHTTPServer()
    const store = new RedisHTTPCacheStore(server.client)
    const versions = await versionsOf(store, 'pets')
    server.reset()

    await Promise.all([
      store.put('a', httpEntry, { ttl: 60 * Second, tags: versions }),
      store.put('b', httpEntry, { ttl: 60 * Second, tags: versions }),
    ])

    const onMarker = server.sent.filter(item => item.key === 'caffeinejs:cache:t:pets').map(item => item.command)
    expect(onMarker.sort()).toEqual(['get', 'set', 'set'])
  })

  // The marker an eviction writes and the one a put creates for a tag with none both lapse after the tagTtl, and
  // neither does without one.
  it.each([
    ['an eviction writes', true],
    ['a put creates', false],
  ])('gives the marker %s the tagTtl, and none by default', async (_name, evictFirst) => {
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      const bounded = new RedisHTTPCacheStore(fakeHTTPServer().client, { tagTtl: 1 * Hour })
      const unbounded = new RedisHTTPCacheStore(fakeHTTPServer().client)
      for (const store of [bounded, unbounded]) {
        if (evictFirst) {
          await store.evictByTag('pets')
        }
        await store.put('k', httpEntry, { ttl: 1 * Day, tags: await versionsOf(store, 'pets') })
      }

      vi.setSystemTime(Date.now() + 1 * Hour - 1)
      expect((await bounded.get('k')).entry?.payload).toBe('v')

      vi.setSystemTime(Date.now() + 1)
      expect((await bounded.get('k')).entry).toBeUndefined()
      expect((await unbounded.get('k')).entry?.payload).toBe('v')
    } finally {
      vi.useRealTimers()
    }
  })

  describe('tagTtl', () => {
    // One that is not a duration would otherwise read as "never expires", the opposite of the bound on the markers
    // that setting it asks for.
    it.each([-1, -0.0001, Number.NaN, Number.POSITIVE_INFINITY])('refuses %s', tagTtl => {
      expect(() => new RedisHTTPCacheStore(fakeHTTPServer().client, { tagTtl })).toThrow(ErrRedisCache)
    })

    it('refuses text', () => {
      expect(() => new RedisHTTPCacheStore(fakeHTTPServer().client, { tagTtl: '1 hour' as never })).toThrow(
        ErrRedisCache,
      )
    })

    it.each([0, 2 * Hour, 7200 * Second])('takes %s', tagTtl => {
      expect(() => new RedisHTTPCacheStore(fakeHTTPServer().client, { tagTtl })).not.toThrow()
    })
  })
})

describe('RedisHTTPCacheStore and a signal', () => {
  // On a single-server client the signal is bound without replacing the client's own command options.
  it('binds the signal to every command of a call, through withAbortSignal on a client', async () => {
    const server = fakeHTTPServer('client')
    const store = new RedisHTTPCacheStore(server.client)
    const signal = new AbortController().signal
    const versions = await versionsOf(store, 'a', 'b')
    const calls = [
      () => store.put('k', httpEntry, { ttl: 60 * Second, tags: versions, signal }),
      () => store.get('k', { tags: ['a', 'b'], signal }),
      () => store.evictByTag(['a', 'b'], { signal }),
    ]

    for (const call of calls) {
      server.reset()
      await call()
      expect(server.sent.length).toBeGreaterThan(0)
      expect(server.sent.every(item => item.signal === signal)).toBe(true)
    }

    server.reset()
    await store.get('k')
    expect(server.sent.every(item => item.signal === undefined)).toBe(true)
    expect(server.withCommandOptions).not.toHaveBeenCalled()
  })

  it('binds it through withCommandOptions on a cluster client, which has no withAbortSignal', async () => {
    const server = fakeHTTPServer('cluster')
    const store = new RedisHTTPCacheStore(server.client)
    const signal = new AbortController().signal
    const versions = await versionsOf(store, 'a')
    server.reset()

    await store.put('k', httpEntry, { ttl: 60 * Second, tags: versions, signal })
    await store.get('k', { tags: ['a'], signal })

    expect(server.sent.length).toBeGreaterThan(0)
    expect(server.sent.every(item => item.signal === signal)).toBe(true)
  })

  it('gives up a command the server never answers once the signal aborts', async () => {
    const server = fakeHTTPServer()
    const store = new RedisHTTPCacheStore(server.client)
    await store.put('k', httpEntry, { ttl: 60 * Second, tags: await versionsOf(store, 'pets') })
    server.hold()
    const controller = new AbortController()
    const { signal } = controller

    const calls = Promise.allSettled([
      store.get('k', { tags: ['pets'], signal }),
      store.put('k', httpEntry, { ttl: 60 * Second, signal }),
      store.evictByTag('pets', { signal }),
    ])
    // Every command is out by now, and the server answers none of them.
    await new Promise(resolve => setImmediate(resolve))
    controller.abort()

    for (const call of await calls) {
      expect(call.status).toBe('rejected')
      expect((call as PromiseRejectedResult).reason).toBeInstanceOf(AbortError)
    }
  })

  // A node-redis client queues commands while its server is away, and answers none of them until it is back. The
  // signal is what takes a queued command out again. No server is needed to see it: this one is never reached.
  it('takes a queued command out of a real client whose server is unreachable', async () => {
    const client = createClient({ url: 'redis://127.0.0.1:1', socket: { reconnectStrategy: () => 10 } })
    client.on('error', () => {})
    const connecting = client.connect().catch(() => {})
    const store = new RedisHTTPCacheStore(client)

    try {
      const controller = new AbortController()
      let settled = false
      const reading = store.get('k', { tags: ['pets'], signal: controller.signal }).finally(() => {
        settled = true
      })
      // Queued behind a connection that never comes up: nothing answers it, nothing rejects it.
      await new Promise(resolve => setImmediate(resolve))
      expect(settled).toBe(false)

      controller.abort()

      await expect(reading).rejects.toBeInstanceOf(AbortError)
    } finally {
      try {
        client.destroy()
      } catch {
        // Already closed by the failed connection.
      }
      await connecting
    }
  })

  // The commands of a batch are in flight together and reject together. One left without a handler is an
  // unhandled rejection, which ends the process under Node's default: a store outage would take the server
  // down instead of costing it the cache.
  it('rejects a batch read without leaving a rejection unhandled', async () => {
    const down = new Error('connection lost')
    const slower: (() => void)[] = []
    const view: RedisHTTPCacheView = {
      ...fakeHTTPServer().client.withTypeMapping({} as never),
      get: key =>
        String(key).startsWith('caffeinejs:cache:e:')
          ? Promise.reject(down)
          : new Promise((_resolve, reject) => slower.push(() => reject(down))),
    }
    const store = new RedisHTTPCacheStore({ withTypeMapping: () => view, withCommandOptions: () => view })
    const unhandled = vi.fn()
    process.on('unhandledRejection', unhandled)

    try {
      await expect(store.get('a', { tags: ['pets'] })).rejects.toBe(down)

      // The slower command rejects only after the read has failed; Node reports an unhandled rejection once the
      // microtasks have run.
      expect(slower).toHaveLength(1)
      slower[0]()
      await new Promise(resolve => setImmediate(resolve))
      expect(unhandled).not.toHaveBeenCalled()
    } finally {
      process.off('unhandledRejection', unhandled)
    }
  })
})

describe('RedisHTTPCacheClient', () => {
  it('is satisfied by a node-redis client and by a node-redis cluster client', () => {
    expectTypeOf<ReturnType<typeof createClient>>().toExtend<RedisHTTPCacheClient>()
    expectTypeOf<ReturnType<typeof createCluster>>().toExtend<RedisHTTPCacheClient>()
  })

  it('is satisfied by a client and a cluster client on RESP 2', () => {
    expectTypeOf<RedisClientType<{}, {}, {}, 2>>().toExtend<RedisHTTPCacheClient>()
    expectTypeOf<RedisClusterType<{}, {}, {}, 2>>().toExtend<RedisHTTPCacheClient>()
  })

  // The `redis` package gives every client it creates its modules, such as `json`.
  it('is satisfied by a client and a cluster client that carry modules', () => {
    type Modules = { json: { get: RedisModules[string][string] } }

    expectTypeOf<RedisClientType<Modules>>().toExtend<RedisHTTPCacheClient>()
    expectTypeOf<RedisClusterType<Modules>>().toExtend<RedisHTTPCacheClient>()
  })

  // An application can resolve another version of `@redis/client` than this package does. TypeScript then compares
  // the two clients member by member, down to these replies.
  it('takes the replies of withCommandOptions as node-redis types them, so a second copy of the client fits', () => {
    type Reply<C extends { withCommandOptions(...args: never[]): { get(...args: never[]): unknown } }> = ReturnType<
      ReturnType<C['withCommandOptions']>['get']
    >

    expectTypeOf<Reply<ReturnType<typeof createClient>>>().toExtend<Reply<RedisHTTPCacheClient>>()
    expectTypeOf<Reply<ReturnType<typeof createCluster>>>().toExtend<Reply<RedisHTTPCacheClient>>()
  })
})
